import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearEmailVerificationCache,
  evaluateOutreachCandidate,
  isDefinitiveMailboxNotFound,
  verifyEmailDeliverable,
} from "../src/lib/email-verifier";

describe("email-verifier", () => {
  it("flags only definitive mailbox-does-not-exist SMTP responses", () => {
    assert.equal(
      isDefinitiveMailboxNotFound("550 5.1.1 User does not exist - <contact@vortizoai.com>"),
      true
    );
    assert.equal(
      isDefinitiveMailboxNotFound(
        "550-5.1.1 The email account that you tried to reach does not exist."
      ),
      true
    );
    assert.equal(
      isDefinitiveMailboxNotFound("550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found"),
      true
    );
    assert.equal(
      isDefinitiveMailboxNotFound("553 5.1.0 User unknown"),
      true
    );
  });

  it("never flags policy blocks, Spamhaus, dynamic IPs, rDNS, or 4xx errors as dead mailboxes", () => {
    assert.equal(
      isDefinitiveMailboxNotFound(
        "550 5.7.1 Service unavailable, Client host [2401::1] blocked using Spamhaus."
      ),
      false
    );
    assert.equal(
      isDefinitiveMailboxNotFound(
        "550 5.7.1 Mail rejected by <Zoho Mail> for policy reasons. We generally do not accept email from dynamic IP's"
      ),
      false
    );
    assert.equal(
      isDefinitiveMailboxNotFound("550 Sender IP reverse lookup rejected (2401::1)."),
      false
    );
    assert.equal(
      isDefinitiveMailboxNotFound("554 Blocked - see https://ipcheck.proofpoint.com/"),
      false
    );
    assert.equal(
      isDefinitiveMailboxNotFound("550 5.4.1 Recipient address rejected: Access denied."),
      false
    );
    assert.equal(
      isDefinitiveMailboxNotFound("450 4.1.1 Temporarily unable to verify recipient"),
      false
    );
    assert.equal(
      isDefinitiveMailboxNotFound("250 2.1.5 OK"),
      false
    );
  });

  it("rejects known deprecated dead emails immediately without probing", async () => {
    clearEmailVerificationCache();
    for (const dead of [
      "hr@perfectinfosystems.com",
      "contact@vortizoai.com",
      "team@hyresnap.com",
      "contact@warewe.com",
    ]) {
      const res = await verifyEmailDeliverable(dead, { skipSmtpProbe: true });
      assert.equal(res.status, "invalid", `expected ${dead} to be invalid`);
      assert.equal(res.reason, "deprecated_email");
    }
  });

  it("enforces shared pre-queue and pre-send candidate gate", async () => {
    clearEmailVerificationCache();
    const lowScore = await evaluateOutreachCandidate({
      companyName: "Acme AI",
      roleTitle: "Software Engineering Intern",
      targetEmail: "careers@acme-valid-test.ai",
      matchScore: 62,
      minMatchScore: 70,
      skipSmtpProbe: true,
    });
    assert.equal(lowScore.ok, false);
    assert.equal(lowScore.reason, "low_match_score");
    assert.equal(lowScore.emailInvalid, false);

    const mnc = await evaluateOutreachCandidate({
      companyName: "Microsoft",
      roleTitle: "Software Engineering Intern",
      targetEmail: "careers@microsoft.com",
      matchScore: 95,
      minMatchScore: 70,
      skipSmtpProbe: true,
    });
    assert.equal(mnc.ok, false);
    assert.equal(mnc.reason, "big_mnc");

    const deadEmail = await evaluateOutreachCandidate({
      companyName: "Vortizo AI",
      roleTitle: "AI Internship",
      targetEmail: "contact@vortizoai.com",
      matchScore: 92,
      minMatchScore: 70,
      skipSmtpProbe: true,
    });
    assert.equal(deadEmail.ok, false);
    assert.equal(deadEmail.emailInvalid, true);
  });
});
