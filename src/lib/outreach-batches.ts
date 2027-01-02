const FOUNDER_LOCALS = new Set([
  "founders",
  "founder",
  "cofounder",
  "cto",
  "ceo",
  "coo",
]);
const TEAM_LOCALS = new Set(["team", "hey", "hi", "hello"]);

export type OutreachBatchSlot =
  | "batch_08_ist"
  | "batch_10_ist"
  | "batch_12_ist"
  | "batch_eu_uk_morning"
  | "batch_us_morning";

export const OUTREACH_BATCH_SLOTS: ReadonlyArray<{
  id: OutreachBatchSlot;
  minHour: number;
}> = [
  { id: "batch_08_ist", minHour: 7 },
  { id: "batch_10_ist", minHour: 10 },
  { id: "batch_12_ist", minHour: 12 },
  { id: "batch_eu_uk_morning", minHour: 14 },
  { id: "batch_us_morning", minHour: 20 },
];

export function isActiveIstOutreachTime(hour: number, minute = 0): boolean {
  if (hour < 7) return false;
  if (hour > 23) return false;
  if (hour === 23 && minute >= 30) return false;
  return true;
}

/**
 * Resolves which of the 3 core IST send windows (8 AM, 10 AM, 12 PM IST) owns the given hour.
 * Returns null outside the 07:00-20:59 IST daytime window.
 */
export function resolveBatchSlotForIstHour(hour: number): OutreachBatchSlot | null {
  if (hour < 7 || hour >= 21) return null;
  if (hour < 10) return "batch_08_ist";
  if (hour < 12) return "batch_10_ist";
  return "batch_12_ist";
}

/**
 * Picks the next uncompleted batch slot whose scheduled IST window has arrived.
 * Prevents delayed GitHub Actions crons from colliding on a single slot while
 * also supporting dedicated Europe/UK and US morning office-hour windows.
 */
export function resolveNextPendingBatchSlot(
  hour: number,
  completedSlotsToday: Iterable<string>,
  minute = 0
): OutreachBatchSlot | null {
  if (!isActiveIstOutreachTime(hour, minute)) return null;
  const completed = new Set(completedSlotsToday);
  for (const slot of OUTREACH_BATCH_SLOTS) {
    if (hour >= slot.minHour && !completed.has(slot.id)) {
      return slot.id;
    }
  }
  return null;
}

export function getRegionTimeZone(location?: string | null): string {
  const loc = (location ?? "").trim().toLowerCase();
  if (loc === "united states" || loc === "usa" || loc === "us") {
    return "America/New_York";
  }
  if (loc === "united kingdom" || loc === "uk") {
    return "Europe/London";
  }
  if (loc === "europe" || loc === "eu") {
    return "Europe/Berlin";
  }
  return "Asia/Kolkata";
}

export function getLocalHourInTimeZone(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hour12: false,
  }).formatToParts(now);
  const hourStr = parts.find((p) => p.type === "hour")?.value ?? "0";
  const parsed = Number(hourStr);
  return parsed === 24 ? 0 : parsed;
}

/**
 * Checks whether the current time falls within ideal morning office hours
 * for the startup's continent/region (not too early, not too late):
 * - United States: 10:00-12:59 ET (7:00-9:59 PT)
 * - United Kingdom: 09:00-12:59 London time
 * - Europe: 09:00-12:59 CET/CEST
 * - India / NCR (default): 08:00-18:59 IST
 */
export function isWithinRegionOfficeHours(
  location?: string | null,
  now: Date = new Date()
): boolean {
  const tz = getRegionTimeZone(location);
  const localHour = getLocalHourInTimeZone(now, tz);
  if (tz === "America/New_York") {
    return localHour >= 10 && localHour < 13;
  }
  if (tz === "Europe/London" || tz === "Europe/Berlin") {
    return localHour >= 9 && localHour < 13;
  }
  return localHour >= 8 && localHour < 19;
}

/**
 * Prioritizes direct founders/CTOs/CEOs first (p1), then hiring/HR (p2),
 * then team/hello inboxes (p3), then generic addresses (p4).
 */
export function getEmailPriorityRank(emailCategory: string, email: string): number {
  const local = (email.split("@", 1)[0] ?? "").trim().toLowerCase();
  if (emailCategory === "founder_named" || FOUNDER_LOCALS.has(local)) return 1;
  if (emailCategory === "hiring_hr") return 2;
  if (TEAM_LOCALS.has(local)) return 3;
  return 4;
}

/**
 * Builds a plain-text, zero-URL confirmation receipt for the sender's own Gmail inbox.
 * Avoiding external links keeps Google's outbound spam filter (69585) from rejecting it.
 */
export function buildBatchConfirmationEmail(params: {
  batchLabel: string;
  dateIst: string;
  sentItems: Array<{
    companyName: string;
    roleTitle: string;
    targetEmail: string;
    emailCategory: string;
    matchScore: number;
    pdfAttached: boolean;
  }>;
  followUpsSent: number;
  failedCount: number;
  totals: { sent: number; queued: number; replied: number };
}): { subject: string; text: string } {
  const lines = params.sentItems.map(
    (item, idx) =>
      `${idx + 1}. ${item.companyName} - ${item.roleTitle}\n   To: ${item.targetEmail} (${item.emailCategory}, match ${item.matchScore}%, resume PDF: ${item.pdfAttached ? "yes" : "no"})`
  );
  const subject = `Outreach batch confirmed: ${params.sentItems.length} sent (${params.batchLabel}, ${params.dateIst})`;
  const text = [
    `Batch: ${params.batchLabel} (${params.dateIst})`,
    `Sent this batch: ${params.sentItems.length} | Follow-ups: ${params.followUpsSent} | Failed: ${params.failedCount}`,
    ``,
    ...lines,
    ``,
    `Totals so far -> Sent: ${params.totals.sent} | Queued: ${params.totals.queued} | Replied: ${params.totals.replied}`,
  ].join("\n");
  return { subject, text };
}
