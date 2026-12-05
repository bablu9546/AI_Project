from __future__ import annotations

import asyncio
import smtplib
import ssl
from email.message import EmailMessage
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .config import Settings


class AlertManager:
    def __init__(self, settings: Settings):
        self.settings = settings

    async def send(self, subject: str, message: str) -> None:
        if self.settings.telegram_bot_token:
            await asyncio.to_thread(self._send_telegram, f"{subject}\n{message}")
        if self.settings.smtp_host:
            await asyncio.to_thread(self._send_email, subject, message)

    def _send_telegram(self, message: str) -> None:
        url = f"https://api.telegram.org/bot{self.settings.telegram_bot_token}/sendMessage"
        body = urlencode({"chat_id": self.settings.telegram_chat_id, "text": message}).encode("utf-8")
        request = Request(url, data=body, headers={"Content-Type": "application/x-www-form-urlencoded"})
        with urlopen(request, timeout=10) as response:
            if response.status >= 300:
                raise RuntimeError(f"Telegram notification failed with HTTP {response.status}")

    def _send_email(self, subject: str, message: str) -> None:
        email = EmailMessage()
        email["Subject"] = subject
        email["From"] = self.settings.email_from
        email["To"] = self.settings.email_to
        email.set_content(message)
        context = ssl.create_default_context()
        with smtplib.SMTP(self.settings.smtp_host, self.settings.smtp_port, timeout=10) as server:
            server.ehlo()
            server.starttls(context=context)
            server.ehlo()
            server.login(self.settings.smtp_username, self.settings.smtp_password)
            server.send_message(email)
