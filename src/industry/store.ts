// Industry catalogue state lives beside the pipeline and discovery tables (migration 20261206090000)
// and is reached only through SECURITY DEFINER functions: Supabase RPC in Production, SQL in PGlite.
import type { PipelineRpc } from "../pipeline/store.ts";
import type { ExtractionResult } from "./contracts.ts";

export type RecordEntityResult = { outcome: "CREATED" | "MATCHED"; entityId: string; subjectKey: string; reviewState: string; conflicts: Array<Record<string, unknown>> };
export type RecordRelationshipResult = { outcome: "CREATED" | "MATCHED" | "EVIDENCE_REUSED"; relationshipId: string; verificationState?: string; reviewState?: string; isCurrent?: boolean };
export type VisitOutcome = "VISIT" | "CYCLE" | "ROOT_LIMIT";
export type ReviewDecision = "CONFIRM" | "REJECT" | "MARK_ENDED" | "REOPEN";

export class IndustryStore {
  private readonly rpc: PipelineRpc;
  constructor(rpc: PipelineRpc) {
    this.rpc = rpc;
  }

  async recordEntity(payload: Record<string, unknown>): Promise<RecordEntityResult> {
    return await this.rpc("aire_industry_record_entity", { p: payload }) as RecordEntityResult;
  }

  async recordRelationship(payload: Record<string, unknown>): Promise<RecordRelationshipResult> {
    return await this.rpc("aire_industry_record_relationship", { p: payload }) as RecordRelationshipResult;
  }

  async visit(rootKey: string, subjectKey: string, depth: number, maxFollowUps: number): Promise<VisitOutcome> {
    return await this.rpc("aire_industry_visit", { p_root: rootKey, p_subject: subjectKey, p_depth: depth, p_max: maxFollowUps }) as VisitOutcome;
  }

  async retainExtraction(resultRef: string, extraction: ExtractionResult): Promise<void> {
    await this.rpc("aire_industry_retain_extraction", { p_result_ref: resultRef, p_extraction: extraction });
  }

  async retained(resultRef: string): Promise<ExtractionResult | null> {
    return (await this.rpc("aire_industry_retained", { p_result_ref: resultRef }) as ExtractionResult | null) ?? null;
  }

  async reviewRelationship(relationshipId: string, decision: ReviewDecision, reason: string): Promise<Record<string, unknown>> {
    return await this.rpc("aire_industry_review_relationship", { p_id: relationshipId, p_decision: decision, p_reason: reason }) as Record<string, unknown>;
  }

  async referForQualification(entityId: string, reason: string): Promise<{ outcome: string; candidateId: string | null; state?: string }> {
    return await this.rpc("aire_industry_refer_for_qualification", { p_entity_id: entityId, p_reason: reason }) as { outcome: string; candidateId: string | null };
  }

  async directory(filters: Record<string, unknown>): Promise<Record<string, any>> {
    return await this.rpc("aire_industry_directory", { p: filters }) as Record<string, any>;
  }

  async dossier(entityId: string): Promise<Record<string, any>> {
    return await this.rpc("aire_industry_dossier", { p_entity_id: entityId }) as Record<string, any>;
  }

  async overview(): Promise<Record<string, any>> {
    return await this.rpc("aire_industry_overview", {}) as Record<string, any>;
  }
}
