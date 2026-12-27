import { Telegram } from "telegraf";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { registerMainMenu } from "../../src/modules/bot/main-menu.js";
import { createOwnerBot } from "../../src/modules/notifications/telegram.js";
import { clearTestDatabase, openTestDatabase } from "../helpers/test-db.js";

/** The menu dialog with a stubbed Telegram API: nothing leaves the process. */
let prisma: PrismaClient | null = null;
let skipReason = "";
beforeAll(async () => {
  const db = await openTestDatabase("_bot");
  prisma = db.prisma;
  skipReason = db.reason;
}, 120_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await prisma?.$disconnect();
});

const PHONES = "https://www.avito.ru/moskva/telefony/mobilnye_telefony/apple?f=ABC";
const CARS = "https://www.avito.ru/vladimirskaya_oblast/avtomobili/chevrolet/lacetti-ASgB?f=XYZ";
const LAPTOPS = "https://www.avito.ru/moskva/noutbuki/apple?f=LAP";
const TABLETS = "https://www.avito.ru/kazan/planshety_i_elektronnye_knigi/planshety?f=TAB";

function chat(db: PrismaClient) {
  const bot = createOwnerBot("1:test", "7");
  const replies: string[] = [];
  let queued = 0;
  bot.botInfo = { id: 1, is_bot: true, first_name: "t", username: "t" } as never;
  // on the prototype: telegraf makes a new Telegram object for every update
  vi.spyOn(Telegram.prototype, "callApi").mockImplementation((async (_method: string, p: { text?: string }) => {
    if (p.text) replies.push(p.text);
    return { message_id: 1 };
  }) as never);
  registerMainMenu(bot, db, { displayTz: "Europe/Moscow", onTrackersChanged: () => void queued++ });
  const from = { id: 7, is_bot: false, first_name: "o" };
  const message = (text: string) => ({ message_id: 1, date: 0, chat: { id: 7, type: "private", first_name: "o" }, from, text });
  let id = 1;
  return {
    replies,
    queued: () => queued,
    say: (text: string) => bot.handleUpdate({ update_id: id++, message: message(text) } as never),
    press: (data: string) => bot.handleUpdate({ update_id: id++, callback_query: { id: "1", from, chat_instance: "1", data, message: message("x") } } as never),
  };
}

describe("adding a tracker by link", () => {
  beforeEach(async (ctx) => {
    if (!prisma) return ctx.skip(skipReason);
    await clearTestDatabase(prisma);
  });

  it.each([["PHONES", PHONES], ["CARS", CARS], ["LAPTOPS", LAPTOPS], ["UNKNOWN", TABLETS]])("%s: saved with its category, no question about it", async (category, link) => {
    const c = chat(prisma!);
    await c.say(link);
    await c.say("300000");
    await c.say("Мой поиск");
    const all = await prisma!.tracker.findMany();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ category, catalogLayout: "UNKNOWN", status: "VALIDATING", maxPrice: 300000 });
    expect(new URL(all[0].searchUrl).searchParams.get("f")).toBe(new URL(link).searchParams.get("f"));
    expect(c.queued()).toBe(1);
    expect(c.replies.join("\n")).not.toMatch(/категори|grid|rich|разметк|unknown/i);
  });

  it("not a search link: still refused at once, nothing saved or queued, the next link continues the dialog", async () => {
    const c = chat(prisma!);
    await c.say("https://www.avito.ru/moskva/noutbuki/macbook_air_9000000101");
    expect(c.replies).toEqual([expect.stringContaining("ссылка на одно объявление")]);
    expect(await prisma!.tracker.count()).toBe(0);
    expect(c.queued()).toBe(0);
    await c.say(LAPTOPS);
    expect(c.replies.at(-1)).toContain("Максимальная цена");
  });

  it("new link for a tracker: category follows the link, whatever it is", async () => {
    const c = chat(prisma!);
    const t = await prisma!.tracker.create({
      data: { key: "k", name: "n", searchUrl: PHONES, maxPrice: 30000, status: "ACTIVE", baselineAt: new Date(), category: "PHONES", catalogLayout: "GRID" },
    });
    await c.press(`tr:relink:${t.id}`);
    await c.say(TABLETS);
    expect(await prisma!.tracker.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ category: "UNKNOWN", catalogLayout: "UNKNOWN", status: "VALIDATING" });
    await c.press(`tr:relink:${t.id}`);
    await c.say(CARS);
    const after = await prisma!.tracker.findUniqueOrThrow({ where: { id: t.id } });
    expect(after).toMatchObject({ category: "CARS", catalogLayout: "UNKNOWN", status: "VALIDATING", baselineAt: null });
    expect(await prisma!.tracker.count()).toBe(1);
  });
});
