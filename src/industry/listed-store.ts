import type { SupabaseClient } from "@supabase/supabase-js";
import type { ListedReader } from "./listed-read.ts";
import type { SourceProfile } from "./contracts.ts";

const BATCH = 500;

/**
 * Every retained reading with listed names, stored before the given time. Read only. Walked by primary key so that each
 * query touches at most one batch of rows, however many are kept; the filters are applied here.
 */
export const supabaseListedReader = (client: SupabaseClient): ListedReader => async (storedBefore) => {
  const rows: Array<{ source: SourceProfile; storedAt: string }> = [];
  const before = Date.parse(storedBefore);
  for (let after = ""; ; ) {
    let query = client.from("aire_industry_retained_extraction").select("result_ref,source:extraction->source,created_at")
      .order("result_ref", { ascending: true }).limit(BATCH);
    if (after) query = query.gt("result_ref", after);
    const { data, error } = await query;
    if (error) throw new Error("AIRE_LISTED_READ_FAILED");
    const batch = (data ?? []) as unknown as Array<{ result_ref: string; source: SourceProfile | null; created_at: string }>;
    for (const row of batch) if (row.source?.listed && Date.parse(row.created_at) < before) rows.push({ source: row.source, storedAt: row.created_at });
    if (batch.length < BATCH) return rows;
    after = batch[batch.length - 1]!.result_ref;
  }
};
