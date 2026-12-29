const DISABLED_VALUES = new Set(["false", "0", "off", "no"]);

export class OutreachBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutreachBlockedError";
  }
}

/**
 * Global kill switch for all outbound emails (initial applications, follow-ups, digests).
 * Defaults to enabled when unset for backward compatibility.
 */
export function isOutreachEnabled(): boolean {
  const raw = process.env.OUTREACH_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

export function isOutreachDryRun(): boolean {
  return process.env.OUTREACH_DRY_RUN?.trim().toLowerCase() === "true";
}

/**
 * Guard invoked immediately before every outbound SMTP send so neither
 * OUTREACH_ENABLED=false nor OUTREACH_DRY_RUN=true can ever be bypassed.
 */
export function assertOutboundEmailAllowed(): void {
  if (!isOutreachEnabled()) {
    throw new OutreachBlockedError(
      "Outbound email blocked by kill switch (OUTREACH_ENABLED=false)."
    );
  }
  if (isOutreachDryRun()) {
    throw new OutreachBlockedError(
      "Outbound email blocked in dry-run mode (OUTREACH_DRY_RUN=true)."
    );
  }
}
