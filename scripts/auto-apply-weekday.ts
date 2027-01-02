import "../src/lib/load-env";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { resolvePythonExecutable } from "../src/lib/python-env";
import {
  deprecateBlockedEmails,
  DEPRECATED_EMAIL_TAG,
  loadDeprecatedEmails,
  sweepAndDeprecateInvalidQueued,
} from "../src/lib/email-deprecation";
import {
  classifyViableOutreachEmail,
} from "../src/lib/email-filter";
import {
  evaluateOutreachCandidate,
} from "../src/lib/email-verifier";
import {
  renderTailoredResumePdf,
  sendOutreachEmail,
  sendSelfDigestEmail,
} from "../src/lib/gmail-sender";
import {
  buildBatchConfirmationEmail,
  getEmailPriorityRank,
  isActiveIstOutreachTime,
  isWithinRegionOfficeHours,
  resolveNextPendingBatchSlot,
} from "../src/lib/outreach-batches";
import {
  buildOutreachDedupIndex,
  checkDuplicateOutreach,
  registerOutreachInDedupIndex,
} from "../src/lib/outreach-dedup";
import {
  discoverDeepOutreachTargets,
  scoreAndTailorJob,
} from "../src/lib/outreach-engine";
import { isOutreachEnabled } from "../src/lib/outreach-guard";
import { ensureDbConnected, prisma } from "../src/lib/prisma";
import { buildResumeTex } from "../src/lib/resume-tex";
import { validateTailoredResume } from "../src/lib/resume-validator";
import { getSearchApiUsage, hasSearchApiConfigured } from "../src/lib/search-api";
import type { TailoredResumeData } from "../src/lib/resume-pdf";
import {
  isAggregatorCompanyName,
  isBigMncCompany,
  isEntryLevelOrInternSoftwareRole,
  isStrictSoftwareInternRole,
  OUTREACH_ELIGIBLE_ROLE_TYPES,
} from "../src/lib/role-filter";
import {
  isRecentlyScannedWithoutEmail,
  markStartupScanMiss,
  resolveAndSaveStartupWebsite,
} from "../src/lib/website-resolver";

const DAILY_CAP = Math.min(Number(process.env.OUTREACH_DAILY_CAP ?? "12") || 12, 30);
const PER_RUN_CAP = Math.min(Math.max(Number(process.env.OUTREACH_PER_RUN_CAP ?? "3") || 3, 1), 15);
const FOLLOWUP_DAILY_CAP = Math.min(Number(process.env.OUTREACH_FOLLOWUP_DAILY_CAP ?? "3") || 3, 15);
const FOLLOWUP_PER_RUN_CAP = Math.min(
  Math.max(Number(process.env.OUTREACH_FOLLOWUP_PER_RUN_CAP ?? "1") || 1, 1),
  10
);
const SEND_DELAY_MIN_SEC = Math.max(Number(process.env.OUTREACH_SEND_DELAY_MIN_SEC ?? "120") || 120, 15);
const SEND_DELAY_MAX_SEC = Math.max(
  Number(process.env.OUTREACH_SEND_DELAY_MAX_SEC ?? "180") || 180,
  SEND_DELAY_MIN_SEC
);
const SEND_CONFIRMATION = process.env.OUTREACH_SEND_CONFIRMATION !== "false";
const SAVE_TEX = process.env.OUTREACH_SAVE_TEX !== "false";
const FUNDED_COLD_RESERVE = Math.min(
  Math.max(Number(process.env.OUTREACH_FUNDED_COLD_RESERVE ?? "5") || 0, 0),
  10
);

function nextSendDelayMs(): number {
  const span = Math.max(0, SEND_DELAY_MAX_SEC - SEND_DELAY_MIN_SEC);
  return Math.round((SEND_DELAY_MIN_SEC + Math.random() * span) * 1000);
}
const FUNDED_COLD_TAG = "funded_cold_outreach";
const EARLY_FUNDED_STAGES = [
  "Seed",
  "Pre-Seed",
  "Pre-seed",
  "Pre-Series A",
  "Maiden Round",
  "EarlyTraction",
  "Prototype",
  "Series A",
];
const GENERIC_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.in",
  "outlook.com",
  "hotmail.com",
  "icloud.com",
  "proton.me",
  "protonmail.com",
]);

const MIN_MATCH_SCORE = Number(process.env.OUTREACH_MIN_SCORE ?? "70") || 70;
const MAX_JOB_AGE_HOURS = Number(process.env.OUTREACH_MAX_AGE_HOURS ?? "72") || 72;
const BACKFILL_MAX_AGE_DAYS = Number(process.env.OUTREACH_BACKFILL_DAYS ?? "90") || 90;
const DRY_RUN = process.env.OUTREACH_DRY_RUN === "true";
const SCAN_TARGET = 120;
const FRESH_MISSING_SITE_CAP = 40;
const MISSING_SITE_RESOLVE_CAP = 80;
const QUEUE_BUFFER_CAP = 50;

function shouldMarkScanMiss(): boolean {
  if (!hasSearchApiConfigured()) return true;
  const usage = getSearchApiUsage();
  return usage.used < usage.limit;
}

const IST_OFFSET_MS = 330 * 60 * 1000;

function getIstClock(): { isWeekday: boolean; hour: number; minute: number; startOfDayUtc: Date } {
  const istNow = new Date(Date.now() + IST_OFFSET_MS);
  const day = istNow.getUTCDay(); // 0 = Sun, 6 = Sat
  const hour = istNow.getUTCHours();
  const minute = istNow.getUTCMinutes();
  const istMidnight = new Date(istNow);
  istMidnight.setUTCHours(0, 0, 0, 0);
  return {
    isWeekday: day >= 1 && day <= 5,
    hour,
    minute,
    startOfDayUtc: new Date(istMidnight.getTime() - IST_OFFSET_MS),
  };
}

async function syncGmailBounces(): Promise<{
  handled: number;
  recentSenderBlock: boolean;
  latestSenderBlockAt: string | null;
}> {
  if (!process.env.GMAIL_USER?.trim() || !process.env.GMAIL_APP_PASSWORD?.trim()) {
    return { handled: 0, recentSenderBlock: false, latestSenderBlockAt: null };
  }
  const scriptPath = path.resolve("collector", "sync_bounces.py");
  if (!fs.existsSync(scriptPath)) {
    return { handled: 0, recentSenderBlock: false, latestSenderBlockAt: null };
  }
  const pyExe = resolvePythonExecutable();
  try {
    const raw = execFileSync(pyExe, [scriptPath], {
      encoding: "utf-8",
      timeout: 60_000,
      env: process.env,
    }).trim();
    if (!raw) return { handled: 0, recentSenderBlock: false, latestSenderBlockAt: null };
    const parsed = JSON.parse(raw) as {
      bounced?: string[];
      sender_blocked?: string[];
      recent_sender_block?: boolean;
      latest_sender_block_at?: string | null;
      error?: string;
    };
    if (parsed.error) {
      console.warn(`Bounce sync warning: ${parsed.error}`);
      return { handled: 0, recentSenderBlock: false, latestSenderBlockAt: null };
    }
    const bounced = Array.isArray(parsed.bounced)
      ? parsed.bounced.map((e) => String(e).toLowerCase().trim()).filter(Boolean)
      : [];
    const senderBlocked = Array.isArray(parsed.sender_blocked)
      ? parsed.sender_blocked.map((e) => String(e).toLowerCase().trim()).filter(Boolean)
      : [];

    let handled = 0;
    if (bounced.length > 0) {
      const res = await deprecateBlockedEmails(bounced);
      if (res.deprecated > 0 || res.clearedFollowUps > 0 || res.skippedQueued > 0) {
        console.log(
          `Bounce sync: detected ${bounced.length} bounced address(es) -> deprecated ${res.deprecated}, cleared ${res.clearedFollowUps} follow-up(s), skipped ${res.skippedQueued} queued row(s).`
        );
      }
      handled += res.deprecated + res.clearedFollowUps + res.skippedQueued;
    }

    if (senderBlocked.length > 0) {
      // Clear pending follow-ups without permanently blacklisting valid startup addresses
      const cleared = await prisma.outreachApplication.updateMany({
        where: { targetEmail: { in: senderBlocked }, followUpAt: { not: null } },
        data: { followUpAt: null },
      });
      console.warn(
        `Bounce sync: detected ${senderBlocked.length} sender/relay-blocked address(es) (NOT permanently deprecated); cleared ${cleared.count} pending follow-up(s): ${senderBlocked.join(", ")}`
      );
      handled += cleared.count;
    }

    return {
      handled,
      recentSenderBlock: Boolean(parsed.recent_sender_block),
      latestSenderBlockAt: parsed.latest_sender_block_at ?? null,
    };
  } catch (err) {
    console.warn("Bounce sync skipped:", err instanceof Error ? err.message : err);
    return { handled: 0, recentSenderBlock: false, latestSenderBlockAt: null };
  }
}

async function syncGmailReplies(): Promise<number> {
  if (!process.env.GMAIL_USER?.trim() || !process.env.GMAIL_APP_PASSWORD?.trim()) {
    return 0;
  }
  const scriptPath = path.resolve("collector", "sync_replies.py");
  if (!fs.existsSync(scriptPath)) return 0;
  const pyExe = resolvePythonExecutable();
  try {
    const raw = execFileSync(pyExe, [scriptPath], {
      encoding: "utf-8",
      timeout: 60_000,
      env: process.env,
    }).trim();
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as {
      replies?: Array<{ from?: string; subject?: string; date?: string }>;
      error?: string;
    };
    if (parsed.error) {
      console.warn(`Reply sync warning: ${parsed.error}`);
      return 0;
    }
    const replies = Array.isArray(parsed.replies) ? parsed.replies : [];
    if (replies.length === 0) return 0;

    const sentApps = await prisma.outreachApplication.findMany({
      where: { status: "sent" },
      select: { id: true, companyName: true, targetEmail: true, coverSubject: true, sentAt: true },
    });
    const matchedIds = new Set<string>();

    for (const r of replies) {
      const fromEmail = String(r.from ?? "").trim().toLowerCase();
      const fromDom = fromEmail.split("@", 2)[1] ?? "";
      const subjLow = String(r.subject ?? "").toLowerCase();
      const replyMs = r.date ? Date.parse(r.date) : NaN;
      if (!fromEmail || !fromDom) continue;
      if (/^(?:application\s+(?:sent|received|submitted)|auto(?:matic)?\s*reply|out\s+of\s+office)\b/i.test(subjLow)) {
        continue;
      }

      for (const app of sentApps) {
        if (matchedIds.has(app.id)) continue;
        // Never treat an email received BEFORE our outreach send as a reply
        if (app.sentAt && Number.isFinite(replyMs) && replyMs < app.sentAt.getTime()) {
          continue;
        }
        const targetLow = app.targetEmail.trim().toLowerCase();
        const targetDom = targetLow.split("@", 2)[1] ?? "";
        const normCover = app.coverSubject.replace(/^re:\s*/i, "").trim().toLowerCase();
        const exactMatch = fromEmail === targetLow;
        const domainMatch =
          !GENERIC_MAIL_DOMAINS.has(fromDom) &&
          fromDom === targetDom &&
          ((app.companyName.length >= 4 && subjLow.includes(app.companyName.toLowerCase())) ||
            (normCover.length >= 12 && subjLow.includes(normCover.slice(0, 28))));
        if (exactMatch || domainMatch) {
          matchedIds.add(app.id);
        }
      }
    }

    if (matchedIds.size > 0) {
      await prisma.outreachApplication.updateMany({
        where: { id: { in: [...matchedIds] }, status: "sent" },
        data: { status: "replied", followUpAt: null },
      });
      console.log(`Reply sync: marked ${matchedIds.size} application(s) as replied (cleared pending follow-ups).`);
    }

    const stats = await prisma.outreachApplication.groupBy({
      by: ["emailCategory", "status"],
      where: { status: { in: ["sent", "replied"] } },
      _count: { _all: true },
    });
    const byCat: Record<string, { sent: number; replied: number }> = {};
    for (const row of stats) {
      byCat[row.emailCategory] ??= { sent: 0, replied: 0 };
      if (row.status === "replied") byCat[row.emailCategory].replied += row._count._all;
      byCat[row.emailCategory].sent += row._count._all;
    }
    console.log("Reply rate by emailCategory:", JSON.stringify(byCat));
    return matchedIds.size;
  } catch (err) {
    console.warn("Reply sync skipped:", err instanceof Error ? err.message : err);
    return 0;
  }
}

async function main() {
  const ist = getIstClock();
  const allowWeekends =
    process.env.OUTREACH_ALLOW_WEEKENDS === "true" || process.env.FORCE_WEEKEND === "true";
  if (!ist.isWeekday && !allowWeekends) {
    console.log("Skipping automated outreach on weekend (Mon-Fri IST schedule).");
    return;
  }
  if (
    !isActiveIstOutreachTime(ist.hour, ist.minute) &&
    process.env.FORCE_SEND_NOW !== "true"
  ) {
    console.log(`Outside active IST/global outreach window (current IST ${ist.hour}:${String(ist.minute).padStart(2, "0")}; allowed 07:00-23:29). Skipping.`);
    return;
  }

  const dateIst = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);

  await ensureDbConnected();
  const completedRunsToday = await prisma.scoutRun.findMany({
    where: {
      sources: { has: "outreach_batch" },
      status: "completed",
      startedAt: { gte: ist.startOfDayUtc },
    },
    select: { query: true },
  });
  const completedSlotsToday = completedRunsToday
    .map((r) => r.query)
    .filter((q): q is string => Boolean(q));
  const nextPendingSlot = resolveNextPendingBatchSlot(ist.hour, completedSlotsToday, ist.minute);
  if (!DRY_RUN && process.env.FORCE_SEND_NOW !== "true" && !nextPendingSlot) {
    console.log(
      `All eligible IST batch slots (${completedSlotsToday.join(", ") || "none"}) already completed today for IST hour=${ist.hour}. Skipping duplicate run.`
    );
    return;
  }
  const batchLabel = nextPendingSlot ?? "batch_manual";
  const knownDeprecated = await loadDeprecatedEmails();
  console.log(`Loaded ${knownDeprecated.size} permanently deprecated email(s) into primary blocklist.`);
  const outreachEnabled = isOutreachEnabled();
  if (!outreachEnabled) {
    console.warn(
      "Global email kill switch active (OUTREACH_ENABLED=false). Continuing sync/discovery/queueing, skipping all outbound emails and follow-ups."
    );
  }
  const bounceState = await syncGmailBounces();
  await syncGmailReplies();
  const senderCooldownActive =
    bounceState.recentSenderBlock && process.env.FORCE_IGNORE_BLOCK_COOLDOWN !== "true";
  if (senderCooldownActive) {
    console.warn(
      `Gmail outbound spam/burst block (answer/69585) detected at ${bounceState.latestSenderBlockAt ?? "recently"}. Pausing sends for cooldown (still syncing replies & queueing fresh jobs).`
    );
  }
  if (!DRY_RUN) {
    const swept = await sweepAndDeprecateInvalidQueued();
    if (swept > 0) {
      console.log(`Proactively deprecated/skipped ${swept} invalid queued row(s) before discovery.`);
    }
  } else {
    console.log("[DRY RUN] Skipping destructive queue sweep mutations.");
  }

  const profile = await prisma.masterProfile.findUnique({
    where: { id: "default" },
  });
  if (!profile) {
    console.error("MasterProfile not found. Save your resume profile first.");
    process.exit(1);
  }
  console.log(`Loaded MasterProfile for ${profile.fullName} (${profile.email}). Querying openings...`);

  // 1. Discover & tailor fresh (<= MAX_JOB_AGE_HOURS) first, then backfill from <= BACKFILL_MAX_AGE_DAYS
  const freshnessCutoff = new Date(Date.now() - MAX_JOB_AGE_HOURS * 60 * 60 * 1000);
  const backfillCutoff = new Date(Date.now() - BACKFILL_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
  const openings = await prisma.jobOpening.findMany({
    where: {
      classification: "verified_active",
      roleType: {
        in: [...OUTREACH_ELIGIBLE_ROLE_TYPES],
      },
      OR: [
        { postedDate: { gte: backfillCutoff } },
        { postedDate: null, discoveredAt: { gte: backfillCutoff } },
      ],
      startup: {
        operatingStatus: { notIn: ["closed", "inactive", "defunct"] },
      },
    },
    include: {
      startup: {
        select: {
          id: true,
          name: true,
          location: true,
          website: true,
          careersUrl: true,
          industry: true,
          description: true,
          lastEnrichStatus: true,
          lastEnrichedAt: true,
        },
      },
    },
    orderBy: [{ postedDate: { sort: "desc", nulls: "last" } }, { discoveredAt: "desc" }],
    take: 2500,
  });

  const isFreshOpening = (op: (typeof openings)[number]) =>
    (op.postedDate ?? op.discoveredAt) >= freshnessCutoff;

  const existingApps = await prisma.outreachApplication.findMany({
    select: {
      startupId: true,
      jobOpeningId: true,
      outreachType: true,
      targetEmail: true,
      startup: { select: { domain: true, website: true } },
    },
  });
  const dedupIndex = buildOutreachDedupIndex(
    existingApps.map((a) => ({
      startupId: a.startupId,
      jobOpeningId: a.jobOpeningId,
      outreachType: a.outreachType,
      targetEmail: a.targetEmail,
      companyDomain: a.startup?.domain ?? null,
      companyWebsite: a.startup?.website ?? null,
    }))
  );

  let queuedNow = 0;
  const seenPicked = new Set<string>();
  const isCandidateEligible = (op: (typeof openings)[number]) => {
    if (seenPicked.has(op.startupId)) return false;
    if (isBigMncCompany(op.startup.name)) return false;
    if (isAggregatorCompanyName(op.startup.name)) return false;
    if (
      checkDuplicateOutreach(dedupIndex, {
        startupId: op.startupId,
        jobOpeningId: op.id,
        outreachType: "firm_application",
        companyWebsite: op.startup.website,
      })
    ) {
      return false;
    }
    if (
      isRecentlyScannedWithoutEmail(
        op.startup.lastEnrichStatus,
        op.startup.lastEnrichedAt
      )
    ) {
      return false;
    }
    seenPicked.add(op.startupId);
    return true;
  };

  const isPrimarySource = (op: (typeof openings)[number]) =>
    /linkedin\.com|wellfound\.com/i.test(`${op.sourceUrl ?? ""} ${op.url ?? ""}`);

  const sortPriority = (list: typeof openings) =>
    [...list].sort(
      (a, b) =>
        Number(Boolean(b.startup.website)) - Number(Boolean(a.startup.website)) ||
        Number(isPrimarySource(b)) - Number(isPrimarySource(a))
    );

  const freshStrict = sortPriority(
    openings.filter(
      (op) => isFreshOpening(op) && isStrictSoftwareInternRole(op.title, op.startup.name) && isCandidateEligible(op)
    )
  );
  const freshEntry = sortPriority(
    openings.filter(
      (op) => isFreshOpening(op) && isEntryLevelOrInternSoftwareRole(op.title, op.startup.name) && isCandidateEligible(op)
    )
  );
  const backfillWithSite = sortPriority(
    openings.filter(
      (op) => !isFreshOpening(op) && Boolean(op.startup.website) && isEntryLevelOrInternSoftwareRole(op.title, op.startup.name) && isCandidateEligible(op)
    )
  );
  const backfillOther = sortPriority(
    openings.filter(
      (op) => !isFreshOpening(op) && !op.startup.website && isEntryLevelOrInternSoftwareRole(op.title, op.startup.name) && isCandidateEligible(op)
    )
  );
  const rawCandidates = [...freshStrict, ...freshEntry, ...backfillWithSite, ...backfillOther];

  const manualApplyList: Array<{
    companyName: string;
    roleTitle: string;
    applyUrl: string;
    careersUrl: string;
    reason: string;
  }> = [];

  // Fresh-first ordering: ALWAYS resolve fresh (<=72h) missing-website postings before filling remaining slots with backfill
  const freshWithSite = rawCandidates.filter((op) => isFreshOpening(op) && Boolean(op.startup.website));
  const freshMissingSite = rawCandidates
    .filter((op) => isFreshOpening(op) && !op.startup.website)
    .slice(0, FRESH_MISSING_SITE_CAP);
  const backfillWithSiteList = rawCandidates.filter((op) => !isFreshOpening(op) && Boolean(op.startup.website));
  const backfillMissingSite = rawCandidates.filter((op) => !isFreshOpening(op) && !op.startup.website);

  const toScan: typeof rawCandidates = freshWithSite.slice(0, SCAN_TARGET);
  let resolveAttempts = 0;

  const resolveMissingSiteList = async (list: typeof rawCandidates, attemptBudget: number) => {
    const capped = list.slice(0, Math.max(0, attemptBudget));
    for (let i = 0; i < capped.length && toScan.length < SCAN_TARGET; i += 6) {
      const batch = capped.slice(i, i + 6);
      resolveAttempts += batch.length;
      const resolved = await Promise.all(
        batch.map(async (op) => ({
          op,
          site: await resolveAndSaveStartupWebsite(op.startup.id, op.startup.name, op.startup.location),
        }))
      );
      for (const { op, site } of resolved) {
        if (site) {
          op.startup.website = site;
          if (toScan.length < SCAN_TARGET) toScan.push(op);
        } else {
          if (shouldMarkScanMiss()) {
            await markStartupScanMiss(op.startup.id, "outreach_no_website");
          }
          if (isFreshOpening(op)) {
            manualApplyList.push({
              companyName: op.startup.name,
              roleTitle: op.title,
              applyUrl: op.url ?? op.startup.careersUrl ?? "",
              careersUrl: op.startup.careersUrl ?? "",
              reason: "no_website",
            });
          }
        }
      }
    }
  };

  await resolveMissingSiteList(freshMissingSite, FRESH_MISSING_SITE_CAP);

  for (const op of backfillWithSiteList) {
    if (toScan.length >= SCAN_TARGET) break;
    toScan.push(op);
  }

  if (toScan.length < SCAN_TARGET && resolveAttempts < MISSING_SITE_RESOLVE_CAP) {
    await resolveMissingSiteList(backfillMissingSite, MISSING_SITE_RESOLVE_CAP - resolveAttempts);
  }

  console.log(
    `Deep-scanning ${toScan.length} candidate startups (fresh with site: ${Math.min(freshWithSite.length, SCAN_TARGET)}, missing-website lookups: ${resolveAttempts})...`
  );

  for (let i = 0; i < toScan.length && queuedNow < QUEUE_BUFFER_CAP; i += 4) {
    const batch = toScan.slice(i, i + 4);
    const scannedBatch = await Promise.all(
      batch.map(async (op) => ({
        op,
        targets: await discoverDeepOutreachTargets(
          op.startup.website,
          op.startup.careersUrl,
          op.startup.name
        ),
      }))
    );
    for (const { op, targets } of scannedBatch) {
      if (queuedNow >= QUEUE_BUFFER_CAP) continue;
      const pairList = [
        targets.firmTarget
          ? { type: "firm_application" as const, target: targets.firmTarget }
          : null,
        targets.employeeTarget
          ? { type: "employee_referral" as const, target: targets.employeeTarget }
          : null,
      ].filter(
        (x): x is { type: "firm_application" | "employee_referral"; target: NonNullable<typeof targets.firmTarget> } =>
          Boolean(x)
      );
      if (pairList.length === 0) {
        if (shouldMarkScanMiss()) {
          await markStartupScanMiss(op.startup.id, "outreach_no_email");
        }
        if (isFreshOpening(op)) {
          manualApplyList.push({
            companyName: op.startup.name,
            roleTitle: op.title,
            applyUrl: op.url ?? op.startup.careersUrl ?? op.startup.website ?? "",
            careersUrl: op.startup.careersUrl ?? op.startup.website ?? "",
            reason: "no_public_email",
          });
        }
        continue;
      }

      const tailored = await scoreAndTailorJob(
        profile,
        {
          startupId: op.startup.id,
          companyName: op.startup.name,
          website: op.startup.website,
          industry: op.startup.industry,
          description: op.startup.description,
          jobOpeningId: op.id,
          roleTitle: op.title,
          roleType: op.roleType,
          jobUrl: op.url,
        },
        targets.employeeTarget?.classified.email
      );

      if (tailored.matchScore === null) {
        console.warn(
          `Skipping ${op.startup.name} - ${op.title}: invalid/missing matchScore (requires manual review).`
        );
        continue;
      }

      for (const item of pairList) {
        const verified = classifyViableOutreachEmail(item.target.classified.email);
        if (!verified) continue;
        const gate = await evaluateOutreachCandidate({
          companyName: op.startup.name,
          roleTitle: op.title,
          targetEmail: verified.email,
          matchScore: tailored.matchScore,
          minMatchScore: MIN_MATCH_SCORE,
        });
        if (!gate.ok) {
          console.log(
            `Skipped pre-queue ${verified.email} (${op.startup.name} - ${op.title}): ${gate.reason}`
          );
          continue;
        }
        const dupReason = checkDuplicateOutreach(dedupIndex, {
          startupId: op.startup.id,
          jobOpeningId: op.id,
          outreachType: item.type,
          targetEmail: verified.email,
          companyWebsite: op.startup.website,
        });
        if (dupReason) continue;
        registerOutreachInDedupIndex(dedupIndex, {
          startupId: op.startup.id,
          jobOpeningId: op.id,
          outreachType: item.type,
          targetEmail: verified.email,
          companyWebsite: op.startup.website,
        });

        const isReferral = item.type === "employee_referral";
        await prisma.outreachApplication.upsert({
          where: {
            startupId_roleTitle_outreachType: {
              startupId: op.startup.id,
              roleTitle: op.title,
              outreachType: item.type,
            },
          },
          create: {
            startupId: op.startup.id,
            jobOpeningId: op.id,
            companyName: op.startup.name,
            roleTitle: op.title,
            jobUrl: op.url,
            targetEmail: verified.email,
            outreachType: item.type,
            emailCategory: verified.category,
            emailSourceUrl: item.target.sourceUrl,
            matchScore: tailored.matchScore,
            matchReasons: tailored.matchReasons,
            tailoredResumeJson: tailored.tailoredResume as unknown as Prisma.InputJsonValue,
            coverSubject: isReferral ? tailored.referralSubject : tailored.coverSubject,
            coverBody: isReferral ? tailored.referralBody : tailored.coverBody,
            status: tailored.matchScore >= MIN_MATCH_SCORE ? "queued" : "skipped",
          },
          update: {},
        });
        if (tailored.matchScore >= MIN_MATCH_SCORE) {
          queuedNow += 1;
        }
      }
    }
  }
  console.log(`Discovered & queued ${queuedNow} new viable matches.`);

  // Tier 5: Freshly funded 2026 Seed-Series A cold-outreach buffer (fast January hiring)
  const queuedFundedCount = await prisma.outreachApplication.count({
    where: { status: "queued", matchReasons: { has: FUNDED_COLD_TAG } },
  });
  if (FUNDED_COLD_RESERVE > 0 && queuedFundedCount < FUNDED_COLD_RESERVE * 2) {
    const fundedStartups = await prisma.startup.findMany({
      where: {
        website: { not: null },
        fundingDate: { gte: new Date("2026-01-01") },
        fundingStage: { in: EARLY_FUNDED_STAGES },
        operatingStatus: { notIn: ["closed", "inactive", "defunct"] },
        outreachApps: { none: {} },
      },
      orderBy: { fundingDate: "desc" },
      take: 30,
      select: {
        id: true,
        name: true,
        website: true,
        careersUrl: true,
        industry: true,
        description: true,
        fundingStage: true,
        fundingAmount: true,
        fundingDate: true,
        lastEnrichStatus: true,
        lastEnrichedAt: true,
      },
    });
    const fundedCandidates = fundedStartups.filter(
      (s) =>
        !isBigMncCompany(s.name) &&
        !isAggregatorCompanyName(s.name) &&
        !checkDuplicateOutreach(dedupIndex, {
          startupId: s.id,
          outreachType: "firm_application",
          companyWebsite: s.website,
        }) &&
        !isRecentlyScannedWithoutEmail(s.lastEnrichStatus, s.lastEnrichedAt)
    );
    let fundedQueued = 0;
    const fundedGoal = FUNDED_COLD_RESERVE * 2 - queuedFundedCount;
    for (let i = 0; i < fundedCandidates.length && fundedQueued < fundedGoal; i += 4) {
      const batch = fundedCandidates.slice(i, i + 4);
      const scanned = await Promise.all(
        batch.map(async (s) => ({
          s,
          targets: await discoverDeepOutreachTargets(s.website, s.careersUrl, s.name),
        }))
      );
      for (const { s, targets } of scanned) {
        if (fundedQueued >= fundedGoal) break;
        const pickedTarget = targets.firmTarget;
        if (!pickedTarget) {
          if (shouldMarkScanMiss()) {
            await markStartupScanMiss(s.id, "outreach_no_email");
          }
          continue;
        }
        const verified = classifyViableOutreachEmail(pickedTarget.classified.email);
        if (!verified) continue;
        const gate = await evaluateOutreachCandidate({
          companyName: s.name,
          roleTitle: "Software / AI Engineering Intern (Cold Outreach)",
          targetEmail: verified.email,
          matchReasons: [FUNDED_COLD_TAG],
        });
        if (!gate.ok) {
          console.log(`Skipped pre-queue funded ${verified.email} (${s.name}): ${gate.reason}`);
          continue;
        }
        if (
          checkDuplicateOutreach(dedupIndex, {
            startupId: s.id,
            outreachType: "firm_application",
            targetEmail: verified.email,
            companyWebsite: s.website,
          })
        ) {
          continue;
        }

        const tailored = await scoreAndTailorJob(
          profile,
          {
            startupId: s.id,
            companyName: s.name,
            website: s.website,
            industry: s.industry,
            description: s.description,
            jobOpeningId: null,
            roleTitle: "Software / AI Engineering Intern (Cold Outreach)",
            roleType: "internship",
            jobUrl: s.careersUrl ?? s.website,
            fundedColdOutreach: {
              fundingStage: s.fundingStage,
              fundingAmount: s.fundingAmount,
              fundingDate: s.fundingDate?.toISOString().slice(0, 10) ?? null,
            },
          },
          null
        );
        if (tailored.matchScore === null) {
          console.warn(
            `Skipping funded cold outreach ${s.name}: invalid/missing matchScore (requires manual review).`
          );
          continue;
        }
        const reasons = tailored.matchReasons.includes(FUNDED_COLD_TAG)
          ? tailored.matchReasons
          : [...tailored.matchReasons, FUNDED_COLD_TAG];
        registerOutreachInDedupIndex(dedupIndex, {
          startupId: s.id,
          outreachType: "firm_application",
          targetEmail: verified.email,
          companyWebsite: s.website,
        });
        await prisma.outreachApplication.upsert({
          where: {
            startupId_roleTitle_outreachType: {
              startupId: s.id,
              roleTitle: "Software / AI Engineering Intern (Cold Outreach)",
              outreachType: "firm_application",
            },
          },
          create: {
            startupId: s.id,
            jobOpeningId: null,
            companyName: s.name,
            roleTitle: "Software / AI Engineering Intern (Cold Outreach)",
            jobUrl: s.careersUrl ?? s.website,
            targetEmail: verified.email,
            outreachType: "firm_application",
            emailCategory: verified.category,
            emailSourceUrl: pickedTarget.sourceUrl,
            matchScore: Math.max(tailored.matchScore, MIN_MATCH_SCORE),
            matchReasons: reasons,
            tailoredResumeJson: tailored.tailoredResume as unknown as Prisma.InputJsonValue,
            coverSubject: tailored.coverSubject,
            coverBody: tailored.coverBody,
            status: "queued",
          },
          update: {},
        });
        fundedQueued += 1;
      }
    }
    if (fundedQueued > 0) {
      console.log(`Seed-Series A cold-outreach tier queued ${fundedQueued} funded startup(s).`);
    }
  }

  if (hasSearchApiConfigured()) {
    const usage = getSearchApiUsage();
    console.log(`Search API queries used this run: ${usage.used}/${usage.limit}`);
  }

  if (manualApplyList.length > 0) {
    const prioritizedManual = [...manualApplyList]
      .filter((m, idx, arr) => arr.findIndex((x) => x.companyName === m.companyName && x.roleTitle === m.roleTitle) === idx)
      .sort(
        (a, b) =>
          Number(isStrictSoftwareInternRole(b.roleTitle, b.companyName)) -
            Number(isStrictSoftwareInternRole(a.roleTitle, a.companyName)) ||
          Number(/linkedin\.com|wellfound\.com/i.test(b.applyUrl)) -
            Number(/linkedin\.com|wellfound\.com/i.test(a.applyUrl))
      )
      .slice(0, 15);
    console.log(`--- Manual Careers-Page Apply List (top ${prioritizedManual.length} of ${manualApplyList.length}) ---`);
    const lines = prioritizedManual.map(
      (m, idx) =>
        `${idx + 1}. ${m.companyName} — ${m.roleTitle} (${m.reason})\n   Apply: ${m.applyUrl || "N/A"}${m.careersUrl && m.careersUrl !== m.applyUrl ? `\n   Careers/Site: ${m.careersUrl}` : ""}`
    );
    console.log(lines.join("\n"));
    // Disabled by default because sending 15-30 external job links via Gmail SMTP
    // trips/extends Google's outbound spam filter (69585). The list is already in stdout logs.
    if (
      process.env.OUTREACH_SEND_SELF_DIGEST === "true" &&
      outreachEnabled &&
      !DRY_RUN &&
      !senderCooldownActive
    ) {
      try {
        await sendSelfDigestEmail({
          subject: `[NCR Scout] Top ${prioritizedManual.length} Portal/Careers-Page Jobs to Apply Manually`,
          text: [
            `Hi ${profile.fullName},`,
            ``,
            `Showing top ${prioritizedManual.length} of ${manualApplyList.length} fresh jobs without public HR emails — apply directly via their links:`,
            ``,
            ...lines,
          ].join("\n"),
        });
        console.log(`Sent manual-apply digest (${prioritizedManual.length} jobs) to ${profile.email}.`);
      } catch (err) {
        console.error("Failed sending manual-apply digest:", err);
      }
    }
  }

  // 2. Check remaining daily quotas (anchored to IST midnight; follow-ups have their own cap)
  const sentToday = await prisma.outreachApplication.count({
    where: { status: { in: ["sent", "replied"] }, sentAt: { gte: ist.startOfDayUtc } },
  });
  let remaining = Math.max(0, DAILY_CAP - sentToday);
  const followUpsSentToday = await prisma.outreachApplication.count({
    where: {
      status: "sent",
      sentAt: { lt: ist.startOfDayUtc },
      followUpAt: null,
      updatedAt: { gte: ist.startOfDayUtc },
      NOT: { matchReasons: { has: DEPRECATED_EMAIL_TAG } },
    },
  });
  let followUpRemaining = Math.max(0, FOLLOWUP_DAILY_CAP - followUpsSentToday);
  let runRemaining = Math.min(remaining, PER_RUN_CAP);
  let followUpRunRemaining = Math.min(followUpRemaining, FOLLOWUP_PER_RUN_CAP);
  console.log(
    `Sent today: ${sentToday}/${DAILY_CAP} new (daily left: ${remaining}, this-run cap: ${runRemaining}) | ${followUpsSentToday}/${FOLLOWUP_DAILY_CAP} follow-ups (daily left: ${followUpRemaining}, this-run cap: ${followUpRunRemaining})`
  );

  // 3. Clean up any queued rows below MIN_MATCH_SCORE, then send top queued matches
  if (!DRY_RUN) {
    const lowScoreSkipped = await prisma.outreachApplication.updateMany({
      where: {
        status: "queued",
        matchScore: { lt: MIN_MATCH_SCORE },
      },
      data: { status: "skipped" },
    });
    if (lowScoreSkipped.count > 0) {
      console.log(`Marked ${lowScoreSkipped.count} low-score (<${MIN_MATCH_SCORE}) queued row(s) as skipped.`);
    }
  }

  let sentCount = 0;
  let followUpsSent = 0;
  const sentRecipients: Array<{
    companyName: string;
    roleTitle: string;
    targetEmail: string;
    emailCategory: string;
    matchScore: number;
    pdfAttached: boolean;
  }> = [];
  const failedRecipients: Array<{ companyName: string; targetEmail: string; error: string }> = [];
  const batchRunStartedAt = new Date();
  if (!outreachEnabled) {
    console.log("Skipping new sends due to global kill switch (OUTREACH_ENABLED=false).");
  } else if (senderCooldownActive) {
    console.log("Skipping new sends due to active Gmail 69585 cooldown.");
  } else if (runRemaining > 0) {
    const rawReady = await prisma.outreachApplication.findMany({
      where: {
        status: "queued",
        matchScore: { gte: MIN_MATCH_SCORE },
      },
      include: {
        startup: { select: { location: true } },
      },
      orderBy: [{ matchScore: "desc" }, { createdAt: "asc" }],
      take: Math.max(runRemaining * 10, 200),
    });

    const ignoreTzWindow = process.env.IGNORE_TIMEZONE_WINDOW === "true";
    const nowForTz = new Date();
    const tzEligible = ignoreTzWindow
      ? rawReady
      : rawReady.filter((app) => isWithinRegionOfficeHours(app.startup?.location, nowForTz));
    const heldForTimezone = rawReady.length - tzEligible.length;
    if (heldForTimezone > 0) {
      console.log(
        `Timezone gate: ${tzEligible.length} queued app(s) are in local morning office hours right now (${heldForTimezone} held for their continent's morning).`
      );
    }

    // Prioritize founders/cto/ceo -> hiring_hr -> team/hello -> generic contact, then matchScore DESC
    const rankCompare = (a: (typeof rawReady)[number], b: (typeof rawReady)[number]) =>
      getEmailPriorityRank(a.emailCategory, a.targetEmail) -
        getEmailPriorityRank(b.emailCategory, b.targetEmail) ||
      b.matchScore - a.matchScore ||
      a.createdAt.getTime() - b.createdAt.getTime();

    const fundedSentToday = await prisma.outreachApplication.count({
      where: {
        status: { in: ["sent", "replied"] },
        sentAt: { gte: ist.startOfDayUtc },
        matchReasons: { has: FUNDED_COLD_TAG },
      },
    });
    const fundedReserveLeft = Math.max(0, Math.min(FUNDED_COLD_RESERVE - fundedSentToday, runRemaining));
    const fundedPool = tzEligible
      .filter((a) => a.matchReasons.includes(FUNDED_COLD_TAG))
      .sort(rankCompare);
    const activePool = tzEligible
      .filter((a) => !a.matchReasons.includes(FUNDED_COLD_TAG))
      .sort(rankCompare);
    const reservedFunded = fundedPool.slice(0, fundedReserveLeft);
    const overflowFunded = fundedPool.slice(fundedReserveLeft);
    const readyToSend = [...reservedFunded, ...activePool, ...overflowFunded];

    for (const app of readyToSend) {
      if (runRemaining <= 0) break;
      const isFundedCold = app.matchReasons.includes(FUNDED_COLD_TAG);
      const sendGate = await evaluateOutreachCandidate({
        companyName: app.companyName,
        roleTitle: app.roleTitle,
        targetEmail: app.targetEmail,
        matchReasons: app.matchReasons,
        matchScore: app.matchScore,
        minMatchScore: MIN_MATCH_SCORE,
      });
      if (!sendGate.ok) {
        if (DRY_RUN) {
          console.log(
            `[DRY RUN] Would skip invalid row (${sendGate.reason}): ${app.targetEmail} | ${app.companyName} - ${app.roleTitle}`
          );
        } else {
          const nextReasons =
            sendGate.emailInvalid && !app.matchReasons.includes(DEPRECATED_EMAIL_TAG)
              ? [...app.matchReasons, DEPRECATED_EMAIL_TAG]
              : app.matchReasons;
          await prisma.outreachApplication.update({
            where: { id: app.id },
            data: { status: "skipped", followUpAt: null, matchReasons: nextReasons },
          });
          console.log(`Skipped at send time (${sendGate.reason}): ${app.targetEmail} | ${app.companyName}`);
        }
        continue;
      }

      const rawTailored = app.tailoredResumeJson as unknown as TailoredResumeData;
      const resumeCheck = validateTailoredResume(profile, rawTailored);
      if (!resumeCheck.valid) {
        console.warn(
          `[RESUME CHECK] Flagged & reverted claim(s) for ${app.companyName} (${app.targetEmail}): ${resumeCheck.issues.join(" | ")}`
        );
      }
      const { pdfBuffer } = await renderTailoredResumePdf(profile, resumeCheck.sanitized);
      const safeStem = `${profile.fullName}_${app.companyName}_Resume`.replace(
        /[^a-zA-Z0-9._-]+/g,
        "_"
      );
      const safeFile = `${safeStem}.pdf`;
      if (SAVE_TEX) {
        try {
          const outDir = path.resolve("generated_resumes");
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(
            path.join(outDir, `${safeStem}.tex`),
            buildResumeTex(profile, resumeCheck.sanitized),
            "utf-8"
          );
        } catch (texErr) {
          console.warn("Could not save .tex copy:", texErr instanceof Error ? texErr.message : texErr);
        }
      }

      if (DRY_RUN) {
        const bodyPreview = app.coverBody.replace(/\s+/g, " ").trim().slice(0, 180);
        console.log(
          [
            `[DRY RUN] Would send [p${getEmailPriorityRank(app.emailCategory, app.targetEmail)}${isFundedCold ? ",funded" : ""}] to ${app.targetEmail} (${app.emailCategory}) | ${app.companyName} - ${app.roleTitle} (${app.matchScore}%)`,
            `  Subject: ${app.coverSubject}`,
            `  Resume PDF: ${safeFile} (${pdfBuffer?.length ?? 0} bytes)`,
            `  Body preview: ${bodyPreview}${app.coverBody.length > 180 ? "..." : ""}`,
          ].join("\n")
        );
        runRemaining -= 1;
        remaining -= 1;
        continue;
      }

      try {
        await sendOutreachEmail({
          fromName: profile.fullName,
          to: app.targetEmail,
          subject: app.coverSubject,
          text: app.coverBody,
          pdfFilename: safeFile,
          pdfBuffer,
        });
        const now = new Date();
        await prisma.outreachApplication.update({
          where: { id: app.id },
          data: {
            status: "sent",
            sentAt: now,
            followUpAt: new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000),
          },
        });
        sentCount += 1;
        remaining -= 1;
        runRemaining -= 1;
        sentRecipients.push({
          companyName: app.companyName,
          roleTitle: app.roleTitle,
          targetEmail: app.targetEmail,
          emailCategory: app.emailCategory,
          matchScore: app.matchScore,
          pdfAttached: Boolean(pdfBuffer),
        });
        console.log(`Sent [${sentCount}] (${batchLabel}) -> ${app.targetEmail} (${app.companyName})`);
        if (runRemaining > 0) {
          const delayMs = nextSendDelayMs();
          console.log(`Waiting ${Math.round(delayMs / 1000)}s before next send...`);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      } catch (err) {
        failedRecipients.push({
          companyName: app.companyName,
          targetEmail: app.targetEmail,
          error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
        });
        console.error(`Failed sending to ${app.targetEmail}:`, err);
      }
    }
  } else {
    console.log(remaining <= 0 ? "Daily new-application cap reached." : "Per-run new-application cap reached.");
  }

  console.log(`Batch ${batchLabel} completed. Sent ${sentCount} new applications.`);

  // 4. Send polite 4-day follow-ups using separate FOLLOWUP_DAILY_CAP / FOLLOWUP_PER_RUN_CAP
  if (!outreachEnabled) {
    console.log("Skipping follow-ups due to global kill switch (OUTREACH_ENABLED=false).");
  } else if (senderCooldownActive) {
    console.log("Skipping follow-ups due to active Gmail 69585 cooldown.");
  } else if (followUpRunRemaining > 0) {
    const dueFollowUps = await prisma.outreachApplication.findMany({
      where: {
        status: "sent",
        followUpAt: { lte: new Date() },
      },
      orderBy: { followUpAt: "asc" },
      take: Math.max(followUpRunRemaining * 4, 32),
    });

    let dryRunFollowUps = 0;
    for (const app of dueFollowUps) {
      if (followUpRunRemaining <= 0 || dryRunFollowUps >= followUpRunRemaining) break;
      const followGate = await evaluateOutreachCandidate({
        companyName: app.companyName,
        roleTitle: app.roleTitle,
        targetEmail: app.targetEmail,
        matchReasons: app.matchReasons,
      });
      if (!followGate.ok) continue;
      const followSubject = `Re: ${app.coverSubject}`;
      const followBody = [
        `Hi ${app.companyName} team,`,
        ``,
        `Just checking back on my note about the ${app.roleTitle} role. Still interested if you're interviewing, happy to share more work or do a short task.`,
        ``,
        `Best,`,
        `${profile.fullName.trim().split(/\s+/)[0] || profile.fullName}`,
        profile.phone ? `${profile.email} | ${profile.phone}` : profile.email,
      ].join("\n");

      if (DRY_RUN) {
        const preview = followBody.replace(/\s+/g, " ").trim().slice(0, 140);
        console.log(
          `[DRY RUN] Would follow up -> ${app.targetEmail} (${app.companyName}) | Subject: ${followSubject} | Body: ${preview}...`
        );
        dryRunFollowUps += 1;
        continue;
      }

      try {
        await sendOutreachEmail({
          fromName: profile.fullName,
          to: app.targetEmail,
          subject: followSubject,
          text: followBody,
        });
        await prisma.outreachApplication.update({
          where: { id: app.id },
          data: { followUpAt: null },
        });
        followUpsSent += 1;
        followUpRemaining -= 1;
        followUpRunRemaining -= 1;
        console.log(`Follow-up [${followUpsSent}] -> ${app.targetEmail} (${app.companyName})`);
        if (followUpRunRemaining > 0) {
          const delayMs = nextSendDelayMs();
          console.log(`Waiting ${Math.round(delayMs / 1000)}s before next follow-up...`);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      } catch (err) {
        console.error(`Follow-up failed for ${app.targetEmail}:`, err);
      }
    }
    console.log(`Sent ${followUpsSent} follow-ups.`);
  } else {
    console.log(followUpRemaining <= 0 ? "Daily follow-up cap reached." : "Per-run follow-up cap reached.");
  }

  // 5. Record every live batch in ScoutRun (zero schema migration) and email zero-URL confirmation receipt
  if (!DRY_RUN) {
    const [totalSent, totalQueued, totalReplied] = await Promise.all([
      prisma.outreachApplication.count({ where: { status: { in: ["sent", "replied"] } } }),
      prisma.outreachApplication.count({ where: { status: "queued" } }),
      prisma.outreachApplication.count({ where: { status: "replied" } }),
    ]);

    if (outreachEnabled && !senderCooldownActive && (sentCount > 0 || followUpsSent > 0)) {
      await prisma.scoutRun.create({
        data: {
          sources: ["outreach_batch"],
          cities: [],
          query: batchLabel,
          status: "completed",
          itemsDiscovered: sentCount + followUpsSent,
          itemsUpserted: sentCount,
          metrics: {
            batchLabel,
            dateIst,
            sentRecipients,
            failedRecipients,
            followUpsSent,
            founderTargets: sentRecipients.filter((r) => getEmailPriorityRank(r.emailCategory, r.targetEmail) === 1).length,
            hiringTargets: sentRecipients.filter((r) => r.emailCategory === "hiring_hr").length,
            totals: { sent: totalSent, queued: totalQueued, replied: totalReplied },
          } as Prisma.InputJsonValue,
          startedAt: batchRunStartedAt,
          finishedAt: new Date(),
        },
      });
      console.log(`Recorded batch ${batchLabel} in ScoutRun (${sentCount} sent, ${followUpsSent} follow-ups).`);
    }

    if (SEND_CONFIRMATION && outreachEnabled && !senderCooldownActive && sentCount > 0) {
      const receipt = buildBatchConfirmationEmail({
        batchLabel,
        dateIst,
        sentItems: sentRecipients,
        followUpsSent,
        failedCount: failedRecipients.length,
        totals: { sent: totalSent, queued: totalQueued, replied: totalReplied },
      });
      try {
        await sendSelfDigestEmail(receipt);
        console.log(`Sent plain-text batch confirmation to ${profile.email}.`);
      } catch (err) {
        console.warn("Batch confirmation email failed:", err instanceof Error ? err.message : err);
      }
    }
  }
}

main()
  .catch((err) => {
    console.error("Weekday outreach failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
