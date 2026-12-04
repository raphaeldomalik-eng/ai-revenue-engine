// Shared by the Production discovery route and the loopback preview adapter.
import { PipelineInputError } from "../pipeline/contracts.ts";
import { PipelineStoreError } from "../pipeline/store.ts";
import { consumerReadiness } from "./consumers.ts";
import { buildHandoffSummary } from "./handoff.ts";

const PLAIN_ERRORS: Record<string, [number, string]> = {
  AIRE_PIPELINE_MEMBER_REQUIRED: [403, "Active Revenue Engine membership is required."],
  AIRE_PIPELINE_WRITER_REQUIRED: [403, "Active operator access is required."],
  AIRE_PIPELINE_OPERATOR_REQUIRED: [403, "Active operator access is required."],
  AIRE_PIPELINE_ADMIN_REQUIRED: [403, "Only an admin can add or change a discovery scope."],
  AIRE_PIPELINE_REASON_REQUIRED: [400, "Give a reason of at least five characters."],
  AIRE_DISCOVERY_SCOPE_NOT_FOUND: [404, "Discovery scope not found."],
  AIRE_DISCOVERY_SCOPE_DISABLED: [409, "This scope is disabled. An admin must enable it before planning."],
};

export function discoveryFailure(error: unknown): { status: number; body: { code: string; message: string } } {
  if (error instanceof PipelineInputError) return { status: 400, body: { code: error.code, message: "The discovery scope is incomplete or invalid." } };
  const code = error instanceof PipelineStoreError ? error.code : "AIRE_PIPELINE_STORE_FAILED";
  const [status, message] = PLAIN_ERRORS[code] ?? [503, "Discovery is unavailable until its migration is applied."];
  return { status, body: { code, message } };
}

// Overview plus the derived, read-only Nexus handoff and product readiness views.
export function decorateOverview(overview: Record<string, any>) {
  return {
    ...overview,
    handoff: buildHandoffSummary(overview.events ?? []),
    consumers: consumerReadiness(overview.scopes ?? [], overview.events ?? []),
  };
}
