import { prisma } from "@/lib/prisma";

const DEFAULT_RETENTION_DAYS = 90;

/**
 * Deletes stale JobOpening rows older than `JOB_RETENTION_DAYS` (default 90d,
 * matching BACKFILL_MAX_AGE_DAYS). Uses `postedDate` when present and falls
 * back to `discoveredAt` so null `postedDate` rows are never wiped prematurely.
 * Protects any opening referenced by `OutreachApplication.jobOpeningId`.
 */
export async function pruneOldJobOpenings(
  retentionDaysRaw?: number
): Promise<{ deleted: number; protectedCount: number; retentionDays: number }> {
  const envDays = Number(process.env.JOB_RETENTION_DAYS ?? String(DEFAULT_RETENTION_DAYS));
  const retentionDays = Math.max(
    30,
    Number.isFinite(retentionDaysRaw) && (retentionDaysRaw as number) > 0
      ? Math.floor(retentionDaysRaw as number)
      : Number.isFinite(envDays) && envDays > 0
        ? Math.floor(envDays)
        : DEFAULT_RETENTION_DAYS
  );
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  const refs = await prisma.outreachApplication.findMany({
    where: { jobOpeningId: { not: null } },
    select: { jobOpeningId: true },
  });
  const protectedIds = [
    ...new Set(refs.map((r) => r.jobOpeningId).filter((id): id is string => Boolean(id))),
  ];

  const res = await prisma.jobOpening.deleteMany({
    where: {
      ...(protectedIds.length > 0 ? { id: { notIn: protectedIds } } : {}),
      OR: [
        { postedDate: { lt: cutoff } },
        { postedDate: null, discoveredAt: { lt: cutoff } },
      ],
    },
  });

  return { deleted: res.count, protectedCount: protectedIds.length, retentionDays };
}
