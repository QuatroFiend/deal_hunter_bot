/**
 * Summary of catalog-photos-bench.ts runs: Markdown tables, photos on vs off.
 *   npx tsx tests/qa/catalog-photos-report.ts debug/bench-photos-warm-*.jsonl
 * Change = mean of the paired differences (same page, same repetition) / mean with photos; the range is a 95 %
 * bootstrap interval: when it includes 0, the difference is not distinguishable from noise.
 */
import { readFileSync } from "node:fs";

interface Usage { cpuMs: number; avgPct: number; peakPct: number; memAvgMb: number; memPeakMb: number }
interface Row {
  kind: string; mode: "on" | "off"; rep: number; cache: string; loadMs: number; readyMs: number; cycleMs: number; pssMb?: number;
  guest: Usage; qemu: Usage; traffic: { page: number; photo: number; photoRequests: number };
  state: string; layout: string; warnings: number | null; cards: string[];
}
const rows: Row[] = process.argv.slice(2).flatMap((f) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row));
if (!rows.length) throw new Error("no rows");
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
let seed = 1;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

function compare(pairs: [Row, Row][], pick: (r: Row) => number) {
  const on = pairs.map(([a]) => pick(a));
  const off = pairs.map(([, b]) => pick(b));
  const base = mean(on);
  const diffs = on.map((x, i) => off[i] - x);
  const boot = Array.from({ length: 2000 }, () => mean(diffs.map(() => diffs[Math.floor(rnd() * diffs.length)]))).sort((a, b) => a - b);
  const pct = (d: number) => (base ? `${d > 0 ? "+" : ""}${((d / base) * 100).toFixed(1)}%` : "—");
  return { on: base, off: mean(off), change: `${pct(mean(diffs))} (${pct(boot[50])} … ${pct(boot[1949])})` };
}
const METRICS: [string, (r: Row) => number, number][] = [
  ["Средняя нагрузка CPU, qemu, % ПК", (r) => r.qemu.avgPct, 1],
  ["Пиковая нагрузка CPU, qemu, % ПК", (r) => r.qemu.peakPct, 1],
  ["CPU-время на каталог, qemu, с", (r) => r.qemu.cpuMs / 1000, 2],
  ["CPU-время на каталог, внутри Android, с", (r) => r.guest.cpuMs / 1000, 2],
  ["Средняя RAM Android, МБ", (r) => r.guest.memAvgMb, 0],
  ["Пиковая RAM Android, МБ", (r) => r.guest.memPeakMb, 0],
  ["RAM процесса qemu, МБ", (r) => r.qemu.memAvgMb, 0],
  ["Загрузка каталога (открытие и чтение), мс", (r) => r.loadMs, 0],
  ["Полный цикл вкладки (до about:blank), мс", (r) => r.cycleMs, 0],
  ["Трафик, КБ", (r) => (r.traffic.page + r.traffic.photo) / 1024, 0],
  ["Запросов фотографий", (r) => r.traffic.photoRequests, 1],
  ["Объявлений", (r) => r.cards.length, 1],
];
function table(title: string, set: Row[]) {
  const pairs = set.filter((r) => r.mode === "on").flatMap((a) => {
    const b = set.find((r) => r.mode === "off" && r.kind === a.kind && r.rep === a.rep && r.cache === a.cache);
    return b ? [[a, b] as [Row, Row]] : [];
  });
  console.log(`\n### ${title} (${pairs.length} пар)\n\n| Метрика | С фото | Без фото | Изменение (95%) |\n|---|---|---|---|`);
  const pss = pairs.every(([a, b]) => a.pssMb && b.pssMb);
  const metrics = pss ? ([["RAM Chrome (PSS), МБ", (r) => r.pssMb!, 0]] as typeof METRICS) : METRICS;
  for (const [name, pick, digits] of metrics) {
    const c = compare(pairs, pick);
    console.log(`| ${name} | ${c.on.toFixed(digits)} | ${c.off.toFixed(digits)} | ${c.change} |`);
  }
  const bad = (i: 0 | 1) => pairs.filter((p) => p[i].state !== "OK" || p[i].warnings).length;
  console.log(`| Ошибки парсинга | ${bad(0)} | ${bad(1)} | |`);
  console.log(`\nID, цена, заголовок и ссылка совпали: ${pairs.filter(([a, b]) => JSON.stringify(a.cards) === JSON.stringify(b.cards)).length} из ${pairs.length}`);
}
for (const cache of new Set(rows.map((r) => r.cache))) {
  const set = rows.filter((r) => r.cache === cache);
  table(`Кеш ${cache}: все категории`, set);
  for (const kind of new Set(set.map((r) => r.kind))) table(`Кеш ${cache}: ${kind}`, set.filter((r) => r.kind === kind));
}
