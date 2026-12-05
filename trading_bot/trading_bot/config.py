from __future__ import annotations

import os
import math
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv


LIVE_CONFIRMATION = "I_ACCEPT_LIVE_TRADING_RISK"


class ConfigurationError(ValueError):
    pass


def _bool(name: str, default: bool = False) -> bool:
    value = os.getenv(name)
    if value is None or value.strip() == "":
        return default
    normalized = value.strip().lower()
    if normalized not in {"1", "true", "yes", "on", "0", "false", "no", "off"}:
        raise ConfigurationError(f"{name} must be a boolean value")
    return normalized in {"1", "true", "yes", "on"}


def _float(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, str(default)))
    except ValueError as exc:
        raise ConfigurationError(f"{name} must be numeric") from exc


def _int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except ValueError as exc:
        raise ConfigurationError(f"{name} must be an integer") from exc


@dataclass(frozen=True)
class Settings:
    exchange_id: str
    market_type: str
    symbol: str
    timeframe: str
    poll_seconds: float
    ohlcv_limit: int
    live_trading: bool
    sandbox: bool
    api_key: str
    api_secret: str
    api_password: str
    futures_leverage: int
    futures_close_before_expiry_days: int
    max_position_fraction: float
    stop_loss_pct: float
    take_profit_pct: float
    max_daily_loss_pct: float
    max_drawdown_pct: float
    max_trades_per_day: int
    trade_cooldown_seconds: int
    estimated_fee_rate: float
    paper_slippage_pct: float
    paper_starting_quote: float
    data_dir: Path
    database_path: Path
    log_path: Path
    kill_switch_file: Path
    log_level: str
    telegram_bot_token: str
    telegram_chat_id: str
    smtp_host: str
    smtp_port: int
    smtp_username: str
    smtp_password: str
    email_from: str
    email_to: str

    @property
    def base_currency(self) -> str:
        return self.symbol.split("/", 1)[0]

    @property
    def quote_currency(self) -> str:
        return self.symbol.split("/", 1)[1].split(":", 1)[0]

    @property
    def identity(self) -> str:
        if self.market_type == "spot":
            return f"{self.exchange_id}:{self.symbol}:{self.timeframe}"
        return f"{self.exchange_id}:{self.market_type}:{self.symbol}:{self.timeframe}"


def load_settings() -> Settings:
    load_dotenv()
    data_dir = Path(os.getenv("DATA_DIR", "var"))
    db_path = Path(os.getenv("DATABASE_PATH", str(data_dir / "trading_bot.sqlite3")))
    log_path = Path(os.getenv("LOG_PATH", str(data_dir / "trading_bot.log")))
    kill_path = Path(os.getenv("KILL_SWITCH_FILE", "STOP_TRADING"))

    market_type = os.getenv("MARKET_TYPE", "spot").strip().lower()
    default_symbol = "BTC/USDT" if market_type == "spot" else "BTC/USDT:USDT"
    settings = Settings(
        exchange_id=os.getenv("EXCHANGE_ID", "binance").strip().lower(),
        market_type=market_type,
        symbol=os.getenv("SYMBOL", default_symbol).strip().upper(),
        timeframe=os.getenv("TIMEFRAME", "5m").strip(),
        poll_seconds=_float("POLL_SECONDS", 30),
        ohlcv_limit=_int("OHLCV_LIMIT", 300),
        live_trading=_bool("LIVE_TRADING"),
        sandbox=_bool("EXCHANGE_SANDBOX"),
        api_key=os.getenv("EXCHANGE_API_KEY", "").strip(),
        api_secret=os.getenv("EXCHANGE_API_SECRET", "").strip(),
        api_password=os.getenv("EXCHANGE_API_PASSWORD", "").strip(),
        futures_leverage=_int("FUTURES_LEVERAGE", 1),
        futures_close_before_expiry_days=_int("FUTURES_CLOSE_BEFORE_EXPIRY_DAYS", 3),
        max_position_fraction=_float("MAX_POSITION_FRACTION", 0.10),
        stop_loss_pct=_float("STOP_LOSS_PCT", 0.02),
        take_profit_pct=_float("TAKE_PROFIT_PCT", 0.04),
        max_daily_loss_pct=_float("MAX_DAILY_LOSS_PCT", 0.03),
        max_drawdown_pct=_float("MAX_DRAWDOWN_PCT", 0.10),
        max_trades_per_day=_int("MAX_TRADES_PER_DAY", 5),
        trade_cooldown_seconds=_int("TRADE_COOLDOWN_SECONDS", 300),
        estimated_fee_rate=_float("ESTIMATED_FEE_RATE", 0.001),
        paper_slippage_pct=_float("PAPER_SLIPPAGE_PCT", 0.001),
        paper_starting_quote=_float("PAPER_STARTING_QUOTE", 10000),
        data_dir=data_dir,
        database_path=db_path,
        log_path=log_path,
        kill_switch_file=kill_path,
        log_level=os.getenv("LOG_LEVEL", "INFO").upper(),
        telegram_bot_token=os.getenv("TELEGRAM_BOT_TOKEN", "").strip(),
        telegram_chat_id=os.getenv("TELEGRAM_CHAT_ID", "").strip(),
        smtp_host=os.getenv("SMTP_HOST", "").strip(),
        smtp_port=_int("SMTP_PORT", 587),
        smtp_username=os.getenv("SMTP_USERNAME", "").strip(),
        smtp_password=os.getenv("SMTP_PASSWORD", "").strip(),
        email_from=os.getenv("EMAIL_FROM", "").strip(),
        email_to=os.getenv("EMAIL_TO", "").strip(),
    )
    validate_settings(settings)
    return settings


def validate_settings(settings: Settings) -> None:
    if not settings.exchange_id or not settings.symbol:
        raise ConfigurationError("EXCHANGE_ID and SYMBOL cannot be empty")
    if settings.market_type not in {"spot", "swap", "future"}:
        raise ConfigurationError("MARKET_TYPE must be spot, swap, or future")
    if settings.symbol.count("/") != 1:
        raise ConfigurationError("SYMBOL must use CCXT unified market notation")
    if settings.market_type == "spot" and ":" in settings.symbol:
        raise ConfigurationError("Spot SYMBOL must not include a settlement suffix")
    if settings.market_type != "spot" and ":" not in settings.symbol:
        raise ConfigurationError("Derivative SYMBOL must include settlement, for example BTC/USDT:USDT")
    if not settings.timeframe:
        raise ConfigurationError("TIMEFRAME cannot be empty")
    if not math.isfinite(settings.poll_seconds) or settings.poll_seconds < 1 or settings.ohlcv_limit < 60:
        raise ConfigurationError("POLL_SECONDS must be >= 1 and OHLCV_LIMIT must be >= 60")

    fractions = {
        "MAX_POSITION_FRACTION": settings.max_position_fraction,
        "STOP_LOSS_PCT": settings.stop_loss_pct,
        "TAKE_PROFIT_PCT": settings.take_profit_pct,
        "MAX_DAILY_LOSS_PCT": settings.max_daily_loss_pct,
        "MAX_DRAWDOWN_PCT": settings.max_drawdown_pct,
        "ESTIMATED_FEE_RATE": settings.estimated_fee_rate,
        "PAPER_SLIPPAGE_PCT": settings.paper_slippage_pct,
    }
    for name, value in fractions.items():
        if not math.isfinite(value) or not 0 < value < 1:
            raise ConfigurationError(f"{name} must be greater than 0 and less than 1")
    if settings.max_trades_per_day < 1 or settings.trade_cooldown_seconds < 0:
        raise ConfigurationError("MAX_TRADES_PER_DAY must be positive and cooldown cannot be negative")
    if not 1 <= settings.futures_leverage <= 3:
        raise ConfigurationError("FUTURES_LEVERAGE must be from 1 to 3 for this bot")
    if settings.futures_close_before_expiry_days < 0:
        raise ConfigurationError("FUTURES_CLOSE_BEFORE_EXPIRY_DAYS cannot be negative")
    if settings.paper_starting_quote <= 0:
        raise ConfigurationError("PAPER_STARTING_QUOTE must be positive")
    if not 1 <= settings.smtp_port <= 65535:
        raise ConfigurationError("SMTP_PORT must be between 1 and 65535")
    if settings.live_trading:
        confirmation = os.getenv("LIVE_TRADING_CONFIRMATION", "")
        if confirmation != LIVE_CONFIRMATION:
            raise ConfigurationError(
                f"Live orders require LIVE_TRADING_CONFIRMATION={LIVE_CONFIRMATION}"
            )
        if not settings.api_key or not settings.api_secret:
            raise ConfigurationError("Live trading requires EXCHANGE_API_KEY and EXCHANGE_API_SECRET")
    if settings.sandbox and not settings.live_trading:
        raise ConfigurationError("EXCHANGE_SANDBOX is only meaningful with LIVE_TRADING=true")
    if bool(settings.telegram_bot_token) != bool(settings.telegram_chat_id):
        raise ConfigurationError("Configure both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID")
    smtp_fields = (settings.smtp_host, settings.smtp_username, settings.smtp_password, settings.email_from, settings.email_to)
    if any(smtp_fields) and not all(smtp_fields):
        raise ConfigurationError("Configure SMTP_HOST, credentials, EMAIL_FROM, and EMAIL_TO together")
