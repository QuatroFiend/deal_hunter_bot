import { Markup, Telegraf } from "telegraf";

export interface PilotCommands {
  status: () => string;
  pause: () => string;
  resume: () => string;
}

/** Bot that talks to exactly one Telegram user; everyone else is ignored. */
export function createPilotBot(token: string, ownerId: string, commands: PilotCommands) {
  const bot = new Telegraf(token);
  bot.use(async (ctx, next) => {
    if (String(ctx.from?.id) !== ownerId || ctx.chat?.type !== "private") return;
    await next();
  });
  bot.command("status", (ctx) => ctx.reply(commands.status()));
  bot.command("pause", (ctx) => ctx.reply(commands.pause()));
  bot.command("resume", (ctx) => ctx.reply(commands.resume()));
  bot.command(["start", "help"], (ctx) =>
    ctx.reply("Пилот Deal Hunter.\n/status — состояние\n/pause — пауза\n/resume — продолжить (после капчи тоже)"),
  );

  const send = (text: string, url?: string) =>
    bot.telegram.sendMessage(ownerId, text, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(url ? Markup.inlineKeyboard([Markup.button.url("Открыть на Avito", url)]) : {}),
    });

  return { bot, send };
}
