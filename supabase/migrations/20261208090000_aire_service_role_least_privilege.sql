-- Least privilege for service_role on the pipeline and industry catalogue tables.
--
-- The Slice 3 and Slice 5 migrations grant service_role the access its worker needs, but Supabase's
-- default privileges also left DELETE, TRUNCATE, REFERENCES and TRIGGER on all fourteen tables.
-- Nothing deletes from them: history is kept, retirement and review are updates, and every write
-- goes through SECURITY DEFINER functions. This matches the Nexus research store correction
-- (Prestige-Nexus 20261204200000). Select, insert and update are unchanged; nothing is granted.
revoke delete, truncate, references, trigger on
  public.aire_pipeline_control,
  public.aire_pipeline_expansion_budget,
  public.aire_pipeline_observation,
  public.aire_pipeline_work_event,
  public.aire_pipeline_work_item,
  public.aire_industry_entity,
  public.aire_industry_entity_key,
  public.aire_industry_referral,
  public.aire_industry_relationship,
  public.aire_industry_relationship_evidence,
  public.aire_industry_relationship_history,
  public.aire_industry_retained_extraction,
  public.aire_industry_role,
  public.aire_industry_visit
from service_role;
