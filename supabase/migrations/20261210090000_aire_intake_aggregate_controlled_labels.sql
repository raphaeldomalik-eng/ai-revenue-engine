-- Intake analytics for Prestige Intelligence: controlled labels only.
--
-- Owner policy (AIRE #123, 10 Dec 2026): exact aggregate counts are approved for this internal
-- management interface, with no small-number suppression. The interface must still never expose
-- personal information, so UTM, campaign, resource and template values are reported only when they
-- are controlled, identifier-shaped labels. Anything else is classified, never echoed:
--   (none)          missing or blank
--   (redacted)      looks like a contact value (contains @, or 7+ consecutive digits)
--   (unclassified)  any other free-form value: spaces, punctuation, over 80 characters
-- A controlled label is lower-case letters, digits, '.', '_' and '-', starting with a letter or digit.
-- Same signature and grants as 20261209090000; only the classification rule changes.

create or replace function private.aire_intake_dimension(p_value text)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select case
    when nullif(btrim(p_value), '') is null then '(none)'
    when p_value ~ '@' or p_value ~ '\d{7,}' then '(redacted)'
    when length(btrim(p_value)) > 80 or lower(btrim(p_value)) !~ '^[a-z0-9][a-z0-9._-]*$' then '(unclassified)'
    else lower(btrim(p_value))
  end;
$$;

revoke all on function private.aire_intake_dimension(text) from public, anon, authenticated;
