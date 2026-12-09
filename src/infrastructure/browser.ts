import { chromium, type BrowserContext, type Page } from "playwright";

/**
 * Visible Chromium with a persistent profile, so that a check passed manually
 * by the user (captcha) is kept. No fingerprint / user-agent changes.
 */
export async function openBrowser(profileDir = ".browser-profile"): Promise<{ context: BrowserContext; page: Page }> {
  const context = await chromium.launchPersistentContext(profileDir, { headless: false });
  const page = context.pages()[0] ?? (await context.newPage());
  return { context, page };
}
