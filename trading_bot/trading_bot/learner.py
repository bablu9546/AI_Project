from __future__ import annotations

import random
from typing import Any


class QLearner:
    """Small tabular online Q-learner for coarse market states and spot actions."""

    ACTIONS = ("hold", "buy", "sell")

    def __init__(self, state: dict[str, Any], *, alpha: float = 0.12, gamma: float = 0.92,
                 epsilon: float = 0.04, warmup_updates: int = 100):
        self.state = state
        self.q_table: dict[str, list[float]] = state.setdefault("q_table", {})
        self.memory = state.setdefault("learner", {
            "previous_state": None,
            "previous_action": None,
            "updates": 0,
        })
        self.alpha = alpha
        self.gamma = gamma
        self.epsilon = epsilon
        self.warmup_updates = warmup_updates

    @property
    def updates(self) -> int:
        return int(self.memory.get("updates", 0))

    def _values(self, key: str) -> list[float]:
        values = self.q_table.get(key)
        if not isinstance(values, list) or len(values) != len(self.ACTIONS):
            values = [0.0] * len(self.ACTIONS)
            self.q_table[key] = values
        return values

    def decide(self, state_key: str, reward: float, valid_actions: list[str],
               baseline_action: str, *, explore: bool) -> str:
        previous_state = self.memory.get("previous_state")
        previous_action = self.memory.get("previous_action")
        if previous_state is not None and previous_action in self.ACTIONS:
            previous_values = self._values(str(previous_state))
            action_index = self.ACTIONS.index(previous_action)
            next_values = self._values(state_key)
            bootstrap = max(next_values[self.ACTIONS.index(action)] for action in valid_actions)
            reward = max(-1.0, min(1.0, reward))
            previous_values[action_index] += self.alpha * (
                reward + self.gamma * bootstrap - previous_values[action_index]
            )
            self.memory["updates"] = self.updates + 1

        if baseline_action not in valid_actions:
            baseline_action = "hold" if "hold" in valid_actions else valid_actions[0]

        if explore and random.random() < self.epsilon:
            selected = random.choice(valid_actions)
        elif self.updates < self.warmup_updates:
            selected = baseline_action
        else:
            values = self._values(state_key)
            scored = [(values[self.ACTIONS.index(action)], action) for action in valid_actions]
            best = max(value for value, _ in scored)
            best_actions = [action for value, action in scored if abs(value - best) < 1e-12]
            selected = baseline_action if baseline_action in best_actions else best_actions[0]

        self.memory["previous_state"] = state_key
        self.memory["previous_action"] = selected
        return selected
