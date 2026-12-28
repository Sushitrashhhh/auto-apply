# NCR Startup Scout

Automated job discovery, contact verification, resume tailoring, and outreach tracking for software and AI roles across Delhi NCR.

Built solo to run in production every weekday instead of manually tracking spreadsheets and job boards. Currently indexing **7,800+ startups**, **1,700+ job openings**, and **200+ automated collector runs** with **150+ verified outreach emails sent**.

---

## Architecture

```mermaid
flowchart LR
  A["8 Job Boards & Startup Directories<br/>(Python + Playwright)"] --> B["Filters & Normalization<br/>(role, MNC, unpaid, aggregator)"]
  B --> C[("PostgreSQL + Prisma<br/>Startups, Openings, Outreach")]
  C --> D["Website & Email Discovery<br/>(Careers Scan + Search API)"]
  D --> E["Deliverability Gate<br/>(MX lookup + bounce deprecation)"]
  E --> F["Tailoring & PDF Renderer<br/>(LLM + LaTeX-style A4 via Playwright)"]
  F --> G["SMTP Sender & Follow-ups<br/>(Daily caps + priority ranking)"]
  G --> H["IMAP Sync<br/>(Bounces + Reply Detection)"]
  H --> C
  C --> I["Next.js 16 Dashboard"]
```

---

## What It Does

- **Multi-source collection (`collector/sources_directories.py`, `scripts/ingest-jobs.ts`)**
  Collects live NCR software, backend, full-stack, and AI/ML openings from LinkedIn Jobs, Wellfound, Internshala, Unstop, Instahyre, CareerLift, DevsUnite, and GullyHire, with automatic pruning of openings older than 90 days (`src/lib/prune-jobs.ts`) that are not referenced by outreach history.
- **Website & contact discovery (`src/lib/website-resolver.ts`, `src/lib/outreach-engine.ts`)**
  Resolves missing startup websites before scanning official career and contact pages for published hiring/founder emails. Prioritizes fresh postings (`<= 72h`) missing websites ahead of older backlog.
- **Deliverability & noise gates (`src/lib/email-filter.ts`, `src/lib/email-deprecation.ts`, `src/lib/role-filter.ts`)**
  Checks DNS MX records before queuing and sending, blocks big MNCs, unpaid roles, hiring-drive aggregators, and generic dead addresses, and permanently deprecates bounced emails across discovery, queueing, and sending.
- **Priority-ranked outreach & follow-ups (`scripts/auto-apply-weekday.ts`)**
  Ranks daily sends by inbox signal (`hiring_hr` → `founders@` → `team@`/`hello@` → `contact@`), generates tailored single-page A4 LaTeX-style PDF resumes via Playwright (`src/lib/resume-pdf.ts`, `src/lib/gmail-sender.ts`), sends under safe daily caps (`25` new + `15` follow-ups/day), and emails a daily digest of portal-only roles that have no public email.
- **Read-only IMAP feedback loop (`collector/sync_bounces.py`, `collector/sync_replies.py`)**
  Detects DSN bounces to stop re-sending to dead mailboxes, and scans recent inbox headers in batched read-only mode to detect human replies (excluding auto-receipts, mailing lists, and pre-send receipts), clearing follow-ups automatically.
- **Scheduled in CI (`.github/workflows/`)**
  `jobs-pulse.yml` refreshes live openings, `weekday-apply.yml` runs Mon–Fri IST outreach + syncs within a 30-minute timeout budget, and `scout-refresh.yml` refreshes startup records.

---

## Real Engineering Bugs Found & Fixed

- **Search quota exhaustion causing false 7-day lockouts:** When the search API hit its daily cap, failed lookups were previously treated as "no email found" and put valid startups on a 7-day cooldown, collapsing the queue to 1 company. Fixed by gating cooldown writes on remaining quota, resetting falsely locked rows, and separating fresh missing-website resolution from backfill.
- **Fresh-job starvation in the scanner:** Existing-website rows filled the entire scan cap before fresh postings missing websites were resolved, starving newly scraped roles. Fixed with a dedicated fresh missing-website budget resolved first.
- **Slow IMAP reply sync & receipt false positives:** Per-message header fetching timed out on 400 messages; batching `BODY.PEEK[HEADER.FIELDS ...]` in chunks of 50 brought runtime under 5 seconds. Added strict `replyDate >= sentAt` and auto-receipt subject filtering after an older application receipt was mistakenly flagged as a reply.
- **Unstop stipend field mismatch:** Unstop's top-level `isPaid` field indicates applicant registration fees rather than internship pay; switched filtering to `jobDetail.paid_unpaid` to avoid dropping paid roles or letting unpaid ones through.
- **Avoiding premature optimization on send timing:** Rather than splitting daily outreach into multiple waves on a tiny sample (3 replies across 129 emails), kept a single send window and added read-only IMAP reply tracking to gather real conversion data first.
- **CI timeout clipping mid-batch:** Increased the `weekday-apply.yml` timeout from 15 to 30 minutes after the batch reached 18/20 sends before hitting the limit, leaving room for 25 new emails + 15 follow-ups.

---

## Stack

- **Web / API:** Next.js 16, React 19, TypeScript, Tailwind CSS
- **Database:** PostgreSQL with Prisma ORM 6
- **Collectors & Sync:** Python 3.11 (`httpx`, `beautifulsoup4`, `lxml`, `feedparser`, Playwright, stdlib `imaplib`)
- **PDF & Email:** Playwright Chromium (A4 PDF export), Nodemailer (Gmail SMTP)
- **Automation:** GitHub Actions

---

## Repository Structure

```text
.
├── collector/
│   ├── run.py                  # Startup/funding collector runner
│   ├── sources_directories.py  # 8 live job board & directory scrapers
│   ├── sync_bounces.py         # IMAP bounce detector -> email deprecation
│   └── sync_replies.py         # Read-only batched IMAP reply detector
├── prisma/
│   └── schema.prisma           # Startup, JobOpening, OutreachApplication, MasterProfile
├── scripts/
│   ├── ingest-jobs.ts          # Live jobs ingestion + 90d pruning
│   ├── ingest.ts               # Startup ingestion + 90d pruning
│   └── auto-apply-weekday.ts   # Daily discovery, MX gate, tailoring, SMTP & follow-ups
├── src/
│   ├── app/api/                # REST endpoints for jobs, startups, outreach
│   └── lib/                    # Role/email filters, deprecation, resolver, PDF, mailer
└── .github/workflows/          # Scheduled CI jobs (jobs-pulse, weekday-apply, scout-refresh)
```

---

## Local Setup

```bash
npm install
npx prisma generate
npx prisma db push

# Python collector environment
python3 -m venv collector/.venv
collector/.venv/bin/pip install -r collector/requirements.txt
collector/.venv/bin/playwright install chromium

# Configure .env with:
# DATABASE_URL, GMAIL_USER, GMAIL_APP_PASSWORD, GEMINI_API_KEY
# Optional: SERPER_API_KEY, BRAVE_SEARCH_API_KEY, OUTREACH_DAILY_CAP, OUTREACH_FOLLOWUP_DAILY_CAP

npm run dev
```

Useful scripts:

```bash
npm run jobs:sync          # Sync live job postings & prune >90d stale rows
OUTREACH_DRY_RUN=true npm run outreach:weekday
```
