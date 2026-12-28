"""Read-only Gmail IMAP scanner that outputs bounced and sender-blocked addresses as JSON.

Uses SELECT readonly=True and BODY.PEEK[] so mailbox read/unread state is never altered.
Separates genuine dead/non-existent recipient bounces from sender-side outbound blocks
(e.g. Google support.google.com/mail/answer/69585 or MailChannels relay blocks) so valid
startup mailboxes are not permanently blacklisted when Gmail throttles a send burst.
"""

from __future__ import annotations

import datetime
import email
from email.utils import parsedate_to_datetime
import imaplib
import json
import os
import re
import sys


FINAL_RECIPIENT_RE = re.compile(
    r"(?:Final-Recipient|Original-Recipient|X-Failed-Recipients)[:\s]*(?:rfc822;\s*)?"
    r"([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})",
    re.IGNORECASE,
)
PHRASE_RE = re.compile(
    r"(?:wasn't delivered to|could not be delivered to|Message blocked.{0,80}?to|"
    r"Your message to|Address not found[^a-zA-Z0-9@]{0,30}|expanded from\s*<)"
    r"\s*([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})",
    re.IGNORECASE | re.DOTALL,
)
GOOGLE_SENDER_BLOCK_RE = re.compile(
    r"support\.google\.com/mail/answer/69585|appears suspicious and wasn't delivered",
    re.IGNORECASE,
)
RELAY_SENDER_BLOCK_RE = re.compile(
    r"\[CSR\]\s*Account blocked|console\.mailchannels\.net/insights/bounce",
    re.IGNORECASE,
)


def _extract_body(msg: email.message.Message) -> str:
    body = ""
    if msg.is_multipart():
        for part in msg.walk():
            ct = part.get_content_type()
            if ct in ("text/plain", "message/delivery-status", "text/rfc822-headers"):
                payload = part.get_payload(decode=True)
                if payload:
                    body += payload.decode("utf-8", "ignore") + "\n"
                elif ct == "message/delivery-status":
                    body += str(part.get_payload()) + "\n"
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            body = payload.decode("utf-8", "ignore")
    return body


def _parse_msg_utc(msg: email.message.Message) -> datetime.datetime | None:
    raw_date = msg.get("Date")
    if not raw_date:
        return None
    try:
        dt = parsedate_to_datetime(raw_date)
        if dt.tzinfo is None:
            return dt.replace(tzinfo=datetime.timezone.utc)
        return dt.astimezone(datetime.timezone.utc)
    except Exception:
        return None


def fetch_bounces(days: int = 14, cooldown_hours: int = 18) -> dict[str, object]:
    user = (os.environ.get("GMAIL_USER") or "").strip()
    pw = (os.environ.get("GMAIL_APP_PASSWORD") or "").replace(" ", "").strip()
    if not user or not pw:
        return {
            "bounced": [],
            "sender_blocked": [],
            "recent_sender_block": False,
            "latest_sender_block_at": None,
        }

    bounced: set[str] = set()
    sender_blocked: set[str] = set()
    latest_google_block: datetime.datetime | None = None
    now_utc = datetime.datetime.now(datetime.timezone.utc)
    since = (datetime.date.today() - datetime.timedelta(days=days)).strftime("%d-%b-%Y")
    mailbox = imaplib.IMAP4_SSL("imap.gmail.com", 993, timeout=15)
    try:
        mailbox.login(user, pw)
        mailbox.select("INBOX", readonly=True)
        typ, data = mailbox.search(None, f'(SINCE {since} FROM "mailer-daemon")')
        if typ != "OK" or not data or not data[0]:
            return {
                "bounced": [],
                "sender_blocked": [],
                "recent_sender_block": False,
                "latest_sender_block_at": None,
            }
        for mid in data[0].split():
            ftyp, msg_data = mailbox.fetch(mid, "(BODY.PEEK[])")
            if ftyp != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
                continue
            msg = email.message_from_bytes(msg_data[0][1])
            body = _extract_body(msg)

            is_google_block = bool(GOOGLE_SENDER_BLOCK_RE.search(body))
            is_relay_block = bool(RELAY_SENDER_BLOCK_RE.search(body))
            is_sender_block = is_google_block or is_relay_block

            if is_google_block:
                msg_dt = _parse_msg_utc(msg)
                if msg_dt and (latest_google_block is None or msg_dt > latest_google_block):
                    latest_google_block = msg_dt

            target_set = sender_blocked if is_sender_block else bounced
            for pattern in (FINAL_RECIPIENT_RE, PHRASE_RE):
                for match in pattern.finditer(body):
                    addr = match.group(1).strip().lower()
                    if addr and addr != user.lower():
                        target_set.add(addr)
    finally:
        try:
            mailbox.logout()
        except Exception:
            pass

    recent_block = False
    if latest_google_block is not None:
        age_hours = (now_utc - latest_google_block).total_seconds() / 3600.0
        recent_block = age_hours < cooldown_hours

    return {
        "bounced": sorted(bounced - sender_blocked),
        "sender_blocked": sorted(sender_blocked),
        "recent_sender_block": recent_block,
        "latest_sender_block_at": (
            latest_google_block.isoformat() if latest_google_block else None
        ),
    }


def main() -> None:
    days = int(os.environ.get("BOUNCE_LOOKBACK_DAYS") or "14")
    cooldown_hours = int(os.environ.get("SENDER_BLOCK_COOLDOWN_HOURS") or "18")
    try:
        result = fetch_bounces(days=days, cooldown_hours=cooldown_hours)
    except Exception as exc:
        print(
            json.dumps(
                {
                    "bounced": [],
                    "sender_blocked": [],
                    "recent_sender_block": False,
                    "latest_sender_block_at": None,
                    "error": str(exc)[:200],
                }
            )
        )
        sys.exit(0)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
