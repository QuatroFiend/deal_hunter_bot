import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import { dbEnv } from "../config/env.js";

export function createPrisma(): PrismaClient {
  const adapter = new PrismaPg({ connectionString: dbEnv().DATABASE_URL });
  return new PrismaClient({ adapter });
}
