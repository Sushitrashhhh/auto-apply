const FOUNDER_LOCALS = new Set([
  "founders",
  "founder",
  "cofounder",
  "cto",
  "ceo",
  "coo",
]);
const TEAM_LOCALS = new Set(["team", "hey", "hi", "hello"]);

export type OutreachBatchSlot = "batch_08_ist" | "batch_10_ist" | "batch_12_ist";

export const OUTREACH_BATCH_SLOTS: ReadonlyArray<{
  id: OutreachBatchSlot;
  minHour: number;
}> = [
  { id: "batch_08_ist", minHour: 7 },
  { id: "batch_10_ist", minHour: 10 },
  { id: "batch_12_ist", minHour: 12 },
];

/**
 * Resolves which of the 3 daily IST send windows (8 AM, 10 AM, 12 PM IST) owns the given hour.
 * Returns null outside the 07:00-20:59 IST daytime window.
 */
export function resolveBatchSlotForIstHour(hour: number): OutreachBatchSlot | null {
  if (hour < 7 || hour >= 21) return null;
  if (hour < 10) return "batch_08_ist";
  if (hour < 12) return "batch_10_ist";
  return "batch_12_ist";
}

/**
 * Picks the next uncompleted IST batch slot whose scheduled window has arrived.
 * Prevents delayed GitHub Actions crons in the afternoon from all collapsing onto
 * `batch_12_ist` and skipping `batch_08_ist` / `batch_10_ist`.
 */
export function resolveNextPendingBatchSlot(
  hour: number,
  completedSlotsToday: Iterable<string>
): OutreachBatchSlot | null {
  if (hour < 7 || hour >= 21) return null;
  const completed = new Set(completedSlotsToday);
  for (const slot of OUTREACH_BATCH_SLOTS) {
    if (hour >= slot.minHour && !completed.has(slot.id)) {
      return slot.id;
    }
  }
  return null;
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
