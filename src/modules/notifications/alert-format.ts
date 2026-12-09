import type { PriceLevel } from "../filtering/price-priority.js";

export interface PreliminaryAlert {
  title: string;
  url: string;
  price: number;
  maxPrice: number;
  level: PriceLevel;
  d: number; // unrounded, percent below the limit
  trackerName: string;
  detectedAt: Date;
  position?: number;
  timeRaw?: string | null;
}

const LEVEL_LABEL: Record<PriceLevel, string> = {
  STANDARD: "STANDARD",
  INTERESTING: "INTERESTING",
  HOT: "🔥 HOT",
  SUPER_HOT: "🔥🔥 SUPER HOT",
};

/** Seller/marketplace text is untrusted: always escape for Telegram HTML. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const rub = (n: number) => `${n.toLocaleString("ru-RU").replace(/ /g, " ")} ₽`;

export function formatPreliminaryAlert(a: PreliminaryAlert, timeZone: string): string {
  const time = a.detectedAt.toLocaleTimeString("ru-RU", { timeZone, hour12: false });
  const pct = a.d.toFixed(1).replace(".", ",");
  const lines = [
    `<b>${LEVEL_LABEL[a.level]} · ${escapeHtml(a.title)}</b>`,
    `${rub(a.price)} / лимит ${rub(a.maxPrice)}`,
    a.d > 0 ? `Ниже лимита на ${pct}%` : "Цена равна лимиту",
    "",
    "⏳ AI-анализ не подключён (пилот). Состояние не проверено.",
    `Трекер: ${escapeHtml(a.trackerName)}`,
    `Обнаружено: ${time}${a.position ? ` · позиция ${a.position}` : ""}${a.timeRaw ? ` · на Avito: ${escapeHtml(a.timeRaw)}` : ""}`,
  ];
  return lines.join("\n");
}
