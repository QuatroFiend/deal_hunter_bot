import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "../../src/generated/prisma/client.js";
import { assertSchemaUpToDate } from "../../src/infrastructure/database.js";
import { openTestDatabase, testDatabaseUrl } from "../helpers/test-db.js";

/** The category migration on a database that already holds trackers and history (its own test database). */
const MIGRATION = "20261226200000_tracker_category";
const SUFFIX = "_migration";
let prisma: PrismaClient | null = null;
let skipReason = "";

const applySql = (name: string) =>
  execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "db", "execute", "--file", `prisma/migrations/${name}/migration.sql`], {
    env: { ...process.env, DATABASE_URL: testDatabaseUrl(SUFFIX)! },
    stdio: "pipe",
  });

beforeAll(async () => {
  const db = await openTestDatabase(SUFFIX, { migrate: false });
  skipReason = db.reason;
  if (!db.prisma) return;
  // back to the schema of the release before: only ever in the "…_test_migration" database
  const [{ name }] = await db.prisma.$queryRawUnsafe<{ name: string }[]>("SELECT current_database()::text AS name");
  if (!name.endsWith(SUFFIX)) throw new Error(`refusing to reset ${name}`);
  await db.prisma.$executeRawUnsafe('DROP SCHEMA "public" CASCADE');
  await db.prisma.$executeRawUnsafe('CREATE SCHEMA "public"');
  await db.prisma.$disconnect();
  const all = readdirSync("prisma/migrations").filter((d) => /^\d+_/.test(d)).sort();
  for (const m of all.slice(0, all.indexOf(MIGRATION))) applySql(m);
  prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testDatabaseUrl(SUFFIX)! }) });
}, 120_000);
afterAll(async () => {
  await prisma?.$disconnect();
});

describe("migration: tracker category and layout", () => {
  it("keeps every row, fills UNKNOWN; before it the start is refused with a hint", async (ctx) => {
    if (!prisma) return ctx.skip(skipReason);
    const db = prisma;
    await db.$executeRawUnsafe(`INSERT INTO trackers (id, key, name, "searchUrl", "maxPrice", status, "baselineAt", slot, error_count)
      VALUES ('t1','k1','iPhone','https://www.avito.ru/all/telefony',30000,'ACTIVE',now(),1,2), ('t2','k2','Lacetti','https://www.avito.ru/all/avtomobili',300000,'PAUSED',now(),NULL,0)`);
    await db.$executeRawUnsafe(`INSERT INTO listings (id, external_listing_id, url, title, catalog_price) VALUES ('l1','111','u','t',100)`);
    await db.$executeRawUnsafe(`INSERT INTO tracker_matches (id, tracker_id, listing_id, processing_status) VALUES ('m1','t1','l1','ALERTED')`);
    const dump = async () => ({
      trackers: await db.$queryRawUnsafe<Record<string, unknown>[]>("SELECT * FROM trackers ORDER BY id"),
      listings: await db.$queryRawUnsafe("SELECT * FROM listings"),
      matches: await db.$queryRawUnsafe("SELECT * FROM tracker_matches"),
    });
    const before = await dump();
    await expect(assertSchemaUpToDate(db)).rejects.toThrow("npm run db:deploy");

    applySql(MIGRATION);

    const after = await dump();
    expect(after.listings).toEqual(before.listings);
    expect(after.matches).toEqual(before.matches);
    expect(after.trackers).toEqual(before.trackers.map((t) => ({ ...t, category: "UNKNOWN", catalog_layout: "UNKNOWN" })));
    await expect(assertSchemaUpToDate(db)).resolves.toBeUndefined();
  }, 60_000);
});
