import "dotenv/config";
import { z } from "zod";

const dbSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is empty"),
});

const botSchema = z.object({
  BOT_TOKEN: z.string().min(1, "BOT_TOKEN is empty"),
  // the only Telegram user allowed to use the pilot bot; empty until first /start
  TELEGRAM_CHAT_ID: z
    .string()
    .regex(/^\d+$/, "TELEGRAM_CHAT_ID must be digits")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  DISPLAY_TZ: z.string().default("Europe/Moscow"),
});

export function dbEnv() {
  return dbSchema.parse(process.env);
}

export function botEnv() {
  return botSchema.parse(process.env);
}

/** Safe description of a connection string: never includes the password. */
export function describeDatabaseUrl(url: string): string {
  try {
    const u = new URL(url);
    const mode = u.hostname.startsWith("db.")
      ? "DIRECT (IPv6 only unless IPv4 add-on)"
      : u.hostname.includes("pooler.supabase.com")
        ? u.port === "6543"
          ? "POOLER transaction mode"
          : "POOLER session mode"
        : u.hostname === "localhost" || u.hostname === "127.0.0.1"
          ? "LOCAL"
          : "other host";
    return `${u.protocol}//${u.username ? u.username + "@" : ""}${u.hostname}:${u.port || "5432"}${u.pathname}  [${mode}]`;
  } catch {
    return "URL cannot be parsed (check brackets, special characters in password)";
  }
}
