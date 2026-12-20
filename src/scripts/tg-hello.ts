import { Markup, Telegraf } from "telegraf";
import { botEnv } from "../config/env.js";
import { pricePriority } from "../modules/filtering/price-priority.js";
import { formatPreliminaryAlert } from "../modules/notifications/alert-format.js";

const env = botEnv();
const bot = new Telegraf(env.BOT_TOKEN);

async function sendTestAlert(chatId: string) {
  const maxPrice = 30000;
  const price = 20000;
  const prio = pricePriority(maxPrice, price)!;
  const text = formatPreliminaryAlert(
    {
      title: "ТЕСТ · iPhone 15 Pro, 128 ГБ",
      url: "https://www.avito.ru/",
      price,
      maxPrice,
      level: prio.level,
      d: prio.d,
      trackerName: "iPhone 15 Pro до 30 000 ₽ (пилот)",
      detectedAt: new Date(),
      position: 1,
      timeRaw: "1 минуту назад",
    },
    env.DISPLAY_TZ,
  );
  const msg = await bot.telegram.sendMessage(chatId, text, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...Markup.inlineKeyboard([Markup.button.url("Открыть на Avito", "https://www.avito.ru/")]),
  });
  console.log(`Test alert sent: chat_id=${msg.chat.id} message_id=${msg.message_id}`);
}

async function waitForFirstMessage(reason = "TELEGRAM_CHAT_ID is not set.") {
  console.log(reason);
  console.log("Send any message to your bot in Telegram (e.g. /start). Ctrl+C to exit.");
  bot.on("message", async (ctx) => {
    const id = ctx.from?.id;
    if (!id || ctx.chat.type !== "private") return;
    console.log(`\nYour Telegram ID: ${id}  (@${ctx.from.username ?? "no username"})`);
    console.log(`Add to .env:  TELEGRAM_CHAT_ID=${id}`);
    console.log("Then run  npm run tg:hello  again to receive a test alert.");
    await ctx.reply(`Ваш Telegram ID: ${id}\nДобавьте его в .env как TELEGRAM_CHAT_ID и запустите скрипт ещё раз.`);
    bot.stop("id received");
  });
  await bot.launch();
}

async function main() {
  console.log(`Bot: @${(await bot.telegram.getMe()).username}`);
  if (!env.TELEGRAM_CHAT_ID) return waitForFirstMessage();
  try {
    await sendTestAlert(env.TELEGRAM_CHAT_ID);
  } catch (err) {
    if (!/chat not found/i.test(String((err as Error)?.message))) throw err;
    // wrong id in .env, or the owner never pressed /start: ask for a message and print the real id
    await waitForFirstMessage(`TELEGRAM_CHAT_ID=${env.TELEGRAM_CHAT_ID} is wrong ("chat not found") — this bot has never talked to that id.`);
  }
}

main().catch((err) => {
  console.error("Telegram error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
