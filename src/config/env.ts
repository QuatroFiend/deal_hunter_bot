import "dotenv/config";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** IANA zone of this PC, e.g. "Europe/Berlin" for Windows "Central European Standard Time". */
export const systemTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Moscow";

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
  // zone for times shown to the user; empty = the zone of this PC (alerts add Moscow time next to it)
  DISPLAY_TZ: z
    .string()
    .optional()
    .transform((v) => v?.trim() || systemTimeZone()),
});

const androidSchema = z.object({
  ANDROID_SERIAL: z.string().min(1).default("emulator-5554"),
  // local TCP port forwarded to Chrome's devtools socket on the device
  ANDROID_CDP_PORT: z.coerce.number().int().min(1024).max(65535).default(9222),
  // full path to adb.exe; empty = look in ANDROID_HOME / ANDROID_SDK_ROOT / %LOCALAPPDATA%\Android\Sdk, then PATH
  ADB_PATH: z.string().optional(),
});

/** Finds adb even when platform-tools is not on PATH (typical Android Studio install on Windows). */
export function resolveAdbPath(env: NodeJS.ProcessEnv = process.env): string {
  const exe = process.platform === "win32" ? "adb.exe" : "adb";
  const explicit = env.ADB_PATH?.trim();
  if (explicit) {
    if (existsSync(explicit) || !/[\\/]/.test(explicit)) return explicit; // a real file, or a bare command name
    console.warn(`[ENV] ADB_PATH="${explicit}" does not exist, looking for adb in the Android SDK`);
  }
  const sdkRoots = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Android", "Sdk"),
    env.HOME && join(env.HOME, "Library", "Android", "sdk"),
    env.HOME && join(env.HOME, "Android", "Sdk"),
  ];
  for (const root of sdkRoots) {
    if (!root) continue;
    const candidate = join(root, "platform-tools", exe);
    if (existsSync(candidate)) return candidate;
  }
  return "adb"; // last resort: PATH
}

export function androidEnv() {
  const parsed = androidSchema.parse(process.env);
  return { ...parsed, ADB_PATH: resolveAdbPath() };
}

/** MONITOR_BLOCK_CATALOG_IMAGES=1: catalog tabs load without listing photos. Anything but "1" keeps the normal loading. */
export function blockCatalogImages(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.MONITOR_BLOCK_CATALOG_IMAGES?.trim();
  if (v && v !== "0" && v !== "1") console.warn(`[ENV] MONITOR_BLOCK_CATALOG_IMAGES="${v}" is neither 0 nor 1, using 0`);
  return v === "1";
}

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
