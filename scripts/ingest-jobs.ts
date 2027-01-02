import "../src/lib/load-env";
import { ensureDbConnected } from "../src/lib/prisma";
import { pruneOldJobOpenings } from "../src/lib/prune-jobs";
import { executeScoutRun } from "../src/lib/scout-runner";
import { ALL_SCOUT_LOCATIONS } from "../src/lib/types";

export const LIVE_JOB_SOURCES = [
  "linkedin_jobs",
  "devsunite",
  "unstop_jobs",
  "gullyhire",
  "wellfound",
  "careerlift",
  "internshala",
  "instahyre",
  "linkedin_global_interns",
  "arbeitnow_eu_interns",
];

export async function runLiveJobsSync() {
  const cities = process.env.SCOUT_CITIES
    ? process.env.SCOUT_CITIES.split(",").map((s) => s.trim()).filter(Boolean)
    : [...ALL_SCOUT_LOCATIONS];
  const query = process.env.SCOUT_QUERY ?? "";
  const sinceDate = process.env.SCOUT_SINCE_DATE ?? "2026-06-01";

  console.log(`[${new Date().toISOString()}] Syncing live NCR jobs...`, {
    cities,
    sources: LIVE_JOB_SOURCES,
    query,
  });

  await ensureDbConnected();

  const result = await executeScoutRun({
    cities,
    sources: LIVE_JOB_SOURCES,
    query,
    sinceDate,
    maxTotal: 0,
    batchSize: 80,
    enrich: false,
    forceRefresh: false,
  });

  console.log(`[${new Date().toISOString()}] Live jobs sync completed:`, {
    discovered: result.discovered,
    upserted: result.upserted,
  });
  const pruned = await pruneOldJobOpenings();
  if (pruned.deleted > 0) {
    console.log(
      `Pruned ${pruned.deleted} stale JobOpening row(s) older than ${pruned.retentionDays}d (protected ${pruned.protectedCount} referenced row(s)).`
    );
  }
  return result;
}

if (require.main === module) {
  runLiveJobsSync().catch((err) => {
    console.error("Live jobs sync failed:", err);
    process.exit(1);
  });
}
