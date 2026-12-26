import { Markup, type Context, type Telegraf } from "telegraf";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { detectCategory } from "../../marketplaces/avito/category-detector.js";
import { escapeHtml, rub } from "../notifications/alert-format.js";
import { newTrackerKey, parseAvitoSearchUrl, parseMaxPrice, priceLimitFromUrl, suggestTrackerName } from "../trackers/tracker-input.js";
import { statusToStart } from "../trackers/tracker-status.js";
import { statusLabel, trackerCardKeyboard, UNSUPPORTED_CATEGORY } from "./tracker-messages.js";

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

/** Dialog per chat; lives in memory (a restart simply forgets an unfinished dialog, saved trackers stay in the DB). */
type Draft =
  | { step: "url" }
  | { step: "price"; url: string; fromFilter: number | null }
  | { step: "name"; url: string; maxPrice: number; suggested: string }
  | { step: "relink"; trackerId: string }
  | { step: "relinkprice"; trackerId: string; url: string; fromFilter: number };

export interface MainMenuOptions {
  displayTz: string;
  intervalSec?: number;
  /**
   * Called after a tracker was queued for checking (new, retry, resume, new link).
   * Returns a note for the user when the check cannot start now; absent = no monitor in this process.
   */
  onTrackersChanged?: () => string | undefined;
}

const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
const cancelKb = Markup.inlineKeyboard([Markup.button.callback("✖️ Отмена", "add:cancel")]);

/** menu-only process (npm run bot): nobody opens links, say so plainly */
export const NO_MONITOR_HINT = [
  "",
  "⚠️ Сейчас запущен только бот без мониторинга (<code>npm run bot</code>), поэтому открыть ссылку некому.",
  "Остановите его (Ctrl+C) и запустите <code>npm run android:monitor</code>: в нём то же меню, и проверка начнётся сразу.",
].join("\n");

const LINK_HELP = [
  "1. Откройте Avito.",
  "2. Выберите интересующий товар.",
  "3. Установите необходимые фильтры: цену, регион, модель и характеристики.",
  "4. Скопируйте ссылку на поисковую выдачу и отправьте её в этот чат.",
].join("\n");

export function registerMainMenu(bot: Telegraf, prisma: PrismaClient, opts: MainMenuOptions) {
  const drafts = new Map<number, Draft>();
  const chatOf = (ctx: Context) => ctx.chat!.id;

  const showMenu = (ctx: Context, text = "Главное меню. Выберите действие:") => ctx.reply(text, mainMenuKeyboard());

  /** tells the monitor; the returned line goes into the reply */
  const queued = () =>
    opts.onTrackersChanged
      ? (opts.onTrackersChanged() ?? "Обычно это занимает до минуты, результат пришлю сюда.")
      : NO_MONITOR_HINT;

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
    return ctx.reply(["<b>Добавление товара</b>", "", LINK_HELP, "", "Сортировку «по дате» я включу сам."].join("\n"), { ...html, ...cancelKb });
  });

  bot.action("add:cancel", async (ctx) => {
    drafts.delete(chatOf(ctx));
    await ctx.answerCbQuery("Отменено");
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    return showMenu(ctx, "Отменено.");
  });

  bot.action("add:pricefilter", async (ctx) => {
    await ctx.answerCbQuery();
    const d = drafts.get(chatOf(ctx));
    if (d?.step !== "price" || !d.fromFilter) return;
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    return askName(ctx, d.url, d.fromFilter);
  });

  bot.action("add:keepname", async (ctx) => {
    await ctx.answerCbQuery();
    const d = drafts.get(chatOf(ctx));
    if (d?.step !== "name") return;
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    return saveTracker(ctx, d.url, d.maxPrice, d.suggested);
  });

  function askPrice(ctx: Context, url: string) {
    const fromFilter = priceLimitFromUrl(url);
    drafts.set(chatOf(ctx), { step: "price", url, fromFilter });
    const rows = [[Markup.button.callback("✖️ Отмена", "add:cancel")]];
    if (fromFilter) rows.unshift([Markup.button.callback(`👍 ${rub(fromFilter)} (из фильтра Avito)`, "add:pricefilter")]);
    return ctx.reply(
      [
        "<b>Максимальная цена</b>",
        "",
        "Уведомлять буду только об объявлениях не дороже этой цены. Например: <code>30000</code> или <code>30к</code>.",
      ].join("\n"),
      { ...html, ...Markup.inlineKeyboard(rows) },
    );
  }

  function askName(ctx: Context, url: string, maxPrice: number) {
    const suggested = suggestTrackerName(url, maxPrice);
    drafts.set(chatOf(ctx), { step: "name", url, maxPrice, suggested });
    return ctx.reply(["<b>Название</b>", "", `Предлагаю: <b>${escapeHtml(suggested)}</b>`, "", "Нажмите кнопку или пришлите своё название."].join("\n"), {
      ...html,
      ...Markup.inlineKeyboard([[Markup.button.callback("👍 Оставить так", "add:keepname")], [Markup.button.callback("✖️ Отмена", "add:cancel")]]),
    });
  }

  async function findDuplicate(searchUrl: string, exceptId?: string) {
    return prisma.tracker.findFirst({ where: { searchUrl, status: { not: "DELETED" }, ...(exceptId ? { id: { not: exceptId } } : {}) } });
  }

  async function saveTracker(ctx: Context, searchUrl: string, maxPrice: number, name: string) {
    drafts.delete(chatOf(ctx));
    const dup = await findDuplicate(searchUrl);
    if (dup) return showMenu(ctx, `Такой поиск уже отслеживается: «${dup.name}». Новый трекер не создан.`);
    // stored before any check: a restart does not lose it, the monitor picks VALIDATING rows up
    const t = await prisma.tracker.create({ data: { key: newTrackerKey(), name, searchUrl, maxPrice, status: "VALIDATING", category: detectCategory(searchUrl) } });
    await ctx.reply(
      [
        `🔎 <b>${escapeHtml(t.name)}</b> сохранён, лимит ${rub(t.maxPrice)}.`,
        "",
        "Проверяю ссылку: открою поиск и запомню объявления, которые уже есть (о них уведомлять не буду).",
        queued(),
      ].join("\n"),
      html,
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
    const fmt = (d: Date) => d.toLocaleString("ru-RU", { timeZone: opts.displayTz });
    const text = [
      `<b>${escapeHtml(t.name)}</b>`,
      "",
      `Лимит: ${rub(t.maxPrice)}`,
      `Статус: ${statusLabel(t.status)}`,
      `Создан: ${fmt(t.createdAt)}`,
      `Baseline: ${t.baselineAt ? fmt(t.baselineAt) : "ещё нет"}`,
      `Объявлений найдено: ${t._count.matches}, уведомлений: ${alerted}`,
      ...(!opts.onTrackersChanged && (t.status === "VALIDATING" || t.status === "BASELINE") ? [NO_MONITOR_HINT] : []),
    ].join("\n");
    return { text, kb: trackerCardKeyboard(t) };
  }

  const editCard = async (ctx: Context, id: string, toast = "") => {
    await ctx.answerCbQuery(toast).catch(() => {});
    const card = await trackerCard(id);
    if (!card) return ctx.editMessageText("Трекер не найден (возможно, уже удалён).", Markup.inlineKeyboard([[Markup.button.callback("⬅️ К списку", "tr:list")]]));
    // buttons under a notification from the monitor: answer with a new message, keep the notification
    if (!ctx.callbackQuery || !("data" in ctx.callbackQuery) || !/^tr:(open|pause|resume|del)/.test(ctx.callbackQuery.data)) {
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      return ctx.reply(card.text, { ...html, ...card.kb });
    }
    return ctx.editMessageText(card.text, { ...html, ...card.kb }).catch(() => ctx.reply(card.text, { ...html, ...card.kb }));
  };

  bot.action(/^tr:open:(.+)$/, (ctx) => editCard(ctx, ctx.match[1]));

  bot.action(/^tr:(pause|resume):(.+)$/, async (ctx) => {
    const [, op, id] = ctx.match;
    const t = await prisma.tracker.findUnique({ where: { id } });
    if (t && t.status !== "DELETED") {
      await prisma.tracker.update({ where: { id }, data: { status: op === "pause" ? "PAUSED" : statusToStart(t) } });
      if (op === "resume") opts.onTrackersChanged?.();
    }
    return editCard(ctx, id, op === "pause" ? "Поставлен на паузу" : "Возобновлён");
  });

  /** retry after an error / empty page: check again (or keep monitoring if a baseline exists) */
  bot.action(/^tr:retry:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const t = await prisma.tracker.findUnique({ where: { id } });
    if (!t || t.status === "DELETED") return editCard(ctx, id);
    await prisma.tracker.update({ where: { id }, data: { status: statusToStart(t) } });
    await ctx.answerCbQuery("Проверяю снова");
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    return ctx.reply(`🔁 «${escapeHtml(t.name)}»: проверяю снова. ${queued()}`, html);
  });

  /** empty results: the user wants it anyway -> baseline of 0 ids, the first listing will be alerted */
  bot.action(/^tr:force:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const r = await prisma.tracker.updateMany({ where: { id, status: "DRAFT" }, data: { status: "BASELINE" } });
    await ctx.answerCbQuery(r.count ? "Запускаю" : "Уже не актуально");
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    if (!r.count) return editCard(ctx, id);
    return ctx.reply(`▶️ Запускаю трекер с пустой выдачей. ${queued()}`, html);
  });

  bot.action(/^tr:relink:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    await ctx.answerCbQuery();
    const t = await prisma.tracker.findUnique({ where: { id } });
    if (!t || t.status === "DELETED") return editCard(ctx, id);
    drafts.set(chatOf(ctx), { step: "relink", trackerId: id });
    return ctx.reply([`<b>Новая ссылка для «${escapeHtml(t.name)}»</b>`, "", LINK_HELP].join("\n"), { ...html, ...cancelKb });
  });

  /** saves the new link (and limit) and only then queues the check */
  async function applyRelink(ctx: Context, id: string, searchUrl: string, maxPrice: number | null) {
    const old = await prisma.tracker.findUnique({ where: { id } });
    if (!old || old.status === "DELETED") return showMenu(ctx, "Трекер не найден (возможно, уже удалён).");
    const data: { searchUrl: string; category: string; catalogLayout: string; baselineAt: null; status: string; maxPrice?: number; name?: string } = {
      searchUrl,
      category: detectCategory(searchUrl),
      catalogLayout: "UNKNOWN", // another search: determined again from its page
      baselineAt: null,
      status: "VALIDATING",
    };
    if (maxPrice !== null && maxPrice !== old.maxPrice) {
      data.maxPrice = maxPrice;
      // keep a name like "Apple до 50 000 ₽" in step with the limit
      if (old.name.includes(rub(old.maxPrice))) data.name = old.name.replace(rub(old.maxPrice), rub(maxPrice));
    }
    const t = await prisma.tracker.update({ where: { id }, data });
    await ctx.reply(`🔎 Ссылка для «${escapeHtml(t.name)}» обновлена, лимит ${rub(t.maxPrice)}. Проверяю её. ${queued()}`, html);
    return showMenu(ctx);
  }

  bot.action(/^rl:(filter|keep)$/, async (ctx) => {
    const d = drafts.get(chatOf(ctx));
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    if (d?.step !== "relinkprice") return ctx.answerCbQuery("Уже не актуально");
    await ctx.answerCbQuery();
    drafts.delete(chatOf(ctx));
    return applyRelink(ctx, d.trackerId, d.url, ctx.match[1] === "filter" ? d.fromFilter : null);
  });

  bot.action(/^tr:limit:(.+):(\d+)$/, async (ctx) => {
    const [, id, raw] = ctx.match;
    const maxPrice = Number(raw);
    const t = await prisma.tracker.findUnique({ where: { id } });
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    if (!t || t.status === "DELETED") return ctx.answerCbQuery("Трекер не найден");
    // keep a name like "Apple до 50 000 ₽" in step with the limit
    const name = t.name.includes(rub(t.maxPrice)) ? t.name.replace(rub(t.maxPrice), rub(maxPrice)) : t.name;
    await prisma.tracker.update({ where: { id }, data: { maxPrice, name } });
    await ctx.answerCbQuery("Лимит обновлён");
    return ctx.reply(`Лимит «${escapeHtml(name)}»: ${rub(maxPrice)}.`, html);
  });

  bot.action("tr:noop", async (ctx) => {
    await ctx.answerCbQuery("Оставил как есть");
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  });

  bot.action(/^tr:del:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const id = ctx.match[1];
    const t = await prisma.tracker.findUnique({ where: { id } });
    if (!t || t.status === "DELETED") return editCard(ctx, id);
    const confirm = {
      ...html,
      ...Markup.inlineKeyboard([[Markup.button.callback("🗑 Да, удалить", `tr:delok:${id}`), Markup.button.callback("Нет", `tr:open:${id}`)]]),
    };
    const text = `Удалить трекер «${escapeHtml(t.name)}»?`;
    return ctx.editMessageText(text, confirm).catch(() => ctx.reply(text, confirm));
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
        `Интервал проверки: ${opts.intervalSec ? `${opts.intervalSec} с` : "задаётся в мониторе (MONITOR_CYCLE_SEC)"}`,
        "",
        "Изменение настроек из чата появится позже.",
      ].join("\n"),
      html,
    );
  });

  // ---------- dialog input (must stay the last text handler) ----------
  bot.on("text", async (ctx, next) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return next();
    let draft = drafts.get(chatOf(ctx));
    if (!draft) {
      // a link sent without pressing the button: start the dialog right away
      if (!/avito\.ru/i.test(text)) return showMenu(ctx, "Не понял. Воспользуйтесь кнопками меню.");
      draft = { step: "url" };
    }

    if (draft.step === "url" || draft.step === "relink") {
      const r = parseAvitoSearchUrl(text);
      if (!r.ok) return ctx.reply(r.error, cancelKb);
      if (detectCategory(r.value) === "UNKNOWN") {
        drafts.set(chatOf(ctx), draft); // nothing is saved, the dialog waits for another link
        return ctx.reply(UNSUPPORTED_CATEGORY, cancelKb);
      }
      if (draft.step === "url") return askPrice(ctx, r.value);

      const id = draft.trackerId;
      const dup = await findDuplicate(r.value, id);
      if (dup) {
        drafts.delete(chatOf(ctx));
        return showMenu(ctx, `Этот поиск уже отслеживается трекером «${dup.name}». Ссылка не изменена.`);
      }
      const t = await prisma.tracker.findUnique({ where: { id } });
      if (!t || t.status === "DELETED") {
        drafts.delete(chatOf(ctx));
        return showMenu(ctx, "Трекер не найден (возможно, уже удалён).");
      }
      // the new search may have another price filter: ask BEFORE saving, the check starts only after the answer
      const fromFilter = priceLimitFromUrl(r.value);
      if (fromFilter && fromFilter !== t.maxPrice) {
        drafts.set(chatOf(ctx), { step: "relinkprice", trackerId: id, url: r.value, fromFilter });
        return ctx.reply(
          [
            `В новой ссылке фильтр цены до ${rub(fromFilter)}, а лимит трекера ${rub(t.maxPrice)}.`,
            "",
            "Какой лимит оставить? Можно нажать кнопку или написать свою цену. Проверку ссылки начну после ответа.",
          ].join("\n"),
          {
            ...html,
            ...Markup.inlineKeyboard([
              [Markup.button.callback(`👍 ${rub(fromFilter)} (из фильтра Avito)`, "rl:filter")],
              [Markup.button.callback(`Оставить ${rub(t.maxPrice)}`, "rl:keep")],
              [Markup.button.callback("✖️ Отмена", "add:cancel")],
            ]),
          },
        );
      }
      drafts.delete(chatOf(ctx));
      return applyRelink(ctx, id, r.value, null);
    }

    if (draft.step === "relinkprice") {
      const r = parseMaxPrice(text);
      if (!r.ok) return ctx.reply(r.error, cancelKb);
      drafts.delete(chatOf(ctx));
      return applyRelink(ctx, draft.trackerId, draft.url, r.value);
    }

    if (draft.step === "price") {
      const r = parseMaxPrice(text);
      if (!r.ok) return ctx.reply(r.error, cancelKb);
      return askName(ctx, draft.url, r.value);
    }

    const name = text.replace(/\s+/g, " ").slice(0, 100);
    if (!name) return ctx.reply("Название не может быть пустым.", cancelKb);
    return saveTracker(ctx, draft.url, draft.maxPrice, name);
  });
}
