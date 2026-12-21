import { Markup, type Context, type Telegraf } from "telegraf";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { escapeHtml, rub } from "../notifications/alert-format.js";
import { newTrackerKey, parseAvitoSearchUrl, parseMaxPrice, suggestTrackerName } from "../trackers/tracker-input.js";

export const MENU = {
  add: "➕ Добавить товар",
  list: "📋 Мои трекеры",
  stats: "📊 Статистика",
  settings: "⚙️ Настройки",
} as const;

export const mainMenuKeyboard = () =>
  Markup.keyboard([
    [MENU.add, MENU.list],
    [MENU.stats, MENU.settings],
  ])
    .resize()
    .persistent();

const STATUS_LABEL: Record<string, string> = {
  DRAFT: "📝 черновик",
  STARTING: "⏳ ждёт запуска",
  ACTIVE: "🟢 активен",
  PAUSED: "⏸ на паузе",
  RECONNECTING: "🔄 переподключение",
  BLOCKED: "⛔ проверка Avito",
  ERROR: "⚠️ ошибка",
};
const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;

/** Add-tracker dialog, one per chat; lives in memory (a restart simply forgets an unfinished dialog). */
type Draft =
  | { step: "url" }
  | { step: "price"; url: string }
  | { step: "name"; url: string; maxPrice: number; suggested: string };

export interface MainMenuOptions {
  displayTz: string;
  intervalSec?: number;
}

const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
const cancelKb = Markup.inlineKeyboard([Markup.button.callback("✖️ Отмена", "add:cancel")]);

export function registerMainMenu(bot: Telegraf, prisma: PrismaClient, opts: MainMenuOptions) {
  const drafts = new Map<number, Draft>();
  const chatOf = (ctx: Context) => ctx.chat!.id;

  const showMenu = (ctx: Context, text = "Главное меню. Выберите действие:") => ctx.reply(text, mainMenuKeyboard());

  bot.command(["start", "menu"], (ctx) => {
    drafts.delete(chatOf(ctx));
    return showMenu(ctx, "👋 Deal Hunter следит за поиском на Avito и присылает новые объявления дешевле вашего лимита.\n\nВыберите действие:");
  });
  bot.command("cancel", (ctx) => {
    const had = drafts.delete(chatOf(ctx));
    return showMenu(ctx, had ? "Отменено." : "Нечего отменять.");
  });

  // ---------- ➕ add tracker ----------
  bot.hears(MENU.add, (ctx) => {
    drafts.set(chatOf(ctx), { step: "url" });
    return ctx.reply(
      [
        "<b>Шаг 1 из 3. Ссылка на поиск</b>",
        "",
        "Откройте Avito, настройте поиск (категория, город, фильтры) и пришлите ссылку на страницу с результатами.",
        "",
        "Сортировку «по дате» я включу сам.",
      ].join("\n"),
      { ...html, ...cancelKb },
    );
  });

  bot.action("add:cancel", async (ctx) => {
    drafts.delete(chatOf(ctx));
    await ctx.answerCbQuery("Отменено");
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    return showMenu(ctx, "Добавление отменено.");
  });

  bot.action("add:keepname", async (ctx) => {
    await ctx.answerCbQuery();
    const d = drafts.get(chatOf(ctx));
    if (d?.step !== "name") return;
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    return saveTracker(ctx, d.url, d.maxPrice, d.suggested);
  });

  async function saveTracker(ctx: Context, searchUrl: string, maxPrice: number, name: string) {
    drafts.delete(chatOf(ctx));
    const dup = await prisma.tracker.findFirst({ where: { searchUrl, status: { not: "DELETED" } } });
    if (dup) return showMenu(ctx, `Такой поиск уже отслеживается: «${dup.name}». Новый трекер не создан.`);
    const t = await prisma.tracker.create({ data: { key: newTrackerKey(), name, searchUrl, maxPrice, status: "STARTING" } });
    await ctx.reply(
      [
        "✅ <b>Трекер создан</b>",
        "",
        `<b>${escapeHtml(t.name)}</b>`,
        `Лимит: ${rub(t.maxPrice)}`,
        `Статус: ${statusLabel(t.status)}`,
        "",
        "При первом проходе я запомню текущие объявления, а уведомлять буду только о новых.",
      ].join("\n"),
      { ...html, ...Markup.inlineKeyboard([[Markup.button.url("Открыть поиск", t.searchUrl)], [Markup.button.callback("📋 Мои трекеры", "tr:list")]]) },
    );
    return showMenu(ctx);
  }

  // ---------- 📋 trackers ----------
  async function trackerList() {
    const trackers = await prisma.tracker.findMany({ where: { status: { not: "DELETED" } }, orderBy: { createdAt: "asc" } });
    if (trackers.length === 0) {
      return { text: "У вас пока нет трекеров. Нажмите «➕ Добавить товар».", kb: Markup.inlineKeyboard([]) };
    }
    const text = ["<b>Мои трекеры</b>", "", ...trackers.map((t, i) => `${i + 1}. ${escapeHtml(t.name)}\n    ${rub(t.maxPrice)} · ${statusLabel(t.status)}`)].join("\n");
    const kb = Markup.inlineKeyboard(trackers.map((t, i) => [Markup.button.callback(`${i + 1}. ${t.name}`.slice(0, 60), `tr:open:${t.id}`)]));
    return { text, kb };
  }

  bot.hears(MENU.list, async (ctx) => {
    drafts.delete(chatOf(ctx));
    const { text, kb } = await trackerList();
    return ctx.reply(text, { ...html, ...kb });
  });

  bot.action("tr:list", async (ctx) => {
    await ctx.answerCbQuery();
    const { text, kb } = await trackerList();
    return ctx.editMessageText(text, { ...html, ...kb }).catch(() => ctx.reply(text, { ...html, ...kb }));
  });

  async function trackerCard(id: string) {
    const t = await prisma.tracker.findUnique({ where: { id }, include: { _count: { select: { matches: true } } } });
    if (!t || t.status === "DELETED") return null;
    const alerted = await prisma.trackerMatch.count({ where: { trackerId: id, processingStatus: "ALERTED" } });
    const text = [
      `<b>${escapeHtml(t.name)}</b>`,
      "",
      `Лимит: ${rub(t.maxPrice)}`,
      `Статус: ${statusLabel(t.status)}`,
      `Создан: ${t.createdAt.toLocaleString("ru-RU", { timeZone: opts.displayTz })}`,
      `Baseline: ${t.baselineAt ? t.baselineAt.toLocaleString("ru-RU", { timeZone: opts.displayTz }) : "ещё нет"}`,
      `Объявлений найдено: ${t._count.matches}, уведомлений: ${alerted}`,
    ].join("\n");
    const toggle =
      t.status === "PAUSED"
        ? Markup.button.callback("▶️ Возобновить", `tr:resume:${t.id}`)
        : Markup.button.callback("⏸ Пауза", `tr:pause:${t.id}`);
    const kb = Markup.inlineKeyboard([
      [Markup.button.url("🔗 Открыть поиск", t.searchUrl)],
      [toggle, Markup.button.callback("🗑 Удалить", `tr:del:${t.id}`)],
      [Markup.button.callback("⬅️ К списку", "tr:list")],
    ]);
    return { text, kb };
  }

  const editCard = async (ctx: Context, id: string, toast = "") => {
    await ctx.answerCbQuery(toast);
    const card = await trackerCard(id);
    if (!card) return ctx.editMessageText("Трекер не найден (возможно, уже удалён).", Markup.inlineKeyboard([[Markup.button.callback("⬅️ К списку", "tr:list")]]));
    return ctx.editMessageText(card.text, { ...html, ...card.kb });
  };

  bot.action(/^tr:open:(.+)$/, (ctx) => editCard(ctx, ctx.match[1]));

  bot.action(/^tr:(pause|resume):(.+)$/, async (ctx) => {
    const [, op, id] = ctx.match;
    const t = await prisma.tracker.findUnique({ where: { id } });
    if (t && t.status !== "DELETED") {
      // resume without a baseline yet -> back to STARTING
      const status = op === "pause" ? "PAUSED" : t.baselineAt ? "ACTIVE" : "STARTING";
      await prisma.tracker.update({ where: { id }, data: { status } });
    }
    return editCard(ctx, id, op === "pause" ? "Поставлен на паузу" : "Возобновлён");
  });

  bot.action(/^tr:del:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const id = ctx.match[1];
    const t = await prisma.tracker.findUnique({ where: { id } });
    if (!t || t.status === "DELETED") return editCard(ctx, id);
    return ctx.editMessageText(`Удалить трекер «${escapeHtml(t.name)}»?`, {
      ...html,
      ...Markup.inlineKeyboard([[Markup.button.callback("🗑 Да, удалить", `tr:delok:${id}`), Markup.button.callback("Нет", `tr:open:${id}`)]]),
    });
  });

  bot.action(/^tr:delok:(.+)$/, async (ctx) => {
    // soft delete: history (matches) stays in the DB
    await prisma.tracker.updateMany({ where: { id: ctx.match[1] }, data: { status: "DELETED" } });
    await ctx.answerCbQuery("Удалён");
    const { text, kb } = await trackerList();
    return ctx.editMessageText(text, { ...html, ...kb });
  });

  // ---------- 📊 stats ----------
  bot.hears(MENU.stats, async (ctx) => {
    drafts.delete(chatOf(ctx));
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const [byStatus, listings, found24, alerted24, alertedAll] = await Promise.all([
      prisma.tracker.groupBy({ by: ["status"], where: { status: { not: "DELETED" } }, _count: true }),
      prisma.listing.count(),
      prisma.trackerMatch.count({ where: { firstSeenAt: { gte: since }, baselineFlag: false } }),
      prisma.trackerMatch.count({ where: { firstSeenAt: { gte: since }, processingStatus: "ALERTED" } }),
      prisma.trackerMatch.count({ where: { processingStatus: "ALERTED" } }),
    ]);
    const total = byStatus.reduce((s, g) => s + g._count, 0);
    const parts = byStatus.map((g) => `${statusLabel(g.status)}: ${g._count}`).join(", ");
    return ctx.reply(
      [
        "<b>📊 Статистика</b>",
        "",
        `Трекеров: ${total}${parts ? ` (${parts})` : ""}`,
        `Объявлений в базе: ${listings}`,
        "",
        "<b>За 24 часа</b>",
        `Новых объявлений: ${found24}`,
        `Уведомлений: ${alerted24}`,
        "",
        `Уведомлений за всё время: ${alertedAll}`,
      ].join("\n"),
      html,
    );
  });

  // ---------- ⚙️ settings ----------
  bot.hears(MENU.settings, (ctx) => {
    drafts.delete(chatOf(ctx));
    return ctx.reply(
      [
        "<b>⚙️ Настройки</b>",
        "",
        `Часовой пояс: ${escapeHtml(opts.displayTz)}`,
        `Интервал проверки: ${opts.intervalSec ? `${opts.intervalSec} с` : "задаётся в мониторе (PILOT_INTERVAL_SEC)"}`,
        "",
        "Изменение настроек из чата появится позже.",
      ].join("\n"),
      html,
    );
  });

  // ---------- dialog input (must stay the last text handler) ----------
  bot.on("text", async (ctx, next) => {
    const text = ctx.message.text.trim();
    const d = drafts.get(chatOf(ctx));
    if (text.startsWith("/")) return next();
    if (!d) {
      // a link sent without pressing the button: start the dialog right away
      if (/avito\.ru/i.test(text)) drafts.set(chatOf(ctx), { step: "url" });
      else return showMenu(ctx, "Не понял. Воспользуйтесь кнопками меню.");
    }
    const draft = drafts.get(chatOf(ctx))!;

    if (draft.step === "url") {
      const r = parseAvitoSearchUrl(text);
      if (!r.ok) return ctx.reply(r.error, cancelKb);
      drafts.set(chatOf(ctx), { step: "price", url: r.value });
      return ctx.reply(
        ["<b>Шаг 2 из 3. Максимальная цена</b>", "", "Объявления дороже этой цены присылать не буду. Например: <code>30000</code> или <code>30к</code>."].join("\n"),
        { ...html, ...cancelKb },
      );
    }

    if (draft.step === "price") {
      const r = parseMaxPrice(text);
      if (!r.ok) return ctx.reply(r.error, cancelKb);
      const suggested = suggestTrackerName(draft.url, r.value);
      drafts.set(chatOf(ctx), { step: "name", url: draft.url, maxPrice: r.value, suggested });
      return ctx.reply(
        ["<b>Шаг 3 из 3. Название</b>", "", `Предлагаю: <b>${escapeHtml(suggested)}</b>`, "", "Нажмите кнопку или пришлите своё название."].join("\n"),
        {
          ...html,
          ...Markup.inlineKeyboard([[Markup.button.callback("👍 Оставить так", "add:keepname")], [Markup.button.callback("✖️ Отмена", "add:cancel")]]),
        },
      );
    }

    const name = text.replace(/\s+/g, " ").slice(0, 100);
    if (!name) return ctx.reply("Название не может быть пустым.", cancelKb);
    return saveTracker(ctx, draft.url, draft.maxPrice, name);
  });
}
