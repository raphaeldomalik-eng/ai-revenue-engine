// Read side of the Nexus research-job lane, over the service-role client the hosted worker already uses.
// Reads only: the job's observation, its work tree (root plus everything charged to its expansion budget),
// the budget, and the industry relationships recorded from those work items.
import type { SubjectHistory } from "../pipeline/intake.ts";
import type { JobTree, JobWorkRow } from "./research-job.ts";

type Result<T> = PromiseLike<{ data: T | null; error: { message: string } | null; count?: number | null }>;
// The subset of the supabase-js query builder used here.
export type ReadClient = {
  from(table: string): {
    select(columns: string, options?: { count?: "exact"; head?: boolean }): ReadQuery;
  };
};
type ReadQuery = Result<any[]> & {
  eq(column: string, value: unknown): ReadQuery;
  neq(column: string, value: unknown): ReadQuery;
  in(column: string, values: unknown[]): ReadQuery;
  lte(column: string, value: unknown): ReadQuery;
};

const WORK_COLUMNS = "id, idempotency_key, depth, parent_work_id, state, subject_label, subject_entity_type, payload, result_ref, result_summary, usage, last_error_code, completed_at, updated_at, expansion_budget_id, stop_reason, hold_reason";

async function rows<T>(query: Result<T[]>): Promise<T[]> {
  const { data, error } = await query;
  if (error) throw new Error(`AIRE_RESEARCH_JOB_READ_FAILED: ${error.message}`);
  return data ?? [];
}

export function researchJobReader(client: ReadClient) {
  const history: SubjectHistory = {
    // What a subject was researched as, newest first: finished or still on the queue. A job that died, or was stopped,
    // told AIRE nothing about the site, so its kind is not one the site was read as.
    async work(subjectKey) {
      const found = await rows<{ id: string; subject_entity_type: string; created_at: string | Date }>(client.from("aire_pipeline_work_item")
        .select("id, subject_entity_type, created_at").eq("subject_key", subjectKey).eq("purpose", "SOURCE_DISCOVERY")
        .in("state", ["QUEUED", "LEASED", "HELD", "SUCCEEDED", "NO_FURTHER_ACTION"]));
      return found.sort((x, y) => new Date(y.created_at).getTime() - new Date(x.created_at).getTime()).map((row) => ({ workId: row.id, type: row.subject_entity_type }));
    },
    // The subjects already recorded for this website, however they were keyed. Nexus candidate refs come and go; the
    // address of the site does not.
    async keysFor(sourceUrl) {
      const url = new URL(sourceUrl);
      const host = url.hostname.replace(/^www\./, "");
      const path = url.pathname.replace(/\/+$/, "");
      const addresses = ["https", "http"].flatMap((scheme) => [host, `www.${host}`].flatMap((name) => [`${scheme}://${name}${path}`, `${scheme}://${name}${path}/`]));
      const found = await rows<{ subject_key: string; created_at: string | Date }>(client.from("aire_pipeline_observation")
        .select("subject_key, created_at").eq("originating_product", "prestige_nexus").neq("identity_state", "DUPLICATE_OBSERVATION").in("source_url", addresses));
      return [...new Set(found.sort((x, y) => new Date(x.created_at).getTime() - new Date(y.created_at).getTime()).map((row) => row.subject_key))].slice(0, 5);
    },
  };
  return Object.assign(async function readTree(observationKey: string): Promise<JobTree | null> {
    const [observation] = await rows<any>(client.from("aire_pipeline_observation")
      .select("next_action, next_action_reason, identity_state, work_item_id, created_at").eq("idempotency_key", observationKey));
    let [root] = await rows<JobWorkRow>(client.from("aire_pipeline_work_item").select(WORK_COLUMNS).eq("idempotency_key", `work:SOURCE_DISCOVERY:${observationKey}`.slice(0, 200)));
    if (!root && observation?.work_item_id) [root] = await rows<JobWorkRow>(client.from("aire_pipeline_work_item").select(WORK_COLUMNS).eq("id", observation.work_item_id));
    if (!observation && !root) return null;
    const items = root?.expansion_budget_id
      ? await rows<JobWorkRow>(client.from("aire_pipeline_work_item").select(WORK_COLUMNS).eq("expansion_budget_id", root.expansion_budget_id))
      : root ? [root] : [];
    items.sort((a, b) => a.depth - b.depth || String(a.id).localeCompare(String(b.id)));
    const [budget] = root?.expansion_budget_id
      ? await rows<any>(client.from("aire_pipeline_expansion_budget").select("max_requests, requests_used, max_pages, pages_used, spawned_count, max_spawned, state, stop_reason").eq("id", root.expansion_budget_id))
      : [];
    const evidence = items.length
      ? await rows<{ relationship_id: string; work_item_id: string; source_url: string | null }>(client.from("aire_industry_relationship_evidence")
        .select("relationship_id, work_item_id, source_url").in("work_item_id", items.map((w) => w.id)))
      : [];
    const relIds = [...new Set(evidence.map((e) => e.relationship_id))];
    const rels = relIds.length ? await rows<{ id: string; relation: string; from_entity_id: string; to_entity_id: string }>(client.from("aire_industry_relationship")
      .select("id, relation, from_entity_id, to_entity_id").in("id", relIds)) : [];
    const entityIds = [...new Set(rels.flatMap((r) => [r.from_entity_id, r.to_entity_id]))];
    const entities = new Map((entityIds.length ? await rows<{ id: string; label: string; kind: string; official_url: string | null }>(client.from("aire_industry_entity")
      .select("id, label, kind, official_url").in("id", entityIds)) : []).map((e) => [e.id, e]));
    const byId = new Map(rels.map((r) => [r.id, r]));
    const relationships: JobTree["relationships"] = [];
    const once = new Set<string>();
    for (const e of evidence) {
      const r = byId.get(e.relationship_id);
      const from = r && entities.get(r.from_entity_id);
      const to = r && entities.get(r.to_entity_id);
      if (!r || !from || !to || once.has(r.id)) continue;
      once.add(r.id);
      relationships.push({ work_item_id: e.work_item_id, relation: r.relation, source_url: e.source_url, from, to });
    }
    return { observation: observation ?? null, items, budget: budget ?? null, relationships };
  }, { history });
}

// Claimable or running work that is not Prestige Nexus research. The RUN action refuses while there is any,
// so a Nexus batch never claims another programme's work.
export function foreignClaimableCounter(client: ReadClient, now: () => Date = () => new Date()) {
  return async function foreignClaimable(): Promise<number> {
    const queued = await client.from("aire_pipeline_work_item").select("id", { count: "exact", head: true })
      .in("state", ["QUEUED", "LEASED"]).neq("originating_product", "prestige_nexus").lte("available_at", now().toISOString());
    if (queued.error) throw new Error(`AIRE_RESEARCH_JOB_READ_FAILED: ${queued.error.message}`);
    return queued.count ?? 0;
  };
}
