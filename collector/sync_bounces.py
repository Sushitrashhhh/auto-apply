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
HARD_BOUNCE_RE = re.compile(
    r"Address not found|NoSuchUser|does not exist|no such user|user unknown|"
    r"unknown user|mailbox unavailable|account (?:is )?disabled|"
    r"couldn't be found|invalid mailbox|5\.1\.1\b|5\.1\.0\b|5\.1\.10\b|"
    r"Recipient address rejected(?::\s*(?:User unknown|No such user|Mailbox not found|Invalid))?",
    re.IGNORECASE,
)
GOOGLE_SENDER_BLOCK_RE = re.compile(
    r"support\.google\.com/mail/answer/69585|appears suspicious and wasn't delivered",
    re.IGNORECASE,
)
RELAY_SENDER_BLOCK_RE = re.compile(
    r"\[CSR\]\s*Account blocked|console\.mailchannels\.net/insights/bounce",
    re.IGNORECASE,
)


def classify_dsn_message(
    body: str, own_address: str = ""
) -> tuple[str, set[str]]:
    """Classify a mailer-daemon DSN body into ('bounced' | 'google_block' | 'relay_block', recipients).

    Genuine recipient hard bounces (e.g. Address not found / NoSuchUser / 5.1.1) always
    take precedence over sender-side block notices.
    """
    is_hard_bounce = bool(HARD_BOUNCE_RE.search(body))
    is_google_block = bool(GOOGLE_SENDER_BLOCK_RE.search(body))
    is_relay_block = bool(RELAY_SENDER_BLOCK_RE.search(body))

    recipients: set[str] = set()
    own_low = own_address.strip().lower()
    for pattern in (FINAL_RECIPIENT_RE, PHRASE_RE):
        for match in pattern.finditer(body):
            addr = match.group(1).strip().lower()
            if addr and addr != own_low:
                recipients.add(addr)

    if is_hard_bounce:
        return "bounced", recipients
    if is_google_block:
        return "google_block", recipients
    if is_relay_block:
        return "relay_block", recipients
    return "bounced", recipients


def aggregate_dsn_results(
    entries: list[tuple[str, datetime.datetime | None]],
    own_address: str = "",
    cooldown_hours: int = 6,
    now_utc: datetime.datetime | None = None,
) -> dict[str, object]:
    bounced: set[str] = set()
    sender_blocked: set[str] = set()
    latest_google_block: datetime.datetime | None = None
    ref_now = now_utc or datetime.datetime.now(datetime.timezone.utc)

    for body, msg_dt in entries:
        kind, recipients = classify_dsn_message(body, own_address=own_address)
        if kind == "google_block" and msg_dt is not None:
            if latest_google_block is None or msg_dt > latest_google_block:
                latest_google_block = msg_dt
        if kind in ("google_block", "relay_block"):
            sender_blocked.update(recipients)
        else:
            bounced.update(recipients)

    recent_block = False
    if latest_google_block is not None:
        age_hours = (ref_now - latest_google_block).total_seconds() / 3600.0
        recent_block = age_hours < cooldown_hours

    # Hard bounces always take precedence over any earlier sender/relay block for the same address.
    return {
        "bounced": sorted(bounced),
        "sender_blocked": sorted(sender_blocked - bounced),
        "recent_sender_block": recent_block,
        "latest_sender_block_at": (
            latest_google_block.isoformat() if latest_google_block else None
        ),
    }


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


def fetch_bounces(days: int = 14, cooldown_hours: int = 6) -> dict[str, object]:
    user = (os.environ.get("GMAIL_USER") or "").strip()
    pw = (os.environ.get("GMAIL_APP_PASSWORD") or "").replace(" ", "").strip()
    if not user or not pw:
        return {
            "bounced": [],
            "sender_blocked": [],
            "recent_sender_block": False,
            "latest_sender_block_at": None,
        }

    entries: list[tuple[str, datetime.datetime | None]] = []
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
            entries.append((_extract_body(msg), _parse_msg_utc(msg)))
    finally:
        try:
            mailbox.logout()
        except Exception:
            pass

    return aggregate_dsn_results(
        entries,
        own_address=user,
        cooldown_hours=cooldown_hours,
    )


def main() -> None:
    days = int(os.environ.get("BOUNCE_LOOKBACK_DAYS") or "14")
    cooldown_hours = int(os.environ.get("SENDER_BLOCK_COOLDOWN_HOURS") or "6")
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
