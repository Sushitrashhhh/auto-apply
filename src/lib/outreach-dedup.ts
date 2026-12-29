const NON_COMPANY_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.in",
  "outlook.com",
  "hotmail.com",
  "icloud.com",
  "proton.me",
  "protonmail.com",
  "linkedin.com",
  "wellfound.com",
  "angel.co",
  "unstop.com",
  "internshala.com",
  "carrerlift.in",
  "careerlift.in",
  "devsunite.com",
  "gullyhire.in",
  "instahyre.com",
  "naukri.com",
  "indeed.com",
  "glassdoor.com",
  "glassdoor.co.in",
]);

export interface ExistingOutreachKey {
  startupId: string;
  jobOpeningId?: string | null;
  outreachType: string;
  targetEmail: string;
  companyWebsite?: string | null;
  companyDomain?: string | null;
}

export interface OutreachDedupIndex {
  startupTypeKeys: Set<string>;
  emails: Set<string>;
  jobOpeningTypeKeys: Set<string>;
  domainTypeKeys: Set<string>;
}

/**
 * Normalizes a website URL, hostname, or email address to a lowercase company domain,
 * returning null for free email providers and job-board aggregator domains so unrelated
 * startups are never falsely merged as duplicates.
 */
export function normalizeCompanyDomain(raw: string | null | undefined): string | null {
  const input = (raw ?? "").trim().toLowerCase();
  if (!input) return null;

  let host = input;
  if (input.includes("@") && !input.includes("://")) {
    host = input.split("@")[1] ?? "";
  } else {
    try {
      const parsed = new URL(input.includes("://") ? input : `https://${input}`);
      host = parsed.hostname;
    } catch {
      host = input.split(/[/?#]/)[0] ?? "";
    }
  }

  host = host.replace(/^www\./, "").replace(/\.$/, "").trim();
  if (!host || !host.includes(".")) return null;

  for (const blocked of NON_COMPANY_DOMAINS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) {
      return null;
    }
  }
  return host;
}

function getCandidateDomains(candidate: {
  targetEmail?: string | null;
  companyWebsite?: string | null;
  companyDomain?: string | null;
}): string[] {
  const out = new Set<string>();
  for (const raw of [candidate.companyDomain, candidate.companyWebsite, candidate.targetEmail]) {
    const norm = normalizeCompanyDomain(raw);
    if (norm) out.add(norm);
  }
  return [...out];
}

export function buildOutreachDedupIndex(
  existing: Iterable<ExistingOutreachKey>
): OutreachDedupIndex {
  const index: OutreachDedupIndex = {
    startupTypeKeys: new Set<string>(),
    emails: new Set<string>(),
    jobOpeningTypeKeys: new Set<string>(),
    domainTypeKeys: new Set<string>(),
  };
  for (const row of existing) {
    registerOutreachInDedupIndex(index, row);
  }
  return index;
}

export function checkDuplicateOutreach(
  index: OutreachDedupIndex,
  candidate: {
    startupId: string;
    jobOpeningId?: string | null;
    outreachType: string;
    targetEmail?: string | null;
    companyWebsite?: string | null;
    companyDomain?: string | null;
  }
): string | null {
  const cleanEmail = candidate.targetEmail?.trim().toLowerCase();
  if (cleanEmail && index.emails.has(cleanEmail)) {
    return "duplicate_recipient_email";
  }
  if (index.startupTypeKeys.has(`${candidate.startupId}::${candidate.outreachType}`)) {
    return "duplicate_startup_outreach_type";
  }
  if (
    candidate.jobOpeningId &&
    index.jobOpeningTypeKeys.has(`${candidate.jobOpeningId}::${candidate.outreachType}`)
  ) {
    return "duplicate_job_opening";
  }
  for (const dom of getCandidateDomains(candidate)) {
    if (index.domainTypeKeys.has(`${dom}::${candidate.outreachType}`)) {
      return `duplicate_company_domain:${dom}`;
    }
  }
  return null;
}

export function registerOutreachInDedupIndex(
  index: OutreachDedupIndex,
  entry: ExistingOutreachKey
): void {
  index.startupTypeKeys.add(`${entry.startupId}::${entry.outreachType}`);
  const cleanEmail = entry.targetEmail?.trim().toLowerCase();
  if (cleanEmail) {
    index.emails.add(cleanEmail);
  }
  if (entry.jobOpeningId) {
    index.jobOpeningTypeKeys.add(`${entry.jobOpeningId}::${entry.outreachType}`);
  }
  for (const dom of getCandidateDomains(entry)) {
    index.domainTypeKeys.add(`${dom}::${entry.outreachType}`);
  }
}
