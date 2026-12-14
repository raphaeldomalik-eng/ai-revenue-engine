import { chromium, type Browser } from "@playwright/test";
import type { RenderAdapter } from "./render.ts";

export type SharedBrowserStats = { launched: boolean; launches: number; restarts: number };
type BrowserLike = Pick<Browser, "isConnected" | "close">;

/**
 * One long-lived browser for the process. If it disconnects or crashes it is relaunched on the next
 * request; every launch after the first counts as a restart (surfaced on the render service /healthz).
 */
export function createSharedBrowserManager<B extends BrowserLike>(launch: () => Promise<B>) {
  let current: B | null = null;
  let pending: Promise<B> | null = null;
  let launches = 0;
  let restarts = 0;
  return {
    async get(): Promise<B> {
      if (current && current.isConnected()) return current;
      if (pending) return pending;
      pending = (async () => {
        const previous = current;
        current = null;
        if (previous) await previous.close().catch(() => {});
        const browser = await launch();
        if (launches > 0) restarts++;
        launches++;
        current = browser;
        return browser;
      })();
      try {
        return await pending;
      } finally {
        pending = null;
      }
    },
    stats(): SharedBrowserStats {
      return { launched: Boolean(current && current.isConnected()), launches, restarts };
    },
    async close(): Promise<void> {
      const browser = current;
      current = null;
      if (browser) await browser.close().catch(() => {});
    },
  };
}

async function launchSystemBrowser(): Promise<Browser> {
  // Prioritize system chrome, then msedge, then default bundled chromium
  try {
    return await chromium.launch({ headless: true, channel: "chrome" });
  } catch {
    try {
      return await chromium.launch({ headless: true, channel: "msedge" });
    } catch {
      return await chromium.launch({ headless: true });
    }
  }
}

const sharedBrowser = createSharedBrowserManager(launchSystemBrowser);

export async function closeSharedBrowser(): Promise<void> {
  await sharedBrowser.close();
}

export function sharedBrowserStats(): SharedBrowserStats {
  return sharedBrowser.stats();
}

export function createPlaywrightRenderAdapter(options?: {
  browser?: Browser;
}): RenderAdapter {
  return {
    name: "playwright-system-chromium",
    async render(args) {
      const browser = options?.browser ?? (await sharedBrowser.get());
      const context = await browser.newContext({
        userAgent: args.userAgent,
        bypassCSP: false,
        javaScriptEnabled: true,
      });

      const page = await context.newPage();
      try {
        await page.route("**/*", async (route) => {
          const req = route.request();
          const targetUrl = req.url();
          const resourceType = req.resourceType();
          try {
            const allowed = await args.allowRequest(targetUrl, resourceType);
            if (allowed) {
              await route.continue();
            } else {
              await route.abort();
            }
          } catch {
            await route.abort();
          }
        });

        await page.goto(args.url, {
          timeout: args.timeoutMs,
          waitUntil: "domcontentloaded",
        });

        // Bounded settle period for hydration/rendering
        await page.waitForTimeout(500);

        const html = await page.content();
        const finalUrl = page.url();
        return { finalUrl, html };
      } finally {
        await page.close().catch(() => {});
        await context.close().catch(() => {});
      }
    },
  };
}
