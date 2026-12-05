from __future__ import annotations

import json
import os
import sqlite3
from contextlib import AbstractContextManager
from pathlib import Path
from typing import Any


class StateError(RuntimeError):
    pass


def fresh_state(identity: str, mode: str, starting_quote: float) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "identity": identity,
        "mode": mode,
        "q_table": {},
        "learner": {"previous_state": None, "previous_action": None, "updates": 0},
        "paper_quote_balance": starting_quote,
        "position": None,
        "pending_order": None,
        "day": None,
        "day_start_equity": None,
        "peak_equity": None,
        "last_equity": None,
        "last_candle_ms": None,
        "last_trade_epoch": 0.0,
        "trades_today": 0,
    }


class StateStore:
    def __init__(self, path: Path, identity: str, mode: str, starting_quote: float):
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(path, timeout=15)
        self.connection.execute("PRAGMA journal_mode=WAL")
        self.connection.execute("PRAGMA synchronous=FULL")
        self.connection.execute(
            "CREATE TABLE IF NOT EXISTS bot_state (id INTEGER PRIMARY KEY CHECK(id = 1), payload TEXT NOT NULL)"
        )
        self.connection.commit()
        row = self.connection.execute("SELECT payload FROM bot_state WHERE id = 1").fetchone()
        if row is None:
            self.state = fresh_state(identity, mode, starting_quote)
            self.save()
        else:
            try:
                self.state = json.loads(row[0])
            except (TypeError, json.JSONDecodeError) as exc:
                raise StateError(f"State database is unreadable: {path}") from exc
            if self.state.get("identity") != identity:
                raise StateError("State database belongs to a different exchange, symbol, or timeframe")
            if self.state.get("mode") != mode:
                raise StateError("State database mode differs from LIVE_TRADING; use a separate DATABASE_PATH")
            if self.state.get("pending_order"):
                pending = self.state["pending_order"]
                raise StateError(
                    "An order may have reached the exchange before the previous process stopped. "
                    f"Reconcile order intent {pending!r} manually, then clear it from the database."
                )
            self._upgrade()

    def _upgrade(self) -> None:
        defaults = fresh_state(
            str(self.state.get("identity", "")),
            str(self.state.get("mode", "paper")),
            float(self.state.get("paper_quote_balance", 10000)),
        )
        changed = False
        for key, value in defaults.items():
            if key not in self.state:
                self.state[key] = value
                changed = True
        if changed:
            self.save()

    def save(self) -> None:
        payload = json.dumps(self.state, separators=(",", ":"), allow_nan=False)
        with self.connection:
            self.connection.execute(
                "INSERT INTO bot_state(id, payload) VALUES(1, ?) "
                "ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                (payload,),
            )

    def prepare_order(self, intent: dict[str, Any]) -> None:
        if self.state.get("pending_order"):
            raise StateError("Cannot submit an order while another order intent is pending")
        self.state["pending_order"] = intent
        self.save()

    def clear_pending_order(self) -> None:
        self.state["pending_order"] = None
        self.save()

    def close(self) -> None:
        self.connection.close()


class ProcessLock(AbstractContextManager["ProcessLock"]):
    """Prevent a second local bot process from trading the same state."""

    def __init__(self, path: Path):
        self.path = path.with_suffix(path.suffix + ".lock")
        self.handle = None

    def __enter__(self) -> "ProcessLock":
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.handle = self.path.open("a+b")
        self.handle.seek(0, os.SEEK_END)
        if self.handle.tell() == 0:
            self.handle.write(b"0")
            self.handle.flush()
        self.handle.seek(0)
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(self.handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            self.handle.close()
            self.handle = None
            raise StateError("Another bot process already holds the state lock") from exc
        return self

    def __exit__(self, exc_type, exc_value, traceback) -> None:
        if self.handle is None:
            return
        self.handle.seek(0)
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(self.handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
        self.handle.close()
        self.handle = None
