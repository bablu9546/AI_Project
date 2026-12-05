FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app
COPY pyproject.toml README.md ./
COPY trading_bot ./trading_bot
RUN pip install --no-cache-dir . \
    && useradd --create-home --uid 10001 bot \
    && mkdir -p /app/var \
    && chown -R bot:bot /app

USER bot
VOLUME ["/app/var"]
ENTRYPOINT ["trading-bot"]
