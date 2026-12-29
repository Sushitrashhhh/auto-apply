import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  assertOutboundEmailAllowed,
  isOutreachDryRun,
  isOutreachEnabled,
  OutreachBlockedError,
} from "../src/lib/outreach-guard";
import { sendOutreachEmail, sendSelfDigestEmail } from "../src/lib/gmail-sender";

const origEnabled = process.env.OUTREACH_ENABLED;
const origDryRun = process.env.OUTREACH_DRY_RUN;

afterEach(() => {
  if (origEnabled === undefined) delete process.env.OUTREACH_ENABLED;
  else process.env.OUTREACH_ENABLED = origEnabled;
  if (origDryRun === undefined) delete process.env.OUTREACH_DRY_RUN;
  else process.env.OUTREACH_DRY_RUN = origDryRun;
});

describe("outreach-guard", () => {
  it("defaults to enabled when OUTREACH_ENABLED is unset", () => {
    delete process.env.OUTREACH_ENABLED;
    delete process.env.OUTREACH_DRY_RUN;
    assert.equal(isOutreachEnabled(), true);
    assert.equal(isOutreachDryRun(), false);
    assert.doesNotThrow(() => assertOutboundEmailAllowed());
  });

  it("blocks outbound sends when OUTREACH_ENABLED is falsey switch string", () => {
    delete process.env.OUTREACH_DRY_RUN;
    for (const val of ["false", "FALSE", "0", "off", "no"]) {
      process.env.OUTREACH_ENABLED = val;
      assert.equal(isOutreachEnabled(), false, `expected ${val} to disable outreach`);
      assert.throws(() => assertOutboundEmailAllowed(), OutreachBlockedError);
    }
  });

  it("blocks sendOutreachEmail and skips sendSelfDigestEmail under kill switch", async () => {
    process.env.OUTREACH_ENABLED = "false";
    delete process.env.OUTREACH_DRY_RUN;
    await assert.rejects(
      () =>
        sendOutreachEmail({
          fromName: "Test",
          to: "hiring@example.com",
          subject: "Hello",
          text: "Test",
        }),
      OutreachBlockedError
    );
    await assert.doesNotReject(() =>
      sendSelfDigestEmail({ subject: "Digest", text: "Test" })
    );
  });

  it("blocks sendOutreachEmail under OUTREACH_DRY_RUN=true", async () => {
    process.env.OUTREACH_ENABLED = "true";
    process.env.OUTREACH_DRY_RUN = "true";
    await assert.rejects(
      () =>
        sendOutreachEmail({
          fromName: "Test",
          to: "hiring@example.com",
          subject: "Hello",
          text: "Test",
        }),
      OutreachBlockedError
    );
  });
});
