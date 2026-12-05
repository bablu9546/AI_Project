from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from typing import Any

import ccxt.async_support as ccxt_async

from .config import Settings


class MarketDataError(RuntimeError):
    pass


def timeframe_milliseconds(timeframe: str) -> int:
    match = re.fullmatch(r"(\d+)([smhdwM])", timeframe)
    if not match:
        raise ValueError(f"Unsupported timeframe format: {timeframe}")
    amount = int(match.group(1))
    units = {"s": 1_000, "m": 60_000, "h": 3_600_000, "d": 86_400_000, "w": 604_800_000, "M": 2_592_000_000}
    return amount * units[match.group(2)]


def candle_close_milliseconds(open_timestamp: int, timeframe: str) -> int:
    match = re.fullmatch(r"(\d+)([smhdwM])", timeframe)
    if not match:
        raise ValueError(f"Unsupported timeframe format: {timeframe}")
    amount = int(match.group(1))
    unit = match.group(2)
    if unit != "M":
        return open_timestamp + timeframe_milliseconds(timeframe)
    start = datetime.fromtimestamp(open_timestamp / 1000, tz=timezone.utc)
    month_index = start.year * 12 + start.month - 1 + amount
    end_year, month_zero = divmod(month_index, 12)
    end = datetime(end_year, month_zero + 1, 1, tzinfo=timezone.utc)
    return int(end.timestamp() * 1000)


class ExchangeGateway:
    def __init__(self, settings: Settings):
        self.settings = settings
        if settings.exchange_id not in ccxt_async.exchanges:
            raise ValueError(f"Unknown CCXT exchange id: {settings.exchange_id}")
        exchange_class = getattr(ccxt_async, settings.exchange_id)
        params: dict[str, Any] = {
            "enableRateLimit": True,
            "timeout": 20_000,
            "options": {"defaultType": settings.market_type},
        }
        if settings.api_key:
            params["apiKey"] = settings.api_key
        if settings.api_secret:
            params["secret"] = settings.api_secret
        if settings.api_password:
            params["password"] = settings.api_password
        self.exchange = exchange_class(params)
        if settings.sandbox:
            # CCXT requires sandbox mode to be selected before any other exchange request.
            self.exchange.set_sandbox_mode(True)
        self.market: dict[str, Any] | None = None

    async def open(self, *, configure_derivatives: bool = True) -> None:
        try:
            markets = await self.exchange.load_markets()
            self.market = markets.get(self.settings.symbol)
            if self.market is None:
                raise MarketDataError(f"{self.settings.symbol} is not listed on {self.settings.exchange_id}")
            if self.settings.market_type == "spot":
                is_spot = self.market.get("spot", self.market.get("type") == "spot")
                if not is_spot or self.market.get("contract") or self.market.get("swap") or self.market.get("future"):
                    raise MarketDataError("Configured symbol is not a spot market")
            else:
                is_swap = bool(self.market.get("swap"))
                is_future = bool(self.market.get("future"))
                if (
                    not self.market.get("contract")
                    or not self.market.get("linear")
                    or self.market.get("inverse")
                    or self.market.get("settle") != self.settings.quote_currency
                ):
                    raise MarketDataError("Only linear, quote-settled derivative contracts are supported")
                if self.settings.market_type == "swap" and not is_swap:
                    raise MarketDataError("Configured symbol is not a perpetual swap market")
                if self.settings.market_type == "future" and not is_future:
                    raise MarketDataError("Configured symbol is not a dated futures market")
                if not float(self.market.get("contractSize") or 0) > 0:
                    raise MarketDataError("Exchange did not provide a valid contract size")
                max_leverage = ((self.market.get("limits") or {}).get("leverage") or {}).get("max")
                if max_leverage is not None and self.settings.futures_leverage > float(max_leverage):
                    raise MarketDataError("Configured futures leverage exceeds this market's limit")
                if self.settings.market_type == "future":
                    expiry = self.market.get("expiry")
                    if not expiry or int(expiry) <= int(time.time() * 1000):
                        raise MarketDataError("Dated future is expired or has no known expiry")
            if self.settings.timeframe not in (self.exchange.timeframes or {}):
                raise MarketDataError(f"{self.settings.exchange_id} does not advertise {self.settings.timeframe} candles")
            if not self.exchange.has.get("fetchOHLCV"):
                raise MarketDataError(f"{self.settings.exchange_id} does not support OHLCV candles")
            if self.settings.live_trading and not self.exchange.has.get("createMarketOrder"):
                # A number of exchanges expose createOrder but do not advertise this convenience method.
                if not self.exchange.has.get("createOrder"):
                    raise MarketDataError(f"{self.settings.exchange_id} does not support market orders")
            if self.settings.live_trading and not self.exchange.has.get("fetchBalance"):
                raise MarketDataError(f"{self.settings.exchange_id} does not support balance checks")
            if self.settings.live_trading and self.settings.market_type != "spot":
                required = ("fetchPositions", "setLeverage", "setMarginMode", "fetchMarginMode", "fetchPositionMode")
                missing = [name for name in required if not self.exchange.has.get(name)]
                if missing:
                    raise MarketDataError(
                        f"Live derivatives require exchange support for: {', '.join(missing)}"
                    )
            if configure_derivatives and self.settings.live_trading and self.settings.market_type != "spot":
                await self._configure_derivatives()
        except MarketDataError:
            raise
        except Exception as exc:
            raise MarketDataError(f"Could not initialize exchange ({type(exc).__name__})") from exc

    async def _configure_derivatives(self) -> None:
        try:
            await self.exchange.set_margin_mode("isolated", self.settings.symbol)
            margin = await self.exchange.fetch_margin_mode(self.settings.symbol)
            if margin.get("marginMode") != "isolated":
                raise MarketDataError("Could not verify isolated margin mode")
            position_mode = await self.exchange.fetch_position_mode(self.settings.symbol)
            if position_mode.get("hedged") is not False:
                raise MarketDataError("Set the exchange account to one-way position mode before live futures trading")
            max_leverage = ((self.market or {}).get("limits", {}).get("leverage") or {}).get("max")
            if max_leverage is not None and self.settings.futures_leverage > float(max_leverage):
                raise MarketDataError("Configured futures leverage exceeds this market's limit")
            await self.exchange.set_leverage(self.settings.futures_leverage, self.settings.symbol)
        except MarketDataError:
            raise
        except Exception as exc:
            raise MarketDataError(f"Could not configure isolated, one-way derivatives ({type(exc).__name__})") from exc

    async def closed_candles(self) -> list[list[float]]:
        try:
            candles = await self.exchange.fetch_ohlcv(
                self.settings.symbol,
                timeframe=self.settings.timeframe,
                limit=self.settings.ohlcv_limit,
            )
            duration_ms = timeframe_milliseconds(self.settings.timeframe)
            now_ms = int(time.time() * 1000)
            completed = [row for row in candles if candle_close_milliseconds(int(row[0]), self.settings.timeframe) <= now_ms]
            if len(completed) < 60:
                raise MarketDataError("Exchange returned fewer than 60 completed candles")
            if now_ms - int(completed[-1][0]) > duration_ms * 2:
                raise MarketDataError("Latest completed candle is stale; trading is paused")
            return completed
        except MarketDataError:
            raise
        except Exception as exc:
            raise MarketDataError(f"Market data request failed ({type(exc).__name__})") from exc

    async def fetch_balance(self) -> dict[str, Any]:
        try:
            return await self.exchange.fetch_balance()
        except Exception as exc:
            raise MarketDataError(f"Balance request failed ({type(exc).__name__})") from exc

    async def fetch_positions(self) -> list[dict[str, Any]]:
        try:
            return await self.exchange.fetch_positions([self.settings.symbol])
        except Exception as exc:
            raise MarketDataError(f"Position request failed ({type(exc).__name__})") from exc

    def free_balance(self, balance: dict[str, Any], currency: str) -> float:
        item = balance.get(currency)
        if isinstance(item, dict) and item.get("free") is not None:
            return float(item["free"])
        free_map = balance.get("free", {})
        return float(free_map.get(currency, 0) or 0)

    def total_balance(self, balance: dict[str, Any], currency: str) -> float:
        item = balance.get(currency)
        if isinstance(item, dict) and item.get("total") is not None:
            return float(item["total"])
        total_map = balance.get("total", {})
        return float(total_map.get(currency, 0) or 0)

    async def market_order(self, side: str, amount: float, *, reduce_only: bool = False) -> dict[str, Any]:
        if not self.settings.live_trading:
            raise RuntimeError("Market order requested while live trading is disabled")
        try:
            amount_text = self.exchange.amount_to_precision(self.settings.symbol, amount)
            normalized_amount = float(amount_text)
            if normalized_amount <= 0:
                raise ValueError("Amount rounded to zero")
            order_params = {"reduceOnly": True} if reduce_only else {}
            return await self.exchange.create_order(
                self.settings.symbol,
                "market",
                side,
                normalized_amount,
                None,
                order_params,
            )
        except Exception as exc:
            # Order submission outcomes can be ambiguous after a network error; the caller leaves a
            # durable pending intent and halts rather than retrying a possibly accepted order.
            raise RuntimeError(f"Order submission outcome is uncertain ({type(exc).__name__})") from exc

    async def close(self) -> None:
        await self.exchange.close()
