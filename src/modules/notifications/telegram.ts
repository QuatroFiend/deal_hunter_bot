import { Markup, Telegraf } from "telegraf";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { registerMainMenu, type MainMenuOptions } from "../bot/main-menu.js";
import type { BotMessage } from "../bot/tracker-messages.js";

export interface PilotCommands {
  status: () => string | Promise<string>;
  pause: () => string;
  resume: () => string;
}

/** Bot that talks to exactly one Telegram user (private chat); everyone else is ignored. */
export function createOwnerBot(token: string, ownerId: string) {
  const bot = new Telegraf(token);
  bot.use(async (ctx, next) => {
    if (String(ctx.from?.id) !== ownerId || ctx.chat?.type !== "private") return;
    await next();
  });
  return bot;
}

export interface MenuSetup extends MainMenuOptions {
  prisma: PrismaClient;
}

export function createPilotBot(token: string, ownerId: string, commands: PilotCommands, menu?: MenuSetup) {
  const bot = createOwnerBot(token, ownerId);
  bot.command("status", async (ctx) => ctx.reply(await commands.status()));
  bot.command("pause", (ctx) => ctx.reply(commands.pause()));
  bot.command("resume", (ctx) => ctx.reply(commands.resume()));
  bot.command("help", (ctx) =>
    ctx.reply("Пилот Deal Hunter.\n/menu — главное меню\n/status — состояние\n/pause — пауза\n/resume — продолжить (после капчи тоже)"),
  );
  if (menu) registerMainMenu(bot, menu.prisma, menu);
  else bot.command("start", (ctx) => ctx.reply("Пилот Deal Hunter. /help — команды."));

  const send = (text: string, url?: string) =>
    bot.telegram.sendMessage(ownerId, text, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(url ? Markup.inlineKeyboard([Markup.button.url("Открыть на Avito", url)]) : {}),
    });

  const notify = (m: BotMessage) =>
    bot.telegram.sendMessage(ownerId, m.text, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(m.keyboard ?? {}) });

  return { bot, send, notify };
}
