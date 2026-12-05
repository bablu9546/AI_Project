from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from .config import Settings


@dataclass(frozen=True)
class RiskSnapshot:
    allow_entries: bool
    force_close: bool
    reason: str | None
    daily_return: float
    drawdown: float


class RiskManager:
    def __init__(self, settings: Settings, state: dict[str, Any]):
        self.settings = settings
        self.state = state

    def update(self, equity: float, now: datetime | None = None) -> RiskSnapshot:
        now = now or datetime.now(timezone.utc)
        today = now.astimezone(timezone.utc).date().isoformat()
        if self.state.get("day") != today:
            self.state["day"] = today
            self.state["day_start_equity"] = equity
            self.state["trades_today"] = 0
        if not self.state.get("day_start_equity"):
            self.state["day_start_equity"] = equity
        if not self.state.get("peak_equity"):
            self.state["peak_equity"] = equity

        day_start = max(float(self.state["day_start_equity"]), 1e-12)
        peak = max(float(self.state["peak_equity"]), equity)
        self.state["peak_equity"] = peak
        daily_return = (equity - day_start) / day_start
        drawdown = (peak - equity) / max(peak, 1e-12)

        if daily_return <= -self.settings.max_daily_loss_pct:
            return RiskSnapshot(False, True, "daily loss limit reached", daily_return, drawdown)
        if drawdown >= self.settings.max_drawdown_pct:
            return RiskSnapshot(False, True, "maximum drawdown reached", daily_return, drawdown)
        return RiskSnapshot(True, False, None, daily_return, drawdown)

    def may_open_position(self, *, kill_switch_active: bool) -> tuple[bool, str | None]:
        if kill_switch_active:
            return False, "kill switch is active"
        if int(self.state.get("trades_today", 0)) >= self.settings.max_trades_per_day:
            return False, "daily trade limit reached"
        elapsed = datetime.now(timezone.utc).timestamp() - float(self.state.get("last_trade_epoch", 0))
        if elapsed < self.settings.trade_cooldown_seconds:
            return False, "trade cooldown is active"
        return True, None
