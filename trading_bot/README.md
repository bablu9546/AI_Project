# Trading Bot

Backend-only cryptocurrency trading service for spot markets and linear, quote-settled futures supported by CCXT. It polls completed OHLCV candles, combines an EMA/RSI baseline with persistent tabular Q-learning, and includes paper execution, sizing, stops, risk limits, SQLite state, process locking, and optional Telegram/email alerts.

Paper trading is enabled by default. The bot trades one configured market at a time. Spot is long-only. Derivatives support long and short positions, use isolated margin, default to 1x leverage, and are capped at 3x. Inverse/coin-settled derivatives and hedge-mode accounts are not supported.

## Quick start

Use Python 3.11 or newer. From this folder:

```powershell
py -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -e .
Copy-Item .env.example .env
python -m trading_bot --check
python -m trading_bot
```

Set `EXCHANGE_ID`, `MARKET_TYPE`, `SYMBOL`, and `TIMEFRAME` in `.env`:

```dotenv
# Spot
MARKET_TYPE=spot
SYMBOL=BTC/USDT

# USDT-margined perpetual futures (linear swap)
MARKET_TYPE=swap
SYMBOL=BTC/USDT:USDT

# Dated futures, if listed by the selected exchange
MARKET_TYPE=future
SYMBOL=BTC/USDT:USDT-YYMMDD
```

Use one market selection at a time. The symbol must use CCXT unified notation and exist for the chosen exchange and market type. The check command verifies connectivity and does not place orders or change margin/leverage settings. The bot processes a candle once after it is complete.

## Live trading

Live orders are deliberately gated. Use an exchange API key with trade access only and disable withdrawals. Configure:

```dotenv
LIVE_TRADING=true
LIVE_TRADING_CONFIRMATION=I_ACCEPT_LIVE_TRADING_RISK
EXCHANGE_API_KEY=...
EXCHANGE_API_SECRET=...
```

For derivatives, also set:

```dotenv
MARKET_TYPE=swap
SYMBOL=BTC/USDT:USDT
FUTURES_LEVERAGE=1
```

The bot configures isolated margin and the requested leverage, then refuses to trade if it cannot verify one-way position mode. Configure one-way mode in the exchange account first. Futures support requires the exchange API to expose balance, positions, margin-mode, position-mode, leverage, and order functions through CCXT. `--check` checks connectivity without changing account settings. Verify compatibility on the exchange sandbox and paper mode before enabling live orders.

Live market orders are submitted only on a completed candle. Derivative closes use `reduceOnly`; orders are sized in contracts using the exchange market's `contractSize`. CCXT describes the contract sizing convention in its [FAQ](https://github.com/ccxt/ccxt/wiki/FAQ) and margin/position behavior in its [Manual](https://github.com/ccxt/ccxt/wiki/manual).

If order submission has an uncertain result, the bot saves a pending intent and stops rather than retrying a possibly accepted order. Reconcile that order and the exchange position manually before clearing the intent. The API key and secret are read from environment variables and are not written to the state database.

## Risk controls

Configure these in `.env`:

| Setting | Default | Purpose |
| --- | ---: | --- |
| `MAX_POSITION_FRACTION` | `0.10` | Maximum share of equity allocated to one spot position or futures margin |
| `FUTURES_LEVERAGE` | `1` | Isolated leverage for linear futures; allowed range is 1x to 3x |
| `STOP_LOSS_PCT` | `0.02` | Close threshold against the tracked entry price |
| `TAKE_PROFIT_PCT` | `0.04` | Close threshold in favor of the tracked position |
| `MAX_DAILY_LOSS_PCT` | `0.03` | Stop entries and close an open position after daily account drawdown |
| `MAX_DRAWDOWN_PCT` | `0.10` | Stop entries and close an open position after peak-to-current drawdown |
| `MAX_TRADES_PER_DAY` | `5` | Maximum completed order actions per UTC day |
| `TRADE_COOLDOWN_SECONDS` | `300` | Minimum time between orders |
| `FUTURES_CLOSE_BEFORE_EXPIRY_DAYS` | `3` | Close dated futures and block entries this many days before expiry |

Create the configured `KILL_SWITCH_FILE` (default `STOP_TRADING`) to block new entries. Existing positions continue to be monitored for configured exits. Remove the file to permit entries again.

Stops are evaluated by this process using candle closes. They are not exchange-hosted stop orders, so process/API outages, price gaps, spread, or liquidation can cause a worse outcome than the configured threshold. The paper futures wallet models leverage, fees, slippage, and linear unrealized PnL; it does not simulate funding payments or exchange liquidation rules. Dated futures are not automatically rolled; choose the next contract yourself.

## Reinforcement learning

The agent uses coarse states (trend, RSI band, volatility band, and flat/long/short position) with `hold`, `buy`, and `sell` actions. It updates a Q-table in SQLite using changes in account equity as reward. Paper mode adds limited exploration; live mode does not explore randomly. For the first 100 learned transitions, the EMA/RSI baseline policy is used while observations accumulate. Risk controls remain in force after warmup.

This online learner has no historical training set and no proven trading accuracy. Market regimes, exchange fees, slippage, futures funding, and data quality all affect results. Paper trade and evaluate your own exchange/market assumptions before considering live use.

## Optional alerts

Telegram:

```dotenv
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
```

Email via SMTP with STARTTLS:

```dotenv
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USERNAME=...
SMTP_PASSWORD=...
EMAIL_FROM=bot@example.com
EMAIL_TO=you@example.com
```

Notification failures are logged and do not stop trading.

## Operations

```powershell
python -m trading_bot --check
python -m trading_bot --once
python -m trading_bot
```

`--once` processes at most one new completed candle and may submit an order if live trading is enabled. Use `--check` for a no-order connectivity check. Logs rotate under `var/`; SQLite state is also stored there by default.

Docker Compose is included. Copy `.env.example` to `.env`, configure it, and run `docker compose up -d --build`. State and logs persist in the `trading_bot_data` volume.
