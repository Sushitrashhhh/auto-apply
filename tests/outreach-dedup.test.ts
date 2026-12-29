import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOutreachDedupIndex,
  checkDuplicateOutreach,
  normalizeCompanyDomain,
  registerOutreachInDedupIndex,
} from "../src/lib/outreach-dedup";

describe("outreach-dedup", () => {
  it("normalizes company websites/emails and excludes free mail and job boards", () => {
    assert.equal(normalizeCompanyDomain("https://www.AcmeAI.com/careers?x=1"), "acmeai.com");
    assert.equal(normalizeCompanyDomain("hiring@acmeai.com"), "acmeai.com");
    assert.equal(normalizeCompanyDomain("founder@gmail.com"), null);
    assert.equal(normalizeCompanyDomain("https://in.linkedin.com/jobs/view/123"), null);
    assert.equal(normalizeCompanyDomain("https://wellfound.com/company/acme"), null);
    assert.equal(normalizeCompanyDomain("https://unstop.com/internships/xyz"), null);
  });

  it("detects duplicate email, startup+type, jobOpeningId, and normalized company domain", () => {
    const idx = buildOutreachDedupIndex([
      {
        startupId: "s1",
        jobOpeningId: "j1",
        outreachType: "firm_application",
        targetEmail: "HR@Heizen.Work",
        companyWebsite: "https://www.heizen.work/careers",
      },
    ]);

    assert.equal(
      checkDuplicateOutreach(idx, {
        startupId: "s2",
        outreachType: "firm_application",
        targetEmail: "hr@heizen.work",
      }),
      "duplicate_recipient_email"
    );
    assert.equal(
      checkDuplicateOutreach(idx, {
        startupId: "s1",
        outreachType: "firm_application",
        targetEmail: "founders@other.io",
      }),
      "duplicate_startup_outreach_type"
    );
    assert.equal(
      checkDuplicateOutreach(idx, {
        startupId: "s2",
        jobOpeningId: "j1",
        outreachType: "firm_application",
        targetEmail: "dev@other.io",
      }),
      "duplicate_job_opening"
    );
    // Referral for the same opening is a distinct outreachType and remains allowed
    assert.equal(
      checkDuplicateOutreach(idx, {
        startupId: "s1",
        jobOpeningId: "j1",
        outreachType: "employee_referral",
        targetEmail: "eng@heizen.work",
        companyWebsite: "https://heizen.work",
      }),
      null
    );
    assert.equal(
      checkDuplicateOutreach(idx, {
        startupId: "s_renamed",
        outreachType: "firm_application",
        targetEmail: "jobs@heizen.work",
        companyWebsite: "https://heizen.work",
      }),
      "duplicate_company_domain:heizen.work"
    );
    assert.equal(
      checkDuplicateOutreach(idx, {
        startupId: "s1",
        jobOpeningId: "j2",
        outreachType: "employee_referral",
        targetEmail: "eng@heizen.work",
        companyWebsite: "https://heizen.work",
      }),
      null
    );

    registerOutreachInDedupIndex(idx, {
      startupId: "s3",
      outreachType: "firm_application",
      targetEmail: "founder@gmail.com",
      companyWebsite: "https://linkedin.com/company/foo",
    });
    assert.equal(
      checkDuplicateOutreach(idx, {
        startupId: "s4",
        outreachType: "firm_application",
        targetEmail: "other@gmail.com",
        companyWebsite: "https://linkedin.com/company/bar",
      }),
      null
    );
  });
});
