import { readFileSync } from "node:fs";
import * as cheerio from "cheerio";

/**
 * Local catalog pages for the photo benchmark, built from the test fixtures (real card markup) and scaled to
 * what live catalogs showed on 30.12.2026: 30-50 cards, up to 17 photos loaded with the first screens,
 * ~900 KB of page state in inline scripts, ~20 icons that are not photos.
 */
export type Kind = "phones" | "cars" | "laptops";
export const KINDS: Kind[] = ["phones", "cars", "laptops"];

const SETUP: Record<Kind, { file: string; cards: number; photos: number }> = {
  phones: { file: "avito-mobile-search-trimmed.html", cards: 30, photos: 17 },
  cars: { file: "avito-mobile-cars-trimmed.html", cards: 50, photos: 17 },
  laptops: { file: "avito-mobile-laptops-grid.html", cards: 30, photos: 17 },
};

const CSS = `body{margin:0;font:14px sans-serif}
[data-marker="items/list"]{display:grid;gap:8px;padding:8px}
.grid{grid-template-columns:1fr 1fr}.rich{grid-template-columns:1fr}
.photo{width:100%;aspect-ratio:3/4;background:#eee;overflow:hidden}.rich .photo{aspect-ratio:4/3}
.photo img{width:100%;height:100%;object-fit:cover;display:block}.icon{width:16px;height:16px}`;

/**
 * Stands in for Avito's own scripts: parses the page state, walks it and the DOM, then a fixed amount of
 * arithmetic: `work` rounds, half of them before the document is parsed (like Avito, the page becomes ready
 * after a few seconds), the rest as separate tasks. The same in both modes.
 */
const appJs = (work: number) => `(() => {
  const state = JSON.parse(document.getElementById("state").textContent);
  let sum = 0;
  const walk = (o) => { for (const k in o) typeof o[k] === "object" ? walk(o[k]) : (sum += String(o[k]).length); };
  walk(state);
  for (const e of document.querySelectorAll("*")) sum += e.getAttributeNames().length;
  let left = ${Math.ceil(work / 2)};
  const round = () => { for (let i = 0; i < 1e6; i++) sum = (sum * 31 + i) % 1000003; };
  for (let i = 0; i < ${Math.floor(work / 2)}; i++) round();
  const step = () => {
    round();
    window.benchSum = sum;
    if (--left > 0) setTimeout(step, 0); else window.benchDone = true;
  };
  step();
})();`;

export interface BenchSite {
  html(kind: Kind, photoUrl: (n: number) => string): string;
  assets: Record<string, [type: string, body: string]>;
}

export function buildSite(work: number): BenchSite {
  const state = JSON.stringify({
    items: Array.from({ length: 3000 }, (_, i) => ({ id: 9e9 + i, title: `Объявление номер ${i}`, geo: { city: "Москва", lat: 55.7 + i / 1e4 }, flags: ["a", "b"], text: "x".repeat(120) })),
  });
  const pages = {} as Record<Kind, cheerio.CheerioAPI>;
  for (const kind of KINDS) {
    const { file, cards } = SETUP[kind];
    const $ = cheerio.load(readFileSync(new URL(`../fixtures/${file}`, import.meta.url), "utf8"));
    const list = $('[data-marker="items/list"]').first();
    const originals = $('[data-marker="items/list"] [data-marker^="item-wrapper("]').toArray().map((e) => $.html(e));
    $('[data-marker="items/list"]').slice(1).remove();
    list.empty().addClass(kind === "cars" ? "rich" : "grid");
    for (let i = 0; i < cards; i++) {
      const src = originals[i % originals.length];
      const id = /item-wrapper\((\d+)\)/.exec(src)![1];
      list.append(i < originals.length ? src : src.replaceAll(id, String(7_000_000_000 + i)));
    }
    list.children().each((i, e) => void $(e).prepend(`<div class="photo" data-n="${i}"></div>`));
    $("head").append(`<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="google" content="notranslate"><link rel="stylesheet" href="/s/app.css">`);
    $("body").append(Array.from({ length: 20 }, (_, i) => `<img class="icon" alt="" src="/s/icon${i}.svg">`).join(""));
    $("body").append(`<script type="application/json" id="state">${state}</script><script src="/s/app.js"></script>`);
    pages[kind] = $;
  }
  const assets: BenchSite["assets"] = { "/s/app.css": ["text/css", CSS], "/s/app.js": ["text/javascript", appJs(work)] };
  for (let i = 0; i < 20; i++) assets[`/s/icon${i}.svg`] = ["image/svg+xml", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="${(i % 7) + 1}"/></svg>`];
  return {
    assets,
    html(kind, photoUrl) {
      const $ = cheerio.load(pages[kind].html());
      $(".photo").slice(0, SETUP[kind].photos).each((i, e) => void $(e).append(`<img alt="" src="${photoUrl(i)}">`));
      return $.html();
    },
  };
}

/** Photo-like WebP pictures (gradients, shapes, grain) drawn in a desktop Chrome page. */
export const DRAW_PHOTOS = `async ({ count, width, height, quality }) => {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const out = [];
  for (let n = 0; n < count; n++) {
    const c = new OffscreenCanvas(width, height), g = c.getContext("2d");
    const bg = g.createLinearGradient(0, 0, width * rnd(), height);
    bg.addColorStop(0, \`hsl(\${360 * rnd()} 40% 70%)\`); bg.addColorStop(1, \`hsl(\${360 * rnd()} 40% 30%)\`);
    g.fillStyle = bg; g.fillRect(0, 0, width, height);
    for (let i = 0; i < 60; i++) {
      g.fillStyle = \`hsl(\${360 * rnd()} 50% \${20 + 60 * rnd()}% / .5)\`; g.beginPath();
      g.ellipse(width * rnd(), height * rnd(), 4 + 60 * rnd(), 4 + 60 * rnd(), 3 * rnd(), 0, 7); g.fill();
    }
    const d = g.getImageData(0, 0, width, height);
    for (let i = 0; i < d.data.length; i += 4) { const k = 14 * (rnd() - 0.5); d.data[i] += k; d.data[i + 1] += k; d.data[i + 2] += k; }
    g.putImageData(d, 0, 0);
    const b = new Uint8Array(await (await c.convertToBlob({ type: "image/webp", quality })).arrayBuffer());
    let s = ""; for (const x of b) s += String.fromCharCode(x); out.push(btoa(s));
  }
  return out;
}`;
