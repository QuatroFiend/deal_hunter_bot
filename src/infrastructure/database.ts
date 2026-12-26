import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { dbEnv } from "../config/env.js";

export function createPrisma(): PrismaClient {
  const adapter = new PrismaPg({ connectionString: dbEnv().DATABASE_URL });
  return new PrismaClient({ adapter });
}

/** Stops a start on a database without the latest migration, before anything is opened or sent. */
export async function assertSchemaUpToDate(prisma: PrismaClient): Promise<void> {
  try {
    await prisma.tracker.findFirst();
  } catch (e) {
    if ((e as { code?: string }).code !== "P2022") throw e; // P2022: column does not exist
    throw new Error("The database is older than the code. Run `npm run db:deploy`, then start again.");
  }
}
