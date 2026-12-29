/**
 * Safely parses a raw matchScore value from LLM output into an integer in [0, 100],
 * returning null for missing, empty, or non-numeric values instead of defaulting to 70.
 */
export function parseMatchScore(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? Math.round(Math.min(100, Math.max(0, num))) : null;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.round(Math.min(100, Math.max(0, raw))) : null;
  }
  return null;
}
