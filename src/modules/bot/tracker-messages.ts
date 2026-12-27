import { Markup } from "telegraf";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "telegraf/types";
import { detectCategory, type TrackerCategory } from "../../marketplaces/avito/category-detector.js";
import { escapeHtml, rub } from "../notifications/alert-format.js";

/** A message ready for bot.telegram.sendMessage / ctx.reply (HTML). */
export interface BotMessage {
  text: string;
  keyboard?: Markup.Markup<InlineKeyboardMarkup>;
}

interface TrackerInfo {
  id: string;
  name: string;
  maxPrice: number;
  searchUrl: string;
}

export const STATUS_LABEL: Record<string, string> = {
  DRAFT: "📝 ждёт ваших действий",
  VALIDATING: "🔎 проверка ссылки",
  BASELINE: "🧾 первый снимок",
  ACTIVE: "🟢 активен",
  PAUSED: "⏸ на паузе",
  ERROR: "⚠️ ошибка",
};
export const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;

const btn = {
  open: (t: TrackerInfo) => Markup.button.url("🔗 Открыть поиск", t.searchUrl),
  relink: (t: TrackerInfo) => Markup.button.callback("✏️ Другая ссылка", `tr:relink:${t.id}`),
  retry: (t: TrackerInfo) => Markup.button.callback("🔁 Проверить снова", `tr:retry:${t.id}`),
  force: (t: TrackerInfo) => Markup.button.callback("▶️ Запустить всё равно", `tr:force:${t.id}`),
  del: (t: TrackerInfo) => Markup.button.callback("🗑 Удалить", `tr:del:${t.id}`),
};

const title = (t: TrackerInfo) => `<b>${escapeHtml(t.name)}</b>`;

const CATEGORY_LABEL: Record<TrackerCategory, string | null> = { PHONES: "Телефоны", CARS: "Автомобили", LAPTOPS: "Ноутбуки", UNKNOWN: null };
/** no line when the category is not one we have a name for: the tracker works the same */
const categoryLine = (t: TrackerInfo) => {
  const label = CATEGORY_LABEL[detectCategory(t.searchUrl)];
  return label ? [`Категория: ${label}`] : [];
};

export const trackerMessages = {
  started: (t: TrackerInfo, count: number): BotMessage => ({
    text: [
      "✅ <b>Трекер успешно запущен</b>",
      "",
      `Товар: ${title(t)}`,
      ...categoryLine(t),
      `Лимит: ${rub(t.maxPrice)}`,
      `Объявлений при запуске: ${count}`,
      `Статус: ${STATUS_LABEL.ACTIVE}`,
      "",
      "Вы будете получать уведомления о новых подходящих объявлениях.",
    ].join("\n"),
    keyboard: Markup.inlineKeyboard([[btn.open(t)]]),
  }),

  empty: (t: TrackerInfo): BotMessage => ({
    text: [
      `🔍 ${title(t)}: по ссылке сейчас <b>нет объявлений</b>.`,
      "",
      "Ссылка рабочая, но фильтры, возможно, слишком строгие. Запуск приостановлен.",
      "",
      "Можно ослабить фильтры на Avito и прислать новую ссылку, или запустить как есть: тогда пришлю первое же появившееся объявление.",
    ].join("\n"),
    keyboard: Markup.inlineKeyboard([[btn.relink(t)], [btn.force(t)], [btn.open(t), btn.del(t)]]),
  }),

  notSearch: (t: TrackerInfo): BotMessage => ({
    text: [
      `❌ ${title(t)}: по ссылке открылась <b>не страница поиска</b>.`,
      "",
      "Откройте каталог Avito со списком объявлений и пришлите ссылку на него.",
    ].join("\n"),
    keyboard: Markup.inlineKeyboard([[btn.relink(t)], [btn.open(t), btn.del(t)]]),
  }),

  offSite: (t: TrackerInfo, host: string): BotMessage => ({
    text: `❌ ${title(t)}: ссылка уводит с Avito (${escapeHtml(host)}). Пришлите другую ссылку на поиск.`,
    keyboard: Markup.inlineKeyboard([[btn.relink(t)], [btn.del(t)]]),
  }),

  loadError: (t: TrackerInfo, reason: string): BotMessage => ({
    text: [
      `⚠️ ${title(t)}: техническая проблема, страница не загрузилась (${escapeHtml(reason)}).`,
      "",
      "Трекер не запущен. Проверьте Chrome на эмуляторе и интернет, затем нажмите «Проверить снова».",
    ].join("\n"),
    keyboard: Markup.inlineKeyboard([[btn.retry(t)], [btn.relink(t), btn.del(t)]]),
  }),

  parseError: (t: TrackerInfo): BotMessage => ({
    text: [
      `⚠️ ${title(t)}: выдача открылась, но объявления не читаются (возможно, Avito изменил вёрстку).`,
      "",
      "Трекер не запущен, ошибка записана в лог.",
    ].join("\n"),
    keyboard: Markup.inlineKeyboard([[btn.retry(t)], [btn.del(t)]]),
  }),

  /** listings are on the page, but none of the parsers knows their cards */
  unsupportedLayout: (t: TrackerInfo): BotMessage => ({
    text: [
      "❌ Не удалось распознать формат этого каталога Avito. Попробуйте отправить другую ссылку на поиск.",
      "",
      `Трекер ${title(t)} не запущен.`,
    ].join("\n"),
    keyboard: Markup.inlineKeyboard([[btn.relink(t)], [btn.open(t), btn.del(t)]]),
  }),

  /** listings are read, but their prices cannot be compared with the limit */
  unreadablePrices: (t: TrackerInfo): BotMessage => ({
    text: [
      `⚠️ ${title(t)}: объявления нашлись, но у большинства не удалось прочитать цену (например, она указана как «от …» или «в месяц»).`,
      "",
      "Сравнить такие цены с лимитом нельзя, поэтому трекер не запущен. Попробуйте другую ссылку на поиск.",
    ].join("\n"),
    keyboard: Markup.inlineKeyboard([[btn.relink(t)], [btn.retry(t)], [btn.open(t), btn.del(t)]]),
  }),

  /** an ACTIVE tracker failed several times in a row and was switched off */
  stopped: (t: TrackerInfo, reason: string): BotMessage => ({
    text: [`⚠️ ${title(t)}: мониторинг остановлен.`, `Причина: ${escapeHtml(reason)}`, "", "Объявления по нему больше не проверяются."].join("\n"),
    keyboard: Markup.inlineKeyboard([[btn.retry(t)], [btn.open(t), btn.del(t)]]),
  }),
};

/** Buttons of the tracker card in «Мои трекеры». */
export function trackerCardKeyboard(t: TrackerInfo & { status: string }) {
  const rows: InlineKeyboardButton[][] = [[btn.open(t)]];
  if (t.status === "PAUSED") rows.push([Markup.button.callback("▶️ Возобновить", `tr:resume:${t.id}`)]);
  else if (t.status === "DRAFT" || t.status === "ERROR") rows.push([btn.retry(t), btn.relink(t)]);
  else rows.push([Markup.button.callback("⏸ Пауза", `tr:pause:${t.id}`)]);
  if (t.status !== "DRAFT" && t.status !== "ERROR") rows.push([btn.relink(t)]);
  rows.push([btn.del(t)], [Markup.button.callback("⬅️ К списку", "tr:list")]);
  return Markup.inlineKeyboard(rows);
}
