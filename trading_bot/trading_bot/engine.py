from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

from .alerts import AlertManager
from .config import Settings
from .execution import Executor
from .indicators import calculate_indicators
from .learner import QLearner
from .market import ExchangeGateway, MarketDataError
from .risk import RiskManager
from .storage import StateStore


class TradingEngine:
    def __init__(self, settings: Settings, store: StateStore, logger: logging.Logger):
        self.settings = settings
        self.store = store
        self.logger = logger
        self.gateway = ExchangeGateway(settings)
        self.executor = Executor(settings, self.gateway, store)
        self.risk = RiskManager(settings, store.state)
        self.learner = QLearner(store.state)
        self.alerts = AlertManager(settings)
        self.last_alert_epoch = 0.0

    async def run(self, *, once: bool = False) -> None:
        try:
            await self.gateway.open()
            self.logger.info(
                "Connected to %s for %s (%s), mode=%s",
                self.settings.exchange_id,
                self.settings.symbol,
                self.settings.timeframe,
                f"LIVE {self.settings.market_type.upper()}" if self.settings.live_trading else f"PAPER {self.settings.market_type.upper()}",
            )
            await self._notify(
                "Trading bot started",
                f"{self.settings.identity}; mode={'live' if self.settings.live_trading else 'paper'}",
            )
            failures = 0
            while True:
                try:
                    await self._tick()
                    failures = 0
                except MarketDataError as exc:
                    failures += 1
                    self.logger.warning("Market data unavailable (%s); retry %d", exc, failures)
                    if once:
                        raise
                    if time.time() - self.last_alert_epoch > 300:
                        await self._notify("Trading bot data warning", str(exc))
                        self.last_alert_epoch = time.time()
                    await asyncio.sleep(min(300.0, max(self.settings.poll_seconds, 2.0 ** min(failures, 8))))
                    continue
                if once:
                    return
                await asyncio.sleep(self.settings.poll_seconds)
        finally:
            await self.gateway.close()

    async def _tick(self) -> None:
        candles = await self.gateway.closed_candles()
        candle_ms = int(candles[-1][0])
        previous_candle_ms = self.store.state.get("last_candle_ms")
        if previous_candle_ms is not None and candle_ms <= int(previous_candle_ms):
            self.logger.debug("No new completed candle yet")
            return

        indicators = calculate_indicators(candles)
        position = self.executor.position()
        if self.settings.live_trading:
            equity, balance = await self.executor.live_equity(indicators.close)
        else:
            equity, balance = self.executor.paper_equity(indicators.close), None
        risk_snapshot = self.risk.update(equity)
        previous_equity = self.store.state.get("last_equity")
        reward = 0.0 if not previous_equity else ((equity - float(previous_equity)) / max(float(previous_equity), 1e-12)) * 100
        position_side = self.executor.position_side(position)
        state_key = indicators.state_key(position_side)

        kill_switch_active = self.settings.kill_switch_file.exists()
        may_enter, entry_block_reason = self.risk.may_open_position(kill_switch_active=kill_switch_active)
        if not risk_snapshot.allow_entries:
            may_enter = False
        expiry_close = False
        if self.settings.market_type == "future":
            expiry = int((self.gateway.market or {}).get("expiry") or 0)
            expiry_close = bool(expiry) and (
                expiry - int(time.time() * 1000)
                <= self.settings.futures_close_before_expiry_days * 86_400_000
            )
            if expiry_close:
                may_enter = False
        if position:
            close_action = "sell" if position_side == "long" else "buy"
            valid_actions = ["hold", close_action]
        elif self.settings.market_type == "spot":
            valid_actions = ["hold", "buy"]
        else:
            valid_actions = ["hold", "buy", "sell"]
        if not may_enter and not position:
            valid_actions = ["hold"]
        action = self.learner.decide(
            state_key,
            reward,
            valid_actions,
            indicators.baseline_action,
            explore=not self.settings.live_trading and may_enter,
        )

        exit_reason: str | None = None
        if position:
            side_sign = 1 if position_side == "long" else -1
            move = (indicators.close / float(position["entry_price"]) - 1) * side_sign
            close_action = "sell" if position_side == "long" else "buy"
            if move <= -self.settings.stop_loss_pct:
                action, exit_reason = close_action, "stop loss"
            elif move >= self.settings.take_profit_pct:
                action, exit_reason = close_action, "take profit"
            elif expiry_close:
                action, exit_reason = close_action, "near futures expiry"
            elif risk_snapshot.force_close:
                action, exit_reason = close_action, risk_snapshot.reason or "risk limit"
            elif action == close_action:
                exit_reason = "strategy or RL policy"
        if exit_reason:
            # Train against the action that risk controls actually execute.
            self.learner.memory["previous_action"] = action

        # Commit the candle before touching the execution API. A restart cannot submit twice
        # for this bar; live orders additionally get a durable pending-order intent.
        self.store.state["last_candle_ms"] = candle_ms
        self.store.save()

        if action in {"buy", "sell"} and not position:
            if may_enter:
                open_side = "short" if action == "sell" else "long"
                opened = await self.executor.open_position(open_side, indicators.close, balance, equity)
                event = "SHORT" if open_side == "short" else "LONG"
                self.logger.info(
                    "OPEN %s %s amount=%.10g reference=%.10g entry=%.10g state=%s q_updates=%d",
                    event,
                    self.settings.symbol,
                    float(opened["amount"]),
                    indicators.close,
                    float(opened["entry_price"]),
                    state_key,
                    self.learner.updates,
                )
                await self._notify(
                    "Trade opened",
                    f"OPEN {event} {self.settings.symbol} amount={opened['amount']} reference={indicators.close}",
                )
            else:
                self.logger.info(
                    "Entry blocked: %s",
                    entry_block_reason or risk_snapshot.reason or ("near futures expiry" if expiry_close else "risk control"),
                )
        elif position and action == ("sell" if position_side == "long" else "buy"):
            result = await self.executor.close_position(indicators.close, balance)
            self.logger.info(
                "CLOSE %s %s filled=%.10g price=%.10g reason=%s state=%s",
                position_side.upper(),
                self.settings.symbol,
                result["filled"],
                result["price"],
                exit_reason or "policy",
                state_key,
            )
            await self._notify(
                "Trade closed",
                f"CLOSE {position_side.upper()} {self.settings.symbol} amount={result['filled']} price={result['price']} reason={exit_reason or 'policy'}",
            )

        if self.settings.live_trading:
            ending_equity, _ = await self.executor.live_equity(indicators.close)
        else:
            ending_equity = self.executor.paper_equity(indicators.close)
        self.store.state["last_equity"] = ending_equity
        self.store.save()
        self.logger.info(
            "bar=%d close=%.10g RSI=%.1f ATR=%.4f%% action=%s equity=%.2f daily=%.2f%% drawdown=%.2f%% RL_updates=%d",
            candle_ms,
            indicators.close,
            indicators.rsi,
            indicators.atr_pct * 100,
            action,
            ending_equity,
            risk_snapshot.daily_return * 100,
            risk_snapshot.drawdown * 100,
            self.learner.updates,
        )

    async def _notify(self, subject: str, message: str) -> None:
        try:
            await self.alerts.send(subject, message)
        except Exception as exc:
            self.logger.warning("Notification failed (%s)", type(exc).__name__)


async def check_exchange(settings: Settings, logger: logging.Logger) -> None:
    gateway = ExchangeGateway(settings)
    try:
        await gateway.open(configure_derivatives=False)
        candles = await gateway.closed_candles()
        logger.info(
            "Connection OK: %s %s %s; latest completed candle=%d close=%.10g",
            settings.exchange_id,
            settings.symbol,
            settings.timeframe,
            int(candles[-1][0]),
            float(candles[-1][4]),
        )
        if settings.live_trading:
            await gateway.fetch_balance()
            logger.info("Private balance API OK for quote currency %s", settings.quote_currency)
            if settings.market_type != "spot":
                await gateway.fetch_positions()
                logger.info("Private futures position API OK")
    finally:
        await gateway.close()
