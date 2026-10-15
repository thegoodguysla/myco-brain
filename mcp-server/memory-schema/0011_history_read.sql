-- Credential-bound supersession history: one fact and everything it replaced
-- or was replaced by, with the reason recorded for each change.
--
-- Recall shows current facts only, which is right for an agent about to act.
-- A person asking "what did we decide before, and why did it change?" needs
-- the chain. Without this function the only way to see a supersession reason
-- was a privileged query against memory.assertion_supersessions.
--
-- Start from an assertion id or a canonical ref (every assertion recorded
-- under it), then follow supersessions both ways. Every row is checked
-- against the binding's read grants, and the walk only passes through rows the
-- binding may read: a chain that crosses into a house the binding cannot see
-- stops there, so the function never reveals that a hidden fact exists.
-- Calls are written to audit_events, like the other reads.

create or replace function memory.read_authenticated_history(
  p_credential text,
  p_audience text,
  p_assertion_id uuid,
  p_canonical_ref text,
  p_limit integer
)
returns table (
  assertion_id uuid,
  content text,
  event_date date,
  effective_from timestamptz,
  effective_to timestamptz,
  recorded_at timestamptz,
  status memory.assertion_status,
  house_slug text,
  entity_name text,
  fact_type memory.fact_type_kind,
  assertion_type memory.assertion_type_kind,
  canonical_ref text,
  authority_rank smallint,
  confidence numeric,
  superseded_by uuid,
  superseded_at timestamptz,
  supersede_reason text,
  is_current boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  owner_id text := memory.owner_principal();
  ref text := nullif(trim(p_canonical_ref), '');
  row_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if p_assertion_id is null and ref is null then
    raise exception 'History needs an assertion id or a canonical ref' using errcode = '22023';
  end if;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, details)
  values (
    context.tenant_id, context.binding_id, 'memory.read_history', 'assertions',
    jsonb_strip_nulls(jsonb_build_object('assertion_id', p_assertion_id, 'canonical_ref', ref, 'limit', row_limit))
  );

  return query
  with recursive readable as (
    select assertion.assertion_id
    from memory.assertions assertion
    where assertion.tenant_id = context.tenant_id
      and assertion.principal_id = owner_id
      and memory.binding_can_access(
        context.binding_id, 'read', assertion.tenant_id, assertion.principal_id, assertion.house_id,
        assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity
      )
  ),
  seed as (
    select assertion.assertion_id
    from memory.assertions assertion
    join readable on readable.assertion_id = assertion.assertion_id
    where assertion.tenant_id = context.tenant_id
      and ((p_assertion_id is not null and assertion.assertion_id = p_assertion_id)
        or (ref is not null and assertion.canonical_ref = ref))
  ),
  chain(assertion_id) as (
    select seed.assertion_id from seed
    union
    select case when link.superseded_assertion_id = chain.assertion_id
                then link.successor_assertion_id else link.superseded_assertion_id end
    from chain
    join memory.assertion_supersessions link
      on link.tenant_id = context.tenant_id
     and (link.superseded_assertion_id = chain.assertion_id or link.successor_assertion_id = chain.assertion_id)
    join readable
      on readable.assertion_id = case when link.superseded_assertion_id = chain.assertion_id
                                      then link.successor_assertion_id else link.superseded_assertion_id end
  )
  select
    assertion.assertion_id,
    assertion.content,
    assertion.event_date,
    assertion.effective_from,
    assertion.effective_to,
    assertion.recorded_at,
    assertion.status,
    house.slug,
    entity.canonical_name,
    assertion.fact_type,
    assertion.assertion_type,
    assertion.canonical_ref,
    assertion.authority_rank,
    assertion.confidence,
    -- A successor the binding cannot read is not named, and neither is the
    -- reason (it may describe the hidden fact); only that the row was closed.
    case when successor_visible.assertion_id is null then null else link.successor_assertion_id end,
    link.created_at,
    case when successor_visible.assertion_id is null then null else link.reason end,
    link.successor_assertion_id is null and assertion.status = 'active'
      and (assertion.effective_to is null or assertion.effective_to > now())
  from (select distinct chain.assertion_id from chain) walked
  join memory.assertions assertion
    on assertion.tenant_id = context.tenant_id and assertion.assertion_id = walked.assertion_id
  left join memory.houses house
    on house.tenant_id = assertion.tenant_id and house.house_id = assertion.house_id
  left join memory.entities entity
    on entity.tenant_id = assertion.tenant_id and entity.entity_id = assertion.entity_id
  left join memory.assertion_supersessions link
    on link.tenant_id = assertion.tenant_id and link.superseded_assertion_id = assertion.assertion_id
  left join readable successor_visible
    on successor_visible.assertion_id = link.successor_assertion_id
  order by assertion.effective_from, assertion.recorded_at
  limit row_limit;
end;
$$;

revoke all on function memory.read_authenticated_history(text, text, uuid, text, integer) from public;
grant execute on function memory.read_authenticated_history(text, text, uuid, text, integer) to memory_gateway;

comment on function memory.read_authenticated_history(text, text, uuid, text, integer) is
  'Credential-bound supersession chain for one assertion or canonical ref, with reasons. Walks only rows the binding may read. Audited.';
