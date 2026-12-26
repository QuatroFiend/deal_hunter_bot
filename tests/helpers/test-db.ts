import "dotenv/config";
import { execFileSync } from "node:child_process";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../src/generated/prisma/client.js";

/**
 * Separate PostgreSQL database for tests that need the real schema: TEST_DATABASE_URL, or, when
 * DATABASE_URL points to a local server, the same server with "<db>_test". Never the working database.
 * Created and migrated on first use; returns null (tests are skipped) when no server answers.
 */
export function testDatabaseUrl(suffix = ""): string | null {
  if (process.env.TEST_DATABASE_URL) return suffix ? process.env.TEST_DATABASE_URL.replace(/(\/[^/?]+)(\?|$)/, `$1${suffix}$2`) : process.env.TEST_DATABASE_URL;
  const raw = process.env.DATABASE_URL;
  if (!raw) return null;
  const u = new URL(raw);
  if (!["localhost", "127.0.0.1"].includes(u.hostname)) return null; // never touch a remote database from tests
  u.pathname = `${u.pathname.replace(/^\//, "")}_test${suffix}`;
  return u.toString();
}

const client = (url: string) => new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });

/** suffix: one database per test file, since vitest runs files in parallel; migrate: false = the test applies migrations itself */
export async function openTestDatabase(suffix = "", { migrate = true } = {}): Promise<{ prisma: PrismaClient | null; reason: string }> {
  const url = testDatabaseUrl(suffix);
  if (!url) return { prisma: null, reason: "no TEST_DATABASE_URL and DATABASE_URL is not local" };
  const name = new URL(url).pathname.slice(1);
  if (!/^[a-z0-9_]+$/i.test(name)) return { prisma: null, reason: `unexpected test database name ${name}` };
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const a = client(admin.toString());
  try {
    const found = await a.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM pg_database WHERE datname = '${name}'`);
    if (found.length === 0) await a.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  } catch (e) {
    return { prisma: null, reason: `PostgreSQL not reachable: ${(e as Error).message.split("\n")[0]}` };
  } finally {
    await a.$disconnect().catch(() => {});
  }
  if (migrate) {
    execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: "pipe",
    });
  }
  return { prisma: client(url), reason: "" };
}

export async function clearTestDatabase(prisma: PrismaClient) {
  await prisma.$executeRawUnsafe(`TRUNCATE "tracker_matches", "listings", "trackers" CASCADE`);
}
