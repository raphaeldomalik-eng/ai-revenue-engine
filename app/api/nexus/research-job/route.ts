import { handleResearchJobRequest } from "../../../../src/nexus/research-job.ts";
import { foreignClaimableCounter, researchJobReader, type ReadClient } from "../../../../src/nexus/research-job-store.ts";
import { hostedWorkerGate, runHostedBatch } from "../../../../src/pipeline/hosted.ts";
import { PipelineStore, supabaseRpc } from "../../../../src/pipeline/store.ts";

export const runtime = "nodejs";
export const maxDuration = 300;

// Signed Nexus research-job lane (nexus.research-job.v1, Prestige-Nexus#137). Off unless
// AIRE_NEXUS_RESEARCH_JOB_ENABLED=true. It reuses the hosted worker's gate and client: RUN also needs
// AIRE_PIPELINE_WORKER_ENABLED, and the database pause, kill switch and paid-provider check stop it as they
// stop every other batch. Scheduled crawling is untouched (AIRE_PIPELINE_SCHEDULED_CRAWL_ENABLED).
export async function POST(request: Request) {
  const enabled = process.env.AIRE_NEXUS_RESEARCH_JOB_ENABLED?.trim() === "true";
  const secret = process.env.NEXUS_HMAC_SECRET?.trim() ?? "";
  const gate = enabled ? hostedWorkerGate() : null;
  const client = gate?.ok ? gate.client : null;
  return handleResearchJobRequest(request, {
    enabled,
    secret,
    store: client ? new PipelineStore(supabaseRpc(client)) : null,
    readTree: client ? researchJobReader(client as unknown as ReadClient) : null,
    foreignClaimable: client ? foreignClaimableCounter(client as unknown as ReadClient) : null,
    run: client ? (workerId, batchSize) => runHostedBatch(client, workerId, batchSize) : null,
  });
}
