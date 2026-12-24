import type { SupabaseClient } from "@supabase/supabase-js";
import type { ListedReader } from "./listed-read.ts";
import type { SourceProfile } from "./contracts.ts";

const BATCH = 500;

/** Every retained reading with listed names, stored before the given time. Read only. */
export const supabaseListedReader = (client: SupabaseClient): ListedReader => async (storedBefore) => {
  const rows: Array<{ source: SourceProfile; storedAt: string }> = [];
  for (let from = 0; ; from += BATCH) {
    const { data, error } = await client.from("aire_industry_retained_extraction").select("source:extraction->source,created_at")
      .not("extraction->source->listed", "is", null).lt("created_at", storedBefore)
      .order("created_at", { ascending: true }).order("result_ref", { ascending: true }).range(from, from + BATCH - 1);
    if (error) throw new Error("AIRE_LISTED_READ_FAILED");
    for (const row of (data ?? []) as unknown as Array<{ source: SourceProfile; created_at: string }>) rows.push({ source: row.source, storedAt: row.created_at });
    if ((data ?? []).length < BATCH) return rows;
  }
};
