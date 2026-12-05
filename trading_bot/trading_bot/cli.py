from __future__ import annotations

import argparse
import asyncio
import logging
from logging.handlers import RotatingFileHandler
import sys

from . import __version__
from .config import ConfigurationError, load_settings
from .engine import TradingEngine, check_exchange
from .storage import ProcessLock, StateError, StateStore


def configure_logging(settings) -> logging.Logger:
    settings.log_path.parent.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger("trading_bot")
    logger.setLevel(getattr(logging, settings.log_level, logging.INFO))
    logger.handlers.clear()
    formatter = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    console = logging.StreamHandler()
    console.setFormatter(formatter)
    file_handler = RotatingFileHandler(settings.log_path, maxBytes=5_000_000, backupCount=5, encoding="utf-8")
    file_handler.setFormatter(formatter)
    logger.addHandler(console)
    logger.addHandler(file_handler)
    logger.propagate = False
    return logger


async def _run(args: argparse.Namespace) -> int:
    settings = load_settings()
    logger = configure_logging(settings)
    if args.check:
        await check_exchange(settings, logger)
        return 0

    mode = "live" if settings.live_trading else "paper"
    with ProcessLock(settings.database_path):
        store = StateStore(
            settings.database_path,
            settings.identity,
            mode,
            settings.paper_starting_quote,
        )
        try:
            engine = TradingEngine(settings, store, logger)
            await engine.run(once=args.once)
        finally:
            store.close()
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="trading-bot",
        description="Backend-only, risk-managed spot trading bot. Paper trading is the default.",
    )
    parser.add_argument("--check", action="store_true", help="check exchange market data and live balance connectivity; place no orders")
    parser.add_argument("--once", action="store_true", help="process at most one new completed candle and exit")
    parser.add_argument("--version", action="version", version=f"trading-bot {__version__}")
    args = parser.parse_args()
    try:
        raise SystemExit(asyncio.run(_run(args)))
    except KeyboardInterrupt:
        raise SystemExit(130)
    except (ConfigurationError, StateError, ValueError, RuntimeError) as exc:
        logging.getLogger("trading_bot").error("Stopped safely: %s", exc)
        raise SystemExit(2)


if __name__ == "__main__":
    main()
