import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBatchConfirmationEmail,
  getEmailPriorityRank,
  resolveBatchSlotForIstHour,
  resolveNextPendingBatchSlot,
} from "../src/lib/outreach-batches";

describe("outreach-batches", () => {
  it("maps IST hours into 8 AM, 10 AM, and 12 PM batch slots", () => {
    assert.equal(resolveBatchSlotForIstHour(6), null);
    assert.equal(resolveBatchSlotForIstHour(7), "batch_08_ist");
    assert.equal(resolveBatchSlotForIstHour(8), "batch_08_ist");
    assert.equal(resolveBatchSlotForIstHour(10), "batch_10_ist");
    assert.equal(resolveBatchSlotForIstHour(11), "batch_10_ist");
    assert.equal(resolveBatchSlotForIstHour(12), "batch_12_ist");
    assert.equal(resolveBatchSlotForIstHour(18), "batch_12_ist");
    assert.equal(resolveBatchSlotForIstHour(21), null);
  });

  it("picks the next uncompleted batch slot when delayed crons arrive in the afternoon", () => {
    assert.equal(resolveNextPendingBatchSlot(6, []), null);
    assert.equal(resolveNextPendingBatchSlot(8, []), "batch_08_ist");
    assert.equal(resolveNextPendingBatchSlot(8, ["batch_08_ist"]), null);
    assert.equal(resolveNextPendingBatchSlot(15, []), "batch_08_ist");
    assert.equal(resolveNextPendingBatchSlot(15, ["batch_08_ist"]), "batch_10_ist");
    assert.equal(
      resolveNextPendingBatchSlot(15, ["batch_08_ist", "batch_10_ist"]),
      "batch_12_ist"
    );
    assert.equal(
      resolveNextPendingBatchSlot(18, ["batch_08_ist", "batch_10_ist", "batch_12_ist"]),
      null
    );
  });

  it("prioritizes direct founders ahead of HR, team, and generic addresses", () => {
    assert.equal(getEmailPriorityRank("founder_named", "alex@startup.ai"), 1);
    assert.equal(getEmailPriorityRank("general_startup", "founders@startup.ai"), 1);
    assert.equal(getEmailPriorityRank("general_startup", "cto@startup.ai"), 1);
    assert.equal(getEmailPriorityRank("hiring_hr", "hr@startup.ai"), 2);
    assert.equal(getEmailPriorityRank("general_startup", "hello@startup.ai"), 3);
    assert.equal(getEmailPriorityRank("general_startup", "contact@startup.ai"), 4);
  });

  it("builds a zero-URL plain-text confirmation receipt", () => {
    const email = buildBatchConfirmationEmail({
      batchLabel: "batch_08_ist",
      dateIst: "2027-01-01",
      sentItems: [
        {
          companyName: "Acme AI",
          roleTitle: "AI Intern",
          targetEmail: "founders@acme.ai",
          emailCategory: "founder_named",
          matchScore: 91,
          pdfAttached: true,
        },
      ],
      followUpsSent: 1,
      failedCount: 0,
      totals: { sent: 30, queued: 40, replied: 2 },
    });
    assert.ok(email.subject.includes("1 sent"));
    assert.ok(email.subject.includes("batch_08_ist"));
    assert.ok(email.text.includes("founders@acme.ai"));
    assert.ok(!/https?:\/\//i.test(email.text), "confirmation email must contain zero URLs");
  });
});
