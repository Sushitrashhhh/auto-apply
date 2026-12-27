"""Read-only Gmail IMAP scanner that outputs human replies as JSON.

Uses SELECT readonly=True and BODY.PEEK[] so mailbox read/unread state is never altered.
Filters out self, mailer-daemon, postmaster, no-reply senders, bulk/auto-submitted mail,
and newsletters carrying List-Unsubscribe.
"""

from __future__ import annotations

import datetime
import email
from email.header import decode_header
from email.utils import parseaddr
import imaplib
import json
import os
import re
import sys


IGNORE_LOCAL_RE = re.compile(
    r"^(mailer-daemon|postmaster|noreply|no-reply|donotreply|do-not-reply|notifications?|updates?|news|newsletter|alerts?|digest|bounce)",
    re.IGNORECASE,
)


def _decode_hdr(raw: str | None) -> str:
    if not raw:
        return ""
    parts: list[str] = []
    for chunk, charset in decode_header(raw):
        if isinstance(chunk, bytes):
            parts.append(chunk.decode(charset or "utf-8", "ignore"))
        else:
            parts.append(str(chunk))
    return " ".join("".join(parts).split())


def fetch_replies(days: int = 21) -> list[dict[str, str]]:
    user = (os.environ.get("GMAIL_USER") or "").strip()
    pw = (os.environ.get("GMAIL_APP_PASSWORD") or "").replace(" ", "").strip()
    if not user or not pw:
        return []

    user_low = user.lower()
    since = (datetime.date.today() - datetime.timedelta(days=days)).strftime("%d-%b-%Y")
    replies: list[dict[str, str]] = []
    mailbox = imaplib.IMAP4_SSL("imap.gmail.com", 993, timeout=15)
    try:
        mailbox.login(user, pw)
        mailbox.select("INBOX", readonly=True)
        typ, data = mailbox.search(None, f"(SINCE {since})")
        if typ != "OK" or not data or not data[0]:
            return []
        # Batch-fetch headers in chunks of 50 (1 IMAP round-trip per chunk instead of per-message)
        msg_ids = data[0].split()[-400:]
        for start in range(0, len(msg_ids), 50):
            chunk = b",".join(msg_ids[start : start + 50])
            ftyp, msg_data = mailbox.fetch(
                chunk,
                "(BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE AUTO-SUBMITTED PRECEDENCE LIST-UNSUBSCRIBE IN-REPLY-TO)])",
            )
            if ftyp != "OK" or not msg_data:
                continue
            for item in msg_data:
                if not isinstance(item, tuple):
                    continue
                msg = email.message_from_bytes(item[1])
                _, raw_from = parseaddr(msg.get("From") or "")
                sender = raw_from.strip().lower()
                if not sender or "@" not in sender or sender == user_low:
                    continue
                local = sender.split("@", 1)[0]
                if IGNORE_LOCAL_RE.search(local):
                    continue
                auto_sub = (msg.get("Auto-Submitted") or "").strip().lower()
                if auto_sub and auto_sub != "no":
                    continue
                prec = (msg.get("Precedence") or "").strip().lower()
                if prec in ("bulk", "list", "junk"):
                    continue
                if msg.get("List-Unsubscribe"):
                    continue
                subject = _decode_hdr(msg.get("Subject"))
                date_str = _decode_hdr(msg.get("Date"))
                replies.append({"from": sender, "subject": subject, "date": date_str})
    finally:
        try:
            mailbox.logout()
        except Exception:
            pass

    return replies


def main() -> None:
    days = int(os.environ.get("REPLY_LOOKBACK_DAYS") or "21")
    try:
        replies = fetch_replies(days=days)
    except Exception as exc:
        print(json.dumps({"replies": [], "error": str(exc)[:200]}))
        sys.exit(0)
    print(json.dumps({"replies": replies}))


if __name__ == "__main__":
    main()
