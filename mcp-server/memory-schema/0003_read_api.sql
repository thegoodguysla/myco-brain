-- Credential-bound portable-memory read path.
--
-- Scope comes only from the verified credential. Every returned row passes
-- memory.binding_can_access for that binding, so the caller can never widen a
-- search by supplying a house, entity, client, or task it was not granted. The
-- function is security definer and, like the gateway write path, it neither
-- reads nor sets the memory.tenant_id / memory.binding_id session settings.
--
-- Temporal semantics follow the bitemporal rule from the legacy context tool:
--   as_of    what was effective at that moment, including evidence recorded
--            later about that period (default: now).
--   known_at optional snapshot of what the system had recorded by that moment.
--            A supersession recorded after known_at does not hide its target.

create or replace function memory.read_authenticated_context(
  p_credential text,
  p_audience text,
  p_query text,
  p_as_of timestamptz,
  p_known_at timestamptz,
  p_house_slug text,
  p_entity_name text,
  p_entity_kind text,
  p_client_scope text,
  p_task_scope text,
  p_fact_type memory.fact_type_kind,
  p_agent_id text,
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
  client_scope text,
  task_scope text,
  entity_name text,
  entity_kind text,
  second_entity_name text,
  relation memory.relation_kind,
  lifecycle memory.lifecycle_kind,
  fact_type memory.fact_type_kind,
  assertion_type memory.assertion_type_kind,
  domain memory.domain_kind,
  volatility memory.volatility_kind,
  attestation memory.attestation_kind,
  sensitivity memory.sensitivity_kind,
  authority_rank smallint,
  confidence numeric,
  confirmations integer,
  last_confirmed timestamptz,
  derived boolean,
  canonical_ref text,
  agent_id text,
  source_kind memory.source_kind,
  source_external_ref text,
  source_recorded_at timestamptz,
  source_locator text,
  successor_assertion_id uuid,
  score real
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  as_of timestamptz := coalesce(p_as_of, now());
  known_at timestamptz := p_known_at;
  house_filter uuid;
  entity_filter uuid;
  query_filter tsquery;
  row_limit integer := least(greatest(coalesce(p_limit, 10), 1), 100);
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if nullif(trim(p_house_slug), '') is not null then
    select house.house_id into house_filter
    from memory.houses house
    where house.tenant_id = context.tenant_id
      and house.slug = trim(p_house_slug)
      and house.retired_at is null;
    if house_filter is null then
      raise exception 'Unknown house %', trim(p_house_slug) using errcode = '22023';
    end if;
  end if;

  if nullif(trim(p_entity_name), '') is not null then
    begin
      select entity.entity_id into strict entity_filter
      from memory.entities entity
      where entity.tenant_id = context.tenant_id
        and entity.canonical_name = trim(p_entity_name)
        and (nullif(trim(p_entity_kind), '') is null or entity.entity_kind = trim(p_entity_kind))
        and entity.retired_at is null;
    exception
      when no_data_found then
        raise exception 'Unknown entity %', trim(p_entity_name) using errcode = '22023';
      when too_many_rows then
        raise exception 'Entity % is ambiguous; supply entity_kind', trim(p_entity_name) using errcode = '22023';
    end;
  end if;

  if nullif(trim(p_query), '') is not null then
    query_filter := websearch_to_tsquery('english', p_query);
    -- A query made only of stop words matches nothing; treat it as no query.
    if numnode(query_filter) = 0 then
      query_filter := null;
    end if;
  end if;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, details)
  values (
    context.tenant_id, context.binding_id, 'memory.read_context', 'assertions',
    jsonb_strip_nulls(jsonb_build_object(
      'query', nullif(trim(p_query), ''), 'as_of', as_of, 'known_at', known_at,
      'house', nullif(trim(p_house_slug), ''), 'entity', nullif(trim(p_entity_name), ''),
      'client_scope', nullif(trim(p_client_scope), ''), 'task_scope', nullif(trim(p_task_scope), ''),
      'fact_type', p_fact_type, 'agent_id', nullif(trim(p_agent_id), ''), 'limit', row_limit
    ))
  );

  return query
  select
    assertion.assertion_id,
    assertion.content,
    assertion.event_date,
    assertion.effective_from,
    assertion.effective_to,
    assertion.recorded_at,
    assertion.status,
    house.slug,
    assertion.client_scope,
    assertion.task_scope,
    entity.canonical_name,
    entity.entity_kind,
    second_entity.canonical_name,
    assertion.relation,
    assertion.lifecycle,
    assertion.fact_type,
    assertion.assertion_type,
    assertion.domain,
    assertion.volatility,
    assertion.attestation,
    assertion.sensitivity,
    assertion.authority_rank,
    assertion.confidence,
    assertion.confirmations,
    assertion.last_confirmed,
    assertion.derived,
    assertion.canonical_ref,
    assertion.agent_id,
    receipt.source_kind,
    receipt.external_ref,
    receipt.source_recorded_at,
    receipt.content_locator,
    supersession.successor_assertion_id,
    case when query_filter is null then 0::real else ts_rank(assertion.content_tsv, query_filter) end
  from memory.assertions assertion
  join memory.source_receipts receipt
    on receipt.tenant_id = assertion.tenant_id and receipt.receipt_id = assertion.primary_receipt_id
  left join memory.houses house
    on house.tenant_id = assertion.tenant_id and house.house_id = assertion.house_id
  left join memory.entities entity
    on entity.tenant_id = assertion.tenant_id and entity.entity_id = assertion.entity_id
  left join memory.entities second_entity
    on second_entity.tenant_id = assertion.tenant_id and second_entity.entity_id = assertion.second_entity_id
  left join memory.assertion_supersessions supersession
    on supersession.tenant_id = assertion.tenant_id and supersession.superseded_assertion_id = assertion.assertion_id
  left join memory.assertions successor
    on successor.tenant_id = supersession.tenant_id and successor.assertion_id = supersession.successor_assertion_id
  where assertion.tenant_id = context.tenant_id
    and assertion.principal_id = memory.owner_principal()
    and assertion.effective_from <= as_of
    -- A supersession closes the prior interval at the moment it was recorded.
    -- A known_at snapshot taken before that moment still sees the interval open.
    and (
      case
        when supersession.created_at is not null and known_at is not null and supersession.created_at > known_at then null
        else assertion.effective_to
      end is null
      or case
        when supersession.created_at is not null and known_at is not null and supersession.created_at > known_at then null
        else assertion.effective_to
      end > as_of
    )
    and (known_at is null or assertion.recorded_at <= known_at)
    and (
      successor.assertion_id is null
      or successor.effective_from > as_of
      or (known_at is not null and successor.recorded_at > known_at)
    )
    -- A non-active row without an end is malformed history, never current truth.
    and (assertion.status = 'active' or assertion.effective_to is not null)
    and (house_filter is null or assertion.house_id = house_filter)
    and (entity_filter is null or assertion.entity_id = entity_filter or assertion.second_entity_id = entity_filter)
    and (nullif(trim(p_client_scope), '') is null or assertion.client_scope = trim(p_client_scope))
    and (nullif(trim(p_task_scope), '') is null or assertion.task_scope = trim(p_task_scope))
    and (p_fact_type is null or assertion.fact_type = p_fact_type)
    and (nullif(trim(p_agent_id), '') is null or assertion.agent_id = trim(p_agent_id))
    and (query_filter is null or assertion.content_tsv @@ query_filter)
    and memory.binding_can_access(
      context.binding_id, 'read', assertion.tenant_id, assertion.principal_id, assertion.house_id,
      assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity
    )
  order by
    (case when query_filter is null then 0::real else ts_rank(assertion.content_tsv, query_filter) end) desc,
    assertion.authority_rank desc,
    assertion.confidence desc,
    assertion.last_confirmed desc,
    assertion.recorded_at desc
  limit row_limit;
end;
$$;

revoke all on function memory.read_authenticated_context(text, text, text, timestamptz, timestamptz, text, text, text, text, text, memory.fact_type_kind, text, integer) from public;
grant execute on function memory.read_authenticated_context(text, text, text, timestamptz, timestamptz, text, text, text, text, text, memory.fact_type_kind, text, integer) to memory_gateway;

comment on function memory.read_authenticated_context(text, text, text, timestamptz, timestamptz, text, text, text, text, text, memory.fact_type_kind, text, integer) is
  'Credential-bound, capability-scoped, bitemporal context read. Every row is checked against the binding''s grants; the caller cannot widen scope.';
