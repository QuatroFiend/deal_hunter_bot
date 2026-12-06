import { dbEnv, describeDatabaseUrl } from "../config/env.js";
import { createPrisma } from "../infrastructure/database.js";

async function main() {
  console.log("Connecting to:", describeDatabaseUrl(dbEnv().DATABASE_URL));
  const prisma = createPrisma();
  try {
    const rows = await prisma.$queryRaw<{ db: string; now: Date }[]>`
      SELECT current_database() AS db, now() AS now`;
    console.log("OK:", rows[0]);

    const [trackers, listings, matches] = await Promise.all([
      prisma.tracker.count(),
      prisma.listing.count(),
      prisma.trackerMatch.count(),
    ]);
    console.log("Tables:", { trackers, listings, tracker_matches: matches });
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("DB check failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
