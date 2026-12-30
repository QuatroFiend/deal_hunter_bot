import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Chrome on Android exposes DevTools on this abstract unix socket while USB/ADB debugging is on. */
const DEVTOOLS_SOCKET = "localabstract:chrome_devtools_remote";

export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
}

/** `adb forward tcp:<port> localabstract:chrome_devtools_remote` — idempotent. */
export async function forwardChromeDevtools(adbPath: string, serial: string, port: number): Promise<void> {
  try {
    await execFileAsync(adbPath, ["-s", serial, "forward", `tcp:${port}`, DEVTOOLS_SOCKET], { timeout: 10_000 });
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") {
      throw new Error(
        `adb not found ("${adbPath}"). Set ADB_PATH in .env, e.g. ADB_PATH=C:\\Users\\<you>\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe`,
      );
    }
    throw e;
  }
}

export async function removeForward(adbPath: string, serial: string, port: number): Promise<void> {
  await execFileAsync(adbPath, ["-s", serial, "forward", "--remove", `tcp:${port}`], { timeout: 10_000 }).catch(() => {});
}

/** Chrome's DevTools does not answer at all (Chrome not started yet, emulator restarted, forward lost). */
export class DevtoolsUnavailableError extends Error {}

async function devtoolsJson<T>(port: number, path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5_000) });
  } catch (e) {
    throw new DevtoolsUnavailableError(`DevTools on tcp:${port} does not answer (${(e as Error).message})`);
  }
  if (!res.ok) throw new Error(`DevTools ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** Waits until Chrome's DevTools answers (after am start Chrome needs a few seconds to open its socket). */
export async function waitForDevtools(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await devtoolsJson(port, "/json/version");
      return true;
    } catch {
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/** Open tabs, newest first (Chrome on Android lists the last opened tab first). */
export async function listPages(port: number): Promise<CdpTarget[]> {
  const all = await devtoolsJson<CdpTarget[]>(port, "/json/list");
  return all.filter((t) => t.type === "page");
}

export async function activatePage(port: number, id: string): Promise<void> {
  await fetch(`http://127.0.0.1:${port}/json/activate/${id}`, { signal: AbortSignal.timeout(5_000) }).catch(() => {});
}

/** Opens a new tab in the same Chrome (Chrome 111+ wants PUT; older builds answer GET). */
export async function newPage(port: number, url = "about:blank"): Promise<CdpTarget> {
  const path = `http://127.0.0.1:${port}/json/new?${encodeURI(url)}`;
  let res = await fetch(path, { method: "PUT", signal: AbortSignal.timeout(5_000) });
  if (res.status === 405) res = await fetch(path, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`DevTools /json/new: HTTP ${res.status}`);
  return (await res.json()) as CdpTarget;
}

export async function closePage(port: number, id: string): Promise<void> {
  await fetch(`http://127.0.0.1:${port}/json/close/${id}`, { signal: AbortSignal.timeout(5_000) }).catch(() => {});
}

/** Same page = same origin + path + query; the #hash (e.g. #login) is ignored. */
export function samePage(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname && x.search === y.search;
  } catch {
    return false;
  }
}

/** Minimal CDP client over one page WebSocket (Node 22 global WebSocket, no extra deps). */
export class CdpPage {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (msg.id === undefined) return; // events are not used
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpPage> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => (ws.close(), reject(new Error(`CDP connect timeout: ${wsUrl}`))), timeoutMs);
      ws.addEventListener("open", () => (clearTimeout(timer), resolve(new CdpPage(ws))), { once: true });
      ws.addEventListener("error", () => (clearTimeout(timer), reject(new Error(`CDP connect failed: ${wsUrl}`))), { once: true });
    });
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timeout`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v as T)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluates an expression in the page and returns its JSON value. */
  async evaluate<T>(expression: string, timeoutMs?: number): Promise<T> {
    const r = await this.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      timeoutMs,
    );
    if (r.exceptionDetails) throw new Error(`page exception: ${r.exceptionDetails.text}`);
    return r.result.value as T;
  }

  /**
   * Requests whose URL matches a pattern ("*" = any text) fail in this tab while this connection is open.
   * Closing the connection lifts the block; other tabs are not affected. Response bodies are not buffered.
   */
  async blockUrls(urls: string[], timeoutMs = 5_000): Promise<void> {
    await this.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, timeoutMs);
    await this.send("Network.setBlockedURLs", { urls }, timeoutMs);
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  async screenshotPng(): Promise<Buffer> {
    const r = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    return Buffer.from(r.data, "base64");
  }

  close(): void {
    this.ws.close();
  }
}
