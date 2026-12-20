// Discovery state lives beside the Slice 3 pipeline tables (migration 20261205090000) and is reached
// only through SECURITY DEFINER functions, over Supabase RPC in Production and SQL in PGlite.
import type { PipelineRpc } from "../pipeline/store.ts";

export type RecordEventResult = { outcome: "CREATED" | "MATCHED" | "EVIDENCE_REUSED" | "LINEUP_REFRESHED"; eventId: string; reviewState?: string; conflicts?: Array<Record<string, unknown>> };

export class DiscoveryStore {
  private readonly rpc: PipelineRpc;
  constructor(rpc: PipelineRpc) {
    this.rpc = rpc;
  }

  async recordEvent(payload: Record<string, unknown>): Promise<RecordEventResult> {
    return await this.rpc("aire_discovery_record_event", { p: payload }) as RecordEventResult;
  }

  async recordRelationship(payload: Record<string, unknown>): Promise<{ relationshipId: string; created: boolean }> {
    return await this.rpc("aire_discovery_record_relationship", { p: payload }) as { relationshipId: string; created: boolean };
  }

  async upsertScope(scope: Record<string, unknown>, reason: string): Promise<{ scopeKey: string; enabled: boolean }> {
    return await this.rpc("aire_discovery_upsert_scope", { p: scope, p_reason: reason }) as { scopeKey: string; enabled: boolean };
  }

  async claimScope(scopeKey: string, reason: string): Promise<Record<string, unknown>> {
    return await this.rpc("aire_discovery_claim_scope", { p_scope_key: scopeKey, p_reason: reason }) as Record<string, unknown>;
  }

  async overview(): Promise<Record<string, unknown>> {
    return await this.rpc("aire_discovery_overview", {}) as Record<string, unknown>;
  }

  /** Removes provider-only events whose date has passed (after counting them) and strips provider evidence from mixed ones. */
  async applyProviderRetention(now?: Date): Promise<{ removedEvents: number; strippedMixedEvents: number }> {
    return await this.rpc("aire_discovery_apply_provider_retention", now ? { p_now: now.toISOString() } : {}) as { removedEvents: number; strippedMixedEvents: number };
  }

  /** Removal of one provider record on request, inside the provider's removal window. */
  async removeProviderRecord(provider: "TICKETMASTER", externalId: string, reason: string): Promise<{ removedEvidence: number; removedEvents: number }> {
    return await this.rpc("aire_discovery_remove_provider_record", { p_provider: provider, p_external_id: externalId, p_reason: reason }) as { removedEvidence: number; removedEvents: number };
  }
}
