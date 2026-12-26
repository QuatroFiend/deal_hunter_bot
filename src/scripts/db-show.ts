import { createPrisma } from "../infrastructure/database.js";

/**
 * What is stored: every tracker with its counters and the last listings it saw.
 *   npm run db:show            — last 15 per tracker
 *   npm run db:show -- 50      — last 50
 */
const LIMIT = Math.max(1, Number(process.argv[2] ?? 15));
const prisma = createPrisma();

try {
  const listings = await prisma.listing.count();
  console.log(`listings (all marketplaces/trackers): ${listings}\n`);

  for (const t of await prisma.tracker.findMany({ orderBy: { createdAt: "asc" } })) {
    const byStatus = await prisma.trackerMatch.groupBy({ by: ["processingStatus"], where: { trackerId: t.id }, _count: true });
    console.log(`== ${t.key}  "${t.name}"`);
    console.log(`   status=${t.status} maxPrice=${t.maxPrice} baselineAt=${t.baselineAt?.toISOString() ?? "—"} category=${t.category} layout=${t.catalogLayout}`);
    console.log(`   matches: ${byStatus.map((s) => `${s.processingStatus}=${s._count}`).join(", ") || "none"}`);

    const last = await prisma.trackerMatch.findMany({
      where: { trackerId: t.id },
      orderBy: [{ firstSeenAt: "desc" }, { firstSeenPosition: "asc" }],
      take: LIMIT,
      include: { listing: true },
    });
    for (const m of last) {
      const price = m.listing.catalogPrice === null ? "—" : `${m.listing.catalogPrice.toLocaleString("ru-RU")} ₽`;
      console.log(
        `   ${m.firstSeenAt.toISOString().slice(0, 19)}  pos ${String(m.firstSeenPosition ?? "?").padStart(2)}  ` +
          `${m.listing.externalListingId}  ${price.padEnd(10)}  ${m.processingStatus.padEnd(17)}  ${m.listing.title}`,
      );
    }
    console.log();
  }
} finally {
  await prisma.$disconnect();
}
