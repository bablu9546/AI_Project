from __future__ import annotations

import time
import uuid
from typing import Any

from .config import Settings
from .market import ExchangeGateway
from .storage import StateStore


class ExecutionError(RuntimeError):
    pass


def _market_fee(order: dict[str, Any], settings: Settings) -> tuple[float, float]:
    quote_fee = 0.0
    base_fee = 0.0
    fees = order.get("fees") or ([order["fee"]] if order.get("fee") else [])
    for fee in fees:
        currency = fee.get("currency")
        cost = float(fee.get("cost") or 0)
        if currency == settings.quote_currency:
            quote_fee += cost
        elif currency == settings.base_currency:
            base_fee += cost
    return quote_fee, base_fee


class Executor:
    def __init__(self, settings: Settings, gateway: ExchangeGateway, store: StateStore):
        self.settings = settings
        self.gateway = gateway
        self.store = store

    @property
    def derivative(self) -> bool:
        return self.settings.market_type != "spot"

    def position(self) -> dict[str, Any] | None:
        return self.store.state.get("position")

    def position_side(self, position: dict[str, Any] | None = None) -> str | None:
        position = position if position is not None else self.position()
        if not position:
            return None
        return str(position.get("side", "long"))

    def paper_equity(self, price: float) -> float:
        cash = float(self.store.state["paper_quote_balance"])
        position = self.position()
        if not position:
            return cash
        if not self.derivative:
            return cash + float(position["amount"]) * price
        side_sign = 1 if self.position_side(position) == "long" else -1
        base_amount = float(position.get("base_amount", 0))
        unrealized = side_sign * (price - float(position["entry_price"])) * base_amount
        return cash + float(position.get("margin", 0)) + unrealized

    async def live_equity(self, price: float) -> tuple[float, dict[str, Any]]:
        balance = await self.gateway.fetch_balance()
        quote_total = self.gateway.total_balance(balance, self.settings.quote_currency)
        if not self.derivative:
            base_total = self.gateway.total_balance(balance, self.settings.base_currency)
            return quote_total + base_total * price, balance

        remote = await self.gateway.fetch_positions()
        active = [
            item for item in remote
            if abs(float(item.get("contracts") or 0)) > 1e-12
        ]
        expected = self.position()
        if bool(active) != bool(expected) or len(active) > 1:
            raise ExecutionError("Exchange futures position differs from saved bot state; trading stopped for reconciliation")
        unrealized = 0.0
        if expected:
            remote_side = str(active[0].get("side") or "")
            remote_contracts = abs(float(active[0].get("contracts") or 0))
            expected_contracts = float(expected.get("amount", 0))
            tolerance = max(1e-8, expected_contracts * 1e-6)
            if remote_side != self.position_side(expected) or abs(remote_contracts - expected_contracts) > tolerance:
                raise ExecutionError("Exchange futures side/size differs from saved bot state; trading stopped for reconciliation")
            unrealized = float(active[0].get("unrealizedPnl") or 0)
        return quote_total + unrealized, balance

    def _contract_size(self) -> float:
        return float((self.gateway.market or {}).get("contractSize") or 1.0)

    def _validate_limits(self, amount: float, price: float) -> float:
        market = self.gateway.market or {}
        amount = float(self.gateway.exchange.amount_to_precision(self.settings.symbol, amount))
        if amount <= 0:
            raise ExecutionError("Order amount rounds to zero at exchange precision")
        notional = amount * price * (self._contract_size() if self.derivative else 1.0)
        limits = market.get("limits") or {}
        min_amount = ((limits.get("amount") or {}).get("min"))
        min_cost = ((limits.get("cost") or {}).get("min"))
        if min_amount is not None and amount < float(min_amount):
            raise ExecutionError("Order amount is below the exchange minimum")
        if min_cost is not None and notional < float(min_cost):
            raise ExecutionError("Order value is below the exchange minimum")
        return amount

    async def open_position(
        self,
        side: str,
        price: float,
        balance: dict[str, Any] | None,
        equity: float,
    ) -> dict[str, Any]:
        if side not in {"long", "short"}:
            raise ExecutionError("Position side must be long or short")
        if self.position():
            raise ExecutionError("Refusing to open a second position")
        if not self.derivative and side != "long":
            raise ExecutionError("Spot markets support long positions only")
        if self.settings.live_trading:
            if balance is None:
                balance = await self.gateway.fetch_balance()
            quote_free = self.gateway.free_balance(balance, self.settings.quote_currency)
        else:
            quote_free = float(self.store.state["paper_quote_balance"])

        if self.derivative:
            leverage = self.settings.futures_leverage
            margin_budget = min(equity * self.settings.max_position_fraction, quote_free)
            margin_budget /= 1 + self.settings.estimated_fee_rate * leverage
            notional = margin_budget * leverage
            amount = notional / (price * self._contract_size())
        else:
            notional = quote_free * self.settings.max_position_fraction
            amount = notional / (price * (1 + self.settings.estimated_fee_rate + self.settings.paper_slippage_pct))
        amount = self._validate_limits(amount, price)

        if self.settings.live_trading:
            exchange_side = "buy" if side == "long" else "sell"
            await self._live_order(exchange_side, amount, price, position_side=side)
            return self.position() or {}

        if self.derivative:
            fill_price = price * (1 + self.settings.paper_slippage_pct if side == "long" else 1 - self.settings.paper_slippage_pct)
            contracts = amount
            base_amount = contracts * self._contract_size()
            filled_notional = contracts * self._contract_size() * fill_price
            margin = filled_notional / self.settings.futures_leverage
            fee = filled_notional * self.settings.estimated_fee_rate
            if margin + fee > quote_free:
                raise ExecutionError("Paper futures order would exceed available collateral")
            self.store.state["paper_quote_balance"] = quote_free - margin - fee
            position = {
                "side": side,
                "amount": contracts,
                "base_amount": base_amount,
                "margin": margin,
                "entry_price": fill_price,
                "opened_at": int(time.time()),
            }
        else:
            fill_price = price * (1 + self.settings.paper_slippage_pct)
            gross = amount * fill_price
            fee = gross * self.settings.estimated_fee_rate
            if gross + fee > quote_free:
                raise ExecutionError("Paper order would exceed available quote balance")
            self.store.state["paper_quote_balance"] = quote_free - gross - fee
            position = {
                "side": "long",
                "amount": amount,
                "entry_price": (gross + fee) / amount,
                "opened_at": int(time.time()),
            }
        self.store.state["position"] = position
        self._record_trade()
        self.store.save()
        return position

    async def close_position(self, price: float, balance: dict[str, Any] | None) -> dict[str, float]:
        position = self.position()
        if not position:
            return {"filled": 0.0, "price": price, "pnl": 0.0}
        position_side = self.position_side(position)
        amount = float(position["amount"])
        if self.settings.live_trading:
            if not self.derivative:
                if balance is None:
                    balance = await self.gateway.fetch_balance()
                amount = min(amount, self.gateway.free_balance(balance, self.settings.base_currency))
                amount = self._validate_limits(amount, price)
            exchange_side = "sell" if position_side == "long" else "buy"
            return await self._live_order(
                exchange_side,
                amount,
                price,
                reduce_only=self.derivative,
                closing_position=True,
                position_side=position_side,
            )

        if self.derivative:
            fill_price = price * (1 - self.settings.paper_slippage_pct if position_side == "long" else 1 + self.settings.paper_slippage_pct)
            sign = 1 if position_side == "long" else -1
            contracts = amount
            notional = contracts * self._contract_size() * fill_price
            pnl = sign * (fill_price - float(position["entry_price"])) * float(position["base_amount"])
            fee = notional * self.settings.estimated_fee_rate
            self.store.state["paper_quote_balance"] = (
                float(self.store.state["paper_quote_balance"]) + float(position["margin"]) + pnl - fee
            )
        else:
            fill_price = price * (1 - self.settings.paper_slippage_pct)
            gross = amount * fill_price
            fee = gross * self.settings.estimated_fee_rate
            self.store.state["paper_quote_balance"] = float(self.store.state["paper_quote_balance"]) + gross - fee
            pnl = (fill_price - float(position["entry_price"])) * amount
        self.store.state["position"] = None
        self._record_trade()
        self.store.save()
        return {"filled": amount, "price": fill_price, "fee": fee, "pnl": pnl}

    async def _live_order(
        self,
        exchange_side: str,
        amount: float,
        reference_price: float,
        *,
        reduce_only: bool = False,
        closing_position: bool = False,
        position_side: str | None = None,
    ) -> dict[str, float]:
        amount = self._validate_limits(amount, reference_price)
        intent = {
            "id": str(uuid.uuid4()),
            "side": exchange_side,
            "position_side": position_side,
            "amount": amount,
            "symbol": self.settings.symbol,
            "reduce_only": reduce_only,
            "created_at": int(time.time()),
        }
        self.store.prepare_order(intent)
        order = await self.gateway.market_order(exchange_side, amount, reduce_only=reduce_only)
        status = order.get("status")
        filled = float(order.get("filled") or 0)
        if status != "closed" or filled <= 0:
            raise ExecutionError(
                f"Exchange order did not return a confirmed closed fill (status={status!r}); "
                "the pending intent is retained to prevent duplicate execution"
            )
        average = float(order.get("average") or order.get("price") or 0)
        cost = float(order.get("cost") or 0)
        if average <= 0 and cost > 0:
            average = cost / (filled * self._contract_size() if self.derivative else filled)
        if average <= 0:
            raise ExecutionError("Exchange confirmed a fill but supplied no usable average price")
        quote_fee, base_fee = _market_fee(order, self.settings)

        if self.derivative and not closing_position:
            contracts = filled
            base_amount = contracts * self._contract_size()
            notional = cost or base_amount * average
            self.store.state["position"] = {
                "side": position_side,
                "amount": contracts,
                "base_amount": base_amount,
                "margin": notional / self.settings.futures_leverage,
                "entry_price": average,
                "opened_at": int(time.time()),
            }
        elif self.derivative and closing_position:
            current = self.position()
            remaining = max(0.0, float(current["amount"]) - filled) if current else 0.0
            if current and remaining > 1e-12:
                remaining_fraction = remaining / float(current["amount"])
                self.store.state["position"] = {
                    **current,
                    "amount": remaining,
                    "base_amount": float(current["base_amount"]) * remaining_fraction,
                    "margin": float(current["margin"]) * remaining_fraction,
                }
            else:
                self.store.state["position"] = None
        elif not closing_position and exchange_side == "buy":
            net_amount = max(0.0, filled - base_fee)
            if net_amount <= 0:
                raise ExecutionError("Buy fill was fully consumed by fees")
            entry_cost = (cost or filled * average) + quote_fee
            self.store.state["position"] = {
                "side": "long",
                "amount": net_amount,
                "entry_price": entry_cost / net_amount,
                "opened_at": int(time.time()),
            }
        else:
            current = self.position()
            remaining = max(0.0, float(current["amount"]) - filled - base_fee) if current else 0.0
            self.store.state["position"] = (
                {**current, "amount": remaining} if current and remaining > 1e-12 else None
            )

        self._record_trade()
        self.store.state["pending_order"] = None
        self.store.save()
        return {"filled": filled, "price": average, "fee": quote_fee + base_fee, "pnl": 0.0}

    def _record_trade(self) -> None:
        self.store.state["trades_today"] = int(self.store.state.get("trades_today", 0)) + 1
        self.store.state["last_trade_epoch"] = time.time()
