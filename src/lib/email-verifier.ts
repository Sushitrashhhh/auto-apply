import dns from "node:dns";
import net from "node:net";
import { classifyViableOutreachEmail, isEmailDeprecated } from "@/lib/email-filter";
import {
  isAggregatorCompanyName,
  isBigMncCompany,
  isEntryLevelOrInternSoftwareRole,
} from "@/lib/role-filter";

export type EmailVerificationStatus = "valid" | "unknown" | "invalid";

export interface EmailVerificationResult {
  email: string;
  status: EmailVerificationStatus;
  reason: string;
  mxHost?: string;
  smtpResponse?: string;
}

const BAD_MX_RE =
  /(^|\.)(localhost|invalid|example|test)$|0\.0\.0\.0|127\.0\.0\.1|nullmx|parked|suspend|expired|sinkhole|blackhole|no-?mail|disabled/i;

const DEFINITIVE_MAILBOX_NOT_FOUND_RE =
  /\b(5\.1\.1|5\.1\.0|5\.1\.10|nosuchuser|user unknown|unknown user|does not exist|no such user|no such recipient|invalid mailbox|mailbox not found|mailbox unavailable|account (?:is )?disabled|recipient not found|address not found|couldn't be found)\b/i;

const POLICY_OR_BLOCK_RE =
  /\b(5\.7\.\d+|spamhaus|blacklist|blocklist|rbl|dynamic ip|reverse lookup|ptr|rdns|policy reasons|access denied|service unavailable|client host|blocked|relay|rate limit|temporar|greylist|try again|too many)\b/i;

const CACHE_TTL_MS = 10 * 60 * 1000;
const SMTP_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.OUTREACH_SMTP_TIMEOUT_MS ?? "3500") || 3500, 1000),
  8000
);

const verificationCache = new Map<
  string,
  { expiresAt: number; result: EmailVerificationResult }
>();
let smtpPort25BlockedByNetwork = false;

export function clearEmailVerificationCache(): void {
  verificationCache.clear();
  smtpPort25BlockedByNetwork = false;
}

/**
 * Returns true ONLY when an SMTP RCPT TO response definitively says the
 * recipient mailbox does not exist. Policy blocks (5.7.x, Spamhaus, dynamic IP,
 * rDNS, proofpoint, greylisting, 4xx) always return false to prevent false skips.
 */
export function isDefinitiveMailboxNotFound(smtpResponse: string): boolean {
  const text = smtpResponse.trim();
  if (!/^5(?:50|51|53)\b/.test(text)) return false;
  if (POLICY_OR_BLOCK_RE.test(text)) return false;
  return DEFINITIVE_MAILBOX_NOT_FOUND_RE.test(text);
}

/**
 * Resolves MX records for a domain, filters null/parked hosts, sorts by priority
 * ascending, and checks which MX hostnames actually resolve via DNS A/AAAA records.
 */
export async function resolveDeliverableMxHosts(domain: string): Promise<{
  hosts: string[];
  reason: string;
}> {
  const dom = domain.trim().toLowerCase();
  if (!dom || !dom.includes(".")) {
    return { hosts: [], reason: "invalid_domain" };
  }

  let records: dns.MxRecord[];
  try {
    records = await dns.promises.resolveMx(dom);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "";
    if (code === "ENOTFOUND" || code === "ENODATA" || code === "ENAMETOOLONG") {
      return { hosts: [], reason: "missing_mx" };
    }
    return { hosts: [], reason: `mx_lookup_error:${code || "unknown"}` };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return { hosts: [], reason: "missing_mx" };
  }

  const candidates = records
    .slice()
    .sort((a, b) => a.priority - b.priority)
    .map((r) => (r.exchange ?? "").trim().replace(/\.$/, ""))
    .filter((ex) => ex.length > 0 && !BAD_MX_RE.test(ex));

  if (candidates.length === 0) {
    return { hosts: [], reason: "null_or_parked_mx" };
  }

  const resolvable: string[] = [];
  let transientDnsFailure = false;
  for (const host of candidates) {
    try {
      await dns.promises.lookup(host, { verbatim: false });
      resolvable.push(host);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "";
      if (code !== "ENOTFOUND" && code !== "ENODATA") {
        transientDnsFailure = true;
      }
    }
  }

  if (resolvable.length === 0) {
    if (transientDnsFailure) {
      return { hosts: candidates.slice(0, 2), reason: "mx_host_dns_transient" };
    }
    return { hosts: [], reason: "unresolvable_mx_hosts" };
  }

  return { hosts: resolvable, reason: "ok" };
}

/**
 * Non-sending RFC 5321 SMTP RCPT TO probe using a null reverse-path (`MAIL FROM:<>`).
 * Returns:
 * - "valid": MTA returned 250/251 for RCPT TO (note: catch-all/anti-enum servers also return 250)
 * - "invalid": MTA definitively returned 550/551/553 mailbox-does-not-exist
 * - "unknown": timeout, firewall, policy block, 4xx, or greeting error (never drop valid mail)
 */
export async function probeSmtpMailbox(
  email: string,
  mxHost: string
): Promise<{ status: EmailVerificationStatus; reason: string; smtpResponse?: string }> {
  if (process.env.OUTREACH_SMTP_PROBE === "false" || smtpPort25BlockedByNetwork) {
    return { status: "unknown", reason: "smtp_probe_skipped" };
  }

  return await new Promise((resolve) => {
    let settled = false;
    let step = 0;
    let buf = "";
    const socket = net.createConnection({
      host: mxHost,
      port: 25,
      timeout: SMTP_TIMEOUT_MS,
    });

    const finish = (
      status: EmailVerificationStatus,
      reason: string,
      smtpResponse?: string
    ) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore close errors
      }
      resolve({ status, reason, ...(smtpResponse ? { smtpResponse } : {}) });
    };

    socket.on("timeout", () => finish("unknown", "smtp_timeout"));
    socket.on("error", (err: NodeJS.ErrnoException) => {
      const code = err?.code ?? "";
      if (code === "EACCES" || code === "ENETUNREACH") {
        smtpPort25BlockedByNetwork = true;
      }
      finish("unknown", `smtp_error:${code || "unknown"}`);
    });

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      if (!lines.some((l) => /^\d{3} /.test(l))) return;

      const resp = buf.trim().replace(/\r?\n/g, " | ").slice(0, 220);
      buf = "";

      if (step === 0) {
        if (!resp.startsWith("220")) {
          return finish("unknown", "smtp_greeting_rejected", resp);
        }
        step = 1;
        socket.write("EHLO auto-apply.local\r\n");
      } else if (step === 1) {
        if (!/^2\d\d/.test(resp)) {
          return finish("unknown", "smtp_ehlo_rejected", resp);
        }
        step = 2;
        socket.write("MAIL FROM:<>\r\n");
      } else if (step === 2) {
        if (!/^2\d\d/.test(resp)) {
          return finish("unknown", "smtp_mail_from_rejected", resp);
        }
        step = 3;
        socket.write(`RCPT TO:<${email}>\r\n`);
      } else {
        try {
          socket.write("QUIT\r\n");
        } catch {
          // ignore write errors during QUIT
        }
        if (/^25[01]\b/.test(resp)) {
          finish("valid", "smtp_rcpt_ok", resp);
        } else if (isDefinitiveMailboxNotFound(resp)) {
          finish("invalid", "smtp_mailbox_not_found", resp);
        } else {
          finish("unknown", "smtp_rcpt_inconclusive", resp);
        }
      }
    });
  });
}

/**
 * Verifies an email using viability/deprecation rules, priority-sorted resolvable
 * MX records, and an optional best-effort non-sending SMTP RCPT TO probe.
 * Results are cached in-memory to avoid duplicate network probes within a run.
 */
export async function verifyEmailDeliverable(
  rawEmail: string,
  options?: { skipSmtpProbe?: boolean; bypassCache?: boolean }
): Promise<EmailVerificationResult> {
  const email = rawEmail.trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return { email, status: "invalid", reason: "invalid_syntax" };
  }
  if (isEmailDeprecated(email)) {
    return { email, status: "invalid", reason: "deprecated_email" };
  }
  const viable = classifyViableOutreachEmail(email);
  if (!viable) {
    return { email, status: "invalid", reason: "non_viable_email" };
  }

  const now = Date.now();
  const skipProbe = Boolean(options?.skipSmtpProbe || process.env.OUTREACH_SMTP_PROBE === "false");
  const cacheKey = `${viable.email}::${skipProbe ? "mx" : "smtp"}`;
  if (!options?.bypassCache) {
    const cached = verificationCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
  }

  const dom = viable.email.split("@", 2)[1] ?? "";
  const mx = await resolveDeliverableMxHosts(dom);
  if (mx.hosts.length === 0) {
    const isTransient = mx.reason.startsWith("mx_lookup_error:");
    const res: EmailVerificationResult = {
      email: viable.email,
      status: isTransient ? "unknown" : "invalid",
      reason: mx.reason,
    };
    verificationCache.set(cacheKey, {
      expiresAt: now + (isTransient ? 60_000 : CACHE_TTL_MS),
      result: res,
    });
    return res;
  }

  const primaryMx = mx.hosts[0];
  if (skipProbe || mx.reason === "mx_host_dns_transient") {
    const res: EmailVerificationResult = {
      email: viable.email,
      status: "unknown",
      reason: skipProbe ? "mx_ok" : mx.reason,
      mxHost: primaryMx,
    };
    verificationCache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, result: res });
    return res;
  }

  const probe = await probeSmtpMailbox(viable.email, primaryMx);
  const res: EmailVerificationResult = {
    email: viable.email,
    status: probe.status,
    reason: probe.reason,
    mxHost: primaryMx,
    ...(probe.smtpResponse ? { smtpResponse: probe.smtpResponse } : {}),
  };
  verificationCache.set(cacheKey, {
    expiresAt: now + (probe.status === "unknown" ? 2 * 60_000 : CACHE_TTL_MS),
    result: res,
  });
  return res;
}

export async function evaluateOutreachCandidate(params: {
  companyName: string;
  roleTitle: string;
  targetEmail: string;
  matchReasons?: string[];
  matchScore?: number;
  minMatchScore?: number;
  skipSmtpProbe?: boolean;
}): Promise<{
  ok: boolean;
  reason: string;
  emailInvalid: boolean;
  verification?: EmailVerificationResult;
}> {
  if (isBigMncCompany(params.companyName)) {
    return { ok: false, reason: "big_mnc", emailInvalid: false };
  }
  if (isAggregatorCompanyName(params.companyName)) {
    return { ok: false, reason: "aggregator_company", emailInvalid: false };
  }
  const isFundedCold = Boolean(params.matchReasons?.includes("funded_cold_outreach"));
  if (!isFundedCold && !isEntryLevelOrInternSoftwareRole(params.roleTitle, params.companyName)) {
    return { ok: false, reason: "ineligible_role", emailInvalid: false };
  }
  if (
    params.minMatchScore !== undefined &&
    params.matchScore !== undefined &&
    params.matchScore < params.minMatchScore
  ) {
    return { ok: false, reason: "low_match_score", emailInvalid: false };
  }

  const verification = await verifyEmailDeliverable(params.targetEmail, {
    skipSmtpProbe: params.skipSmtpProbe,
  });
  if (verification.status === "invalid") {
    return {
      ok: false,
      reason: verification.reason,
      emailInvalid: true,
      verification,
    };
  }
  return { ok: true, reason: verification.reason, emailInvalid: false, verification };
}
