from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence


@dataclass(frozen=True)
class Indicators:
    close: float
    ema_fast: float
    ema_slow: float
    rsi: float
    atr_pct: float

    @property
    def baseline_action(self) -> str:
        if self.ema_fast > self.ema_slow and self.close > self.ema_slow and 30 <= self.rsi <= 68:
            return "buy"
        if self.ema_fast < self.ema_slow or self.rsi >= 75:
            return "sell"
        return "hold"

    def state_key(self, position: str | bool | None) -> str:
        gap = (self.ema_fast / self.ema_slow) - 1 if self.ema_slow else 0
        trend = "up" if gap > 0.001 else "down" if gap < -0.001 else "flat"
        momentum = "low" if self.rsi < 35 else "high" if self.rsi > 65 else "mid"
        volatility = "high" if self.atr_pct >= 0.015 else "low"
        if position is True:
            position_label = "long"
        elif position is False or position is None:
            position_label = "flat"
        else:
            position_label = position
        return f"{trend}|{momentum}|{volatility}|{position_label}"


def calculate_indicators(candles: Sequence[Sequence[float]]) -> Indicators:
    if len(candles) < 60:
        raise ValueError("At least 60 completed candles are required")
    closes = [float(candle[4]) for candle in candles]
    highs = [float(candle[2]) for candle in candles]
    lows = [float(candle[3]) for candle in candles]
    if any(value <= 0 for value in closes[-60:]):
        raise ValueError("Candle close prices must be positive")

    ema_fast = _ema(closes[-60:], 12)
    ema_slow = _ema(closes[-60:], 26)
    changes = [closes[index] - closes[index - 1] for index in range(len(closes) - 14, len(closes))]
    gains = [max(change, 0) for change in changes]
    losses = [max(-change, 0) for change in changes]
    avg_gain = sum(gains) / 14
    avg_loss = sum(losses) / 14
    if avg_loss == 0:
        rsi = 100.0 if avg_gain else 50.0
    else:
        rs = avg_gain / avg_loss
        rsi = 100 - (100 / (1 + rs))

    true_ranges: list[float] = []
    for index in range(len(closes) - 14, len(closes)):
        previous_close = closes[index - 1]
        true_ranges.append(max(
            highs[index] - lows[index],
            abs(highs[index] - previous_close),
            abs(lows[index] - previous_close),
        ))
    atr_pct = (sum(true_ranges) / len(true_ranges)) / closes[-1]
    return Indicators(closes[-1], ema_fast, ema_slow, rsi, atr_pct)


def _ema(values: Sequence[float], period: int) -> float:
    alpha = 2 / (period + 1)
    result = sum(values[:period]) / period
    for value in values[period:]:
        result = alpha * value + (1 - alpha) * result
    return result
