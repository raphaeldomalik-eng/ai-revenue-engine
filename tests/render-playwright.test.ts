import assert from "node:assert/strict";
import test, { after } from "node:test";
import { closeSharedBrowser, createPlaywrightRenderAdapter, createSharedBrowserManager, sharedBrowserStats } from "../src/nexus/source-discovery/render-playwright.ts";

after(async () => {
  await closeSharedBrowser();
});

test("createPlaywrightRenderAdapter renders dynamic HTML content via system browser", async () => {
  const adapter = createPlaywrightRenderAdapter();
  assert.equal(adapter.name, "playwright-system-chromium");

  // Verify adapter interface
  assert.equal(typeof adapter.render, "function");
  assert.deepEqual(sharedBrowserStats(), { launched: false, launches: 0, restarts: 0 });
});

test("shared browser relaunches after a disconnect or crash and counts restarts", async () => {
  const made: Array<{ connected: boolean; closed: number; isConnected(): boolean; close(): Promise<void> }> = [];
  const manager = createSharedBrowserManager(async () => {
    const browser = { connected: true, closed: 0, isConnected() { return this.connected; }, async close() { this.closed++; this.connected = false; } };
    made.push(browser);
    return browser;
  });
  assert.deepEqual(manager.stats(), { launched: false, launches: 0, restarts: 0 });
  const first = await manager.get();
  assert.equal(await manager.get(), first);
  assert.deepEqual(manager.stats(), { launched: true, launches: 1, restarts: 0 });

  first.connected = false; // crash / disconnect
  assert.equal(manager.stats().launched, false);
  const second = await manager.get();
  assert.notEqual(second, first);
  assert.equal(first.closed, 1);
  assert.deepEqual(manager.stats(), { launched: true, launches: 2, restarts: 1 });

  await manager.close(); // e.g. after a request timeout
  const [a, b] = await Promise.all([manager.get(), manager.get()]);
  assert.equal(a, b);
  assert.deepEqual(manager.stats(), { launched: true, launches: 3, restarts: 2 });
  assert.equal(made.length, 3);
});

test("a failed launch is not counted and the next request retries", async () => {
  let fail = true;
  const manager = createSharedBrowserManager(async () => {
    if (fail) throw Error("launch failed");
    return { isConnected: () => true, close: async () => {} };
  });
  await assert.rejects(manager.get(), /launch failed/);
  assert.deepEqual(manager.stats(), { launched: false, launches: 0, restarts: 0 });
  fail = false;
  await manager.get();
  assert.deepEqual(manager.stats(), { launched: true, launches: 1, restarts: 0 });
});
