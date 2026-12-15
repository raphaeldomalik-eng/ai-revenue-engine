import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createDirectoryRenderServer, DIRECTORY_EXECUTE_PATH, RESEARCH_JOB_PATH } from "../scripts/directory-render-server.ts";
import type { RenderAdapter } from "../src/nexus/source-discovery/render.ts";

const stubRenderAdapter: RenderAdapter = {
  name: "stub-playwright-sa",
  async render({ url }) {
    return { finalUrl: url, html: "<html><body><h1>Rendered Artist</h1></body></html>" };
  },
};

async function withServer(
  options: Parameters<typeof createDirectoryRenderServer>[0],
  fn: (baseUrl: string) => Promise<void>,
) {
  const server = createDirectoryRenderServer({ ...options, log: () => {} });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("aire-render /api/nexus/research-job fails closed by default (404) when AIRE_NEXUS_RESEARCH_JOB_ENABLED is unset", async () => {
  await withServer({ env: { NEXUS_HMAC_SECRET: "sec" }, renderAdapter: stubRenderAdapter }, async (base) => {
    const res = await fetch(`${base}${RESEARCH_JOB_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 404);
    const body = await res.json() as { code: string };
    assert.equal(body.code, "AIRE_RESEARCH_JOB_NOT_AVAILABLE");
  });
});

test("aire-render /api/nexus/research-job passes shared renderAdapter when enabled and yields to UK-100 single-slot mutex", async () => {
  let seenAdapterName: string | null = null;
  let releaseDirectory!: () => void;
  const directoryGate = new Promise<void>((resolve) => { releaseDirectory = resolve; });
  let directoryEntered!: () => void;
  const directoryStarted = new Promise<void>((resolve) => { directoryEntered = resolve; });

  await withServer({
    env: { AIRE_NEXUS_RESEARCH_JOB_ENABLED: "true", AIRE_PIPELINE_WORKER_ENABLED: "true", NEXUS_HMAC_SECRET: "sec" },
    renderAdapter: stubRenderAdapter,
    handle: async () => {
      directoryEntered();
      await directoryGate;
      return Response.json({ ok: true, lane: "uk100" });
    },
    handleResearchJob: async (_req, _env, adapter) => {
      seenAdapterName = adapter.name;
      return Response.json({ code: "AIRE_RESEARCH_JOB_BATCH_RAN", adapter: adapter.name });
    },
  }, async (base) => {
    // 1. Hold the single slot with a UK-100 directory-execute request; music research must receive 503 + Retry-After: 30.
    const dirPromise = fetch(`${base}${DIRECTORY_EXECUTE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await directoryStarted;
    const busyRes = await fetch(`${base}${RESEARCH_JOB_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(busyRes.status, 503);
    assert.equal(busyRes.headers.get("retry-after"), "30");
    assert.equal(((await busyRes.json()) as { code: string }).code, "RENDER_SERVICE_BUSY");
    releaseDirectory();
    assert.equal((await dirPromise).status, 200);

    // 2. Once UK-100 releases the slot, music research runs with the shared Playwright renderAdapter.
    const musicRes = await fetch(`${base}${RESEARCH_JOB_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(musicRes.status, 200);
    assert.equal(seenAdapterName, "stub-playwright-sa");
  });
});
