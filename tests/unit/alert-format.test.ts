import { describe, expect, it } from "vitest";
import { escapeHtml, formatPreliminaryAlert, rub } from "../../src/modules/notifications/alert-format.js";

describe("alert format", () => {
  it("escapes seller text", () => {
    expect(escapeHtml(`<b>x</b> & "y"`)).toBe(`&lt;b&gt;x&lt;/b&gt; &amp; "y"`);
  });

  it("formats rubles with plain spaces", () => {
    expect(rub(27490)).toBe("27 490 ₽");
  });

  it("renders level, price, limit, percent and time", () => {
    const text = formatPreliminaryAlert(
      {
        title: "iPhone <15> Pro",
        url: "https://www.avito.ru/x_1",
        price: 21000,
        maxPrice: 30000,
        level: "SUPER_HOT",
        d: 30,
        trackerName: "pilot",
        detectedAt: new Date("2026-12-06T16:30:01Z"),
        position: 27,
        timeRaw: "1 час назад",
      },
      "Europe/Moscow",
    );
    expect(text).toContain("SUPER HOT · iPhone &lt;15&gt; Pro");
    expect(text).toContain("21 000 ₽ / лимит 30 000 ₽");
    expect(text).toContain("Ниже лимита на 30,0%");
    expect(text).toContain("Обнаружено: 19:30:01 МСК · позиция 27 · на Avito: 1 час назад");
  });

  it("PC zone first, Moscow next to it", () => {
    const text = formatPreliminaryAlert(
      { title: "t", url: "u", price: 1, maxPrice: 2, level: "STANDARD", d: 50, trackerName: "p", detectedAt: new Date("2026-12-21T19:14:04Z") },
      "Europe/Berlin",
    );
    expect(text).toContain("Обнаружено: 20:14:04 (МСК 22:14:04)");
  });

  it("price equal to limit", () => {
    const text = formatPreliminaryAlert(
      { title: "t", url: "u", price: 30000, maxPrice: 30000, level: "STANDARD", d: 0, trackerName: "p", detectedAt: new Date() },
      "Europe/Moscow",
    );
    expect(text).toContain("Цена равна лимиту");
  });
});
