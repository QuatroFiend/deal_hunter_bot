import { botEnv } from "../config/env.js";
import { assertSchemaUpToDate, createPrisma } from "../infrastructure/database.js";
import { NO_MONITOR_HINT, registerMainMenu } from "../modules/bot/main-menu.js";
import { createOwnerBot } from "../modules/notifications/telegram.js";
import { migrateLegacyStatuses } from "../modules/trackers/tracker-status.js";

/**
 * Telegram bot with the main menu only (no emulator, no monitoring):
 * add / view / pause / delete trackers, stats, settings.
 *   npm run bot
 * Do not run it together with android:monitor: both poll the same bot token
 * (the monitor already includes the same menu).
 */
const env = botEnv();
if (!env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID is required (run npm run tg:hello first)");
const prisma = createPrisma();
await assertSchemaUpToDate(prisma);
await migrateLegacyStatuses(prisma);
const bot = createOwnerBot(env.BOT_TOKEN, env.TELEGRAM_CHAT_ID);
registerMainMenu(bot, prisma, { displayTz: env.DISPLAY_TZ });
bot.catch((e) => console.error("bot error:", (e as Error)?.message ?? e));

async function shutdown(sig: string) {
  bot.stop(sig);
  await prisma.$disconnect().catch(() => {});
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await bot.telegram.setMyCommands([
  { command: "menu", description: "Главное меню" },
  { command: "cancel", description: "Отменить добавление" },
]);
console.log("bot started, menu is available in Telegram (/start). Ctrl+C to stop.");
console.log("NOTE: links are NOT checked in this mode. Use `npm run android:monitor` to check and monitor trackers.");
const waiting = await prisma.tracker.count({ where: { status: { in: ["VALIDATING", "BASELINE"] } } });
if (waiting) {
  console.log(`${waiting} tracker(s) wait for a link check`);
  await bot.telegram
    .sendMessage(env.TELEGRAM_CHAT_ID, `ℹ️ Трекеров ждут проверки ссылки: ${waiting}.${NO_MONITOR_HINT}`, { parse_mode: "HTML" })
    .catch(() => {});
}
await bot.launch();
