import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBatchConfirmationEmail,
  getEmailPriorityRank,
  isWithinRegionOfficeHours,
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
      resolveNextPendingBatchSlot(15, ["batch_08_ist", "batch_10_ist", "batch_12_ist"]),
      "batch_eu_uk_morning"
    );
    assert.equal(
      resolveNextPendingBatchSlot(21, ["batch_08_ist", "batch_10_ist", "batch_12_ist", "batch_eu_uk_morning"]),
      "batch_us_morning"
    );
    assert.equal(
      resolveNextPendingBatchSlot(23, ["batch_08_ist", "batch_10_ist", "batch_12_ist", "batch_eu_uk_morning", "batch_us_morning"], 35),
      null
    );
  });

  it("gates sends to morning office hours per continent", () => {
    // 10:00 UTC = 15:30 IST, 10:00 GMT (UK), 11:00 CET (Europe), 05:00 EST (US)
    const euUkMorning = new Date("2027-01-04T10:00:00Z");
    assert.equal(isWithinRegionOfficeHours("United Kingdom", euUkMorning), true);
    assert.equal(isWithinRegionOfficeHours("Europe", euUkMorning), true);
    assert.equal(isWithinRegionOfficeHours("Delhi", euUkMorning), true);
    assert.equal(isWithinRegionOfficeHours("United States", euUkMorning), false);

    // 15:30 UTC = 21:00 IST, 15:30 GMT (UK), 16:30 CET (Europe), 10:30 EST (US)
    const usMorning = new Date("2027-01-04T15:30:00Z");
    assert.equal(isWithinRegionOfficeHours("United States", usMorning), true);
    assert.equal(isWithinRegionOfficeHours("United Kingdom", usMorning), false);
    assert.equal(isWithinRegionOfficeHours("Europe", usMorning), false);
    assert.equal(isWithinRegionOfficeHours("Delhi", usMorning), false);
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
