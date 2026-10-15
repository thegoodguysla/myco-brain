-- Credential-bound portable-memory write path with name resolution.
--
-- This is the function the MCP server's brain.memory_write calls. It mirrors
-- the read path: the credential is resolved server-side, scope is checked
-- against the binding's grants before anything is written, houses and
-- entities are addressed by slug and canonical name (never by uuid), and
-- every call leaves an audit row. It composes the two 0002 write primitives
-- (source receipt, assertion) into one idempotent operation and adds a
-- credential-bound supersession that does not depend on session settings.
--
-- What the gateway assigns and the caller cannot choose:
--   principal      always the instance owner (memory.owner_principal())
--   attestation    reported   (an agent relays; it does not attest first-hand)
--   authority_rank 2          (higher ranks are assigned in review or import)
--   confidence     0.75
--   confirmations  1
--   derived        false      (dossiers, patterns, pricing outcomes are rejected)

create or replace function memory.resolve_house_id(
  p_tenant_id uuid,
  p_house_slug text
)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  resolved uuid;
begin
  if nullif(trim(coalesce(p_house_slug, '')), '') is null then
    return null;
  end if;
  select house.house_id into resolved
  from memory.houses house
  where house.tenant_id = p_tenant_id
    and house.slug = trim(p_house_slug)
    and house.retired_at is null;
  if resolved is null then
    raise exception 'Unknown house %', trim(p_house_slug) using errcode = '22023';
  end if;
  return resolved;
end;
$$;

create or replace function memory.resolve_entity_id(
  p_tenant_id uuid,
  p_entity_name text,
  p_entity_kind text
)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  resolved uuid;
begin
  if nullif(trim(coalesce(p_entity_name, '')), '') is null then
    return null;
  end if;
  begin
    select entity.entity_id into strict resolved
    from memory.entities entity
    where entity.tenant_id = p_tenant_id
      and entity.canonical_name = trim(p_entity_name)
      and (nullif(trim(coalesce(p_entity_kind, '')), '') is null or entity.entity_kind = trim(p_entity_kind))
      and entity.retired_at is null;
  exception
    when no_data_found then
      raise exception 'Unknown entity %', trim(p_entity_name) using errcode = '22023';
    when too_many_rows then
      raise exception 'Entity % is ambiguous; supply entity_kind', trim(p_entity_name) using errcode = '22023';
  end;
  return resolved;
end;
$$;

create or replace function memory.record_authenticated_memory(
  p_credential text,
  p_audience text,
  p_source_kind memory.source_kind,
  p_source_ref text,
  p_source_recorded_at timestamptz,
  p_content_digest bytea,
  p_content_locator text,
  p_house_slug text,
  p_client_scope text,
  p_task_scope text,
  p_content text,
  p_event_date date,
  p_effective_from timestamptz,
  p_effective_to timestamptz,
  p_entity_name text,
  p_entity_kind text,
  p_second_entity_name text,
  p_second_entity_kind text,
  p_relation memory.relation_kind,
  p_lifecycle memory.lifecycle_kind,
  p_fact_type memory.fact_type_kind,
  p_assertion_type memory.assertion_type_kind,
  p_domain memory.domain_kind,
  p_volatility memory.volatility_kind,
  p_sensitivity memory.sensitivity_kind,
  p_canonical_ref text,
  p_idempotency_key text,
  p_trace_id text,
  p_supersedes uuid,
  p_supersede_reason text,
  p_span_id text
)
returns table (
  assertion_id uuid,
  receipt_id uuid,
  created boolean,
  superseded_assertion_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  house_ref uuid;
  entity_ref uuid;
  second_entity_ref uuid;
  client_scope_value text := nullif(trim(coalesce(p_client_scope, '')), '');
  task_scope_value text := nullif(trim(coalesce(p_task_scope, '')), '');
  source_ref_value text := trim(coalesce(p_source_ref, ''));
  content_value text := trim(coalesce(p_content, ''));
  effective_from_value timestamptz := coalesce(p_effective_from, now());
  existing_receipt record;
  new_receipt_id uuid;
  request_digest bytea;
  existing_request_digest bytea;
  new_assertion_id uuid;
  was_created boolean := false;
  lesson_agent_id text;
  prior memory.assertions%rowtype;
  successor memory.assertions%rowtype;
  close_at timestamptz;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if char_length(content_value) = 0 then
    raise exception 'Content is required';
  end if;
  if char_length(source_ref_value) = 0 or p_content_digest is null or octet_length(p_content_digest) <> 32 then
    raise exception 'A non-empty source reference and SHA-256 digest are required';
  end if;
  if p_source_recorded_at is null or p_event_date is null then
    raise exception 'source_recorded_at and event_date are required';
  end if;
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 8 and 200
     or p_trace_id is null or char_length(p_trace_id) not between 8 and 200 then
    raise exception 'idempotency_key and trace_id must be 8 to 200 characters';
  end if;
  if p_fact_type in ('dossier', 'pattern', 'pricing_outcome') then
    raise exception 'Derived and pricing records require their dedicated reviewed path' using errcode = '42501';
  end if;
  if p_effective_to is not null and p_effective_to <= effective_from_value then
    raise exception 'effective_to must be later than effective_from';
  end if;
  if (p_fact_type = 'relationship') <> (nullif(trim(coalesce(p_second_entity_name, '')), '') is not null) then
    raise exception 'relationship facts require second_entity and other facts must not supply it';
  end if;
  if (p_fact_type = 'lesson') <> (p_assertion_type = 'lesson') then
    raise exception 'lesson facts must use assertion_type lesson';
  end if;
  if p_supersedes is not null and char_length(trim(coalesce(p_supersede_reason, ''))) = 0 then
    raise exception 'A supersession reason is required';
  end if;

  house_ref := memory.resolve_house_id(context.tenant_id, p_house_slug);
  entity_ref := memory.resolve_entity_id(context.tenant_id, p_entity_name, p_entity_kind);
  second_entity_ref := memory.resolve_entity_id(context.tenant_id, p_second_entity_name, p_second_entity_kind);

  if p_relation in ('client', 'prospect', 'partner', 'vendor') and house_ref is null then
    raise exception 'Client, prospect, partner, and vendor facts require a house';
  end if;
  if client_scope_value is not null and house_ref is null then
    raise exception 'client_scope requires a house';
  end if;
  if entity_ref is not null and exists (
    select 1 from memory.entity_house_assignments assignment
    where assignment.tenant_id = context.tenant_id
      and assignment.entity_id = entity_ref
      and assignment.effective_from <= now()
      and (assignment.effective_to is null or assignment.effective_to > now())
      and assignment.house_id is distinct from house_ref
  ) then
    raise exception 'The assertion house conflicts with the entity placement';
  end if;

  -- Scope is checked before any row is written, against the binding's grants.
  if not memory.binding_can_access(
    context.binding_id, 'write', context.tenant_id, memory.owner_principal(), house_ref, entity_ref,
    client_scope_value, task_scope_value, p_sensitivity
  ) then
    raise exception 'The authenticated binding cannot write this assertion' using errcode = '42501';
  end if;

  -- Source receipt: one per (kind, ref); replay must carry the same digest and scope.
  insert into memory.source_receipts (
    tenant_id, source_kind, external_ref, source_recorded_at, content_digest,
    content_locator, content_classification, house_id, client_scope, task_scope,
    captured_by_binding_id
  ) values (
    context.tenant_id, p_source_kind, source_ref_value, p_source_recorded_at, p_content_digest,
    nullif(trim(coalesce(p_content_locator, '')), ''), p_sensitivity, house_ref,
    client_scope_value, task_scope_value, context.binding_id
  ) on conflict (tenant_id, source_kind, external_ref) do nothing
  returning source_receipts.receipt_id into new_receipt_id;

  if new_receipt_id is null then
    select receipt.receipt_id, receipt.content_digest, receipt.house_id, receipt.client_scope,
           receipt.task_scope, receipt.content_classification
    into strict existing_receipt
    from memory.source_receipts receipt
    where receipt.tenant_id = context.tenant_id
      and receipt.source_kind = p_source_kind
      and receipt.external_ref = source_ref_value;
    if existing_receipt.content_digest <> p_content_digest then
      raise exception 'A source receipt cannot be replayed with changed content' using errcode = '23505';
    end if;
    -- The receipt is provenance, not scope: one source may yield facts for
    -- several houses and scopes, each gated by the assertion-level grant check
    -- above. Its classification only ever escalates, never downgrades.
    if existing_receipt.content_classification = 'normal' and p_sensitivity = 'internal' then
      update memory.source_receipts receipt
      set content_classification = 'internal'
      where receipt.tenant_id = context.tenant_id and receipt.receipt_id = existing_receipt.receipt_id;
    end if;
    new_receipt_id := existing_receipt.receipt_id;
  end if;

  -- Timestamps are rendered in UTC explicitly so the digest does not depend on
  -- the connection's TimeZone setting.
  request_digest := extensions.digest(jsonb_build_object(
    'receipt', new_receipt_id, 'content', content_value, 'event_date', p_event_date,
    'effective_from', to_char(effective_from_value at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'effective_to', to_char(p_effective_to at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'entity', entity_ref, 'second_entity', second_entity_ref, 'relation', p_relation,
    'lifecycle', p_lifecycle, 'fact_type', p_fact_type, 'assertion_type', p_assertion_type,
    'domain', p_domain, 'volatility', p_volatility, 'sensitivity', p_sensitivity,
    'canonical_ref', nullif(trim(coalesce(p_canonical_ref, '')), ''), 'supersedes', p_supersedes
  )::text, 'sha256');
  lesson_agent_id := case when p_fact_type = 'lesson' then context.agent_principal_id else null end;

  insert into memory.assertions (
    tenant_id, principal_id, agent_id, primary_receipt_id, house_id, client_scope, task_scope,
    content, event_date, entity_id, second_entity_id, relation, lifecycle, fact_type,
    assertion_type, domain, volatility, attestation, sensitivity, authority_rank, confidence,
    confirmations, last_confirmed, effective_from, effective_to, canonical_ref, derived,
    idempotency_key, trace_id, request_digest
  ) values (
    context.tenant_id, memory.owner_principal(), lesson_agent_id, new_receipt_id, house_ref, client_scope_value,
    task_scope_value, content_value, p_event_date, entity_ref, second_entity_ref, p_relation,
    p_lifecycle, p_fact_type, p_assertion_type, p_domain, p_volatility, 'reported', p_sensitivity,
    2, 0.75, 1, now(), effective_from_value, p_effective_to,
    nullif(trim(coalesce(p_canonical_ref, '')), ''), false, p_idempotency_key, p_trace_id, request_digest
  ) on conflict (tenant_id, idempotency_key) do nothing
  returning assertions.assertion_id into new_assertion_id;

  if new_assertion_id is null then
    select assertion.assertion_id, assertion.request_digest
    into strict new_assertion_id, existing_request_digest
    from memory.assertions assertion
    where assertion.tenant_id = context.tenant_id
      and assertion.idempotency_key = p_idempotency_key;
    if existing_request_digest is distinct from request_digest then
      raise exception 'An idempotency key cannot be replayed with a changed assertion' using errcode = '23505';
    end if;
  else
    was_created := true;
    insert into memory.assertion_evidence (tenant_id, assertion_id, receipt_id, cited_by_binding_id)
    values (context.tenant_id, new_assertion_id, new_receipt_id, context.binding_id);
    insert into memory.assertion_events (tenant_id, assertion_id, event_kind, actor_binding_id, reason)
    values (context.tenant_id, new_assertion_id, 'created', context.binding_id,
            'Recorded through a credential-bound portable-memory gateway');
  end if;

  -- Credential-bound supersession. Same rules as memory.supersede_assertion,
  -- without depending on a session binding setting. Idempotent on replay.
  if p_supersedes is not null and not exists (
    select 1 from memory.assertion_supersessions supersession
    where supersession.tenant_id = context.tenant_id
      and supersession.superseded_assertion_id = p_supersedes
      and supersession.successor_assertion_id = new_assertion_id
  ) then
    if p_supersedes = new_assertion_id then
      raise exception 'An assertion cannot supersede itself';
    end if;
    select * into prior from memory.assertions assertion
    where assertion.tenant_id = context.tenant_id and assertion.assertion_id = p_supersedes
    for update;
    if not found then
      raise exception 'supersedes must reference a current assertion in the same principal scope' using errcode = '22023';
    end if;
    select * into strict successor from memory.assertions assertion
    where assertion.tenant_id = context.tenant_id and assertion.assertion_id = new_assertion_id
    for update;
    if not memory.binding_can_access(
      context.binding_id, 'write', prior.tenant_id, prior.principal_id, prior.house_id,
      prior.entity_id, prior.client_scope, prior.task_scope, prior.sensitivity
    ) then
      raise exception 'The authenticated binding cannot supersede that assertion' using errcode = '42501';
    end if;
    if prior.status <> 'active' then
      raise exception 'Only an active assertion can be superseded';
    end if;
    if successor.authority_rank < prior.authority_rank
       or (successor.authority_rank = prior.authority_rank and successor.confidence < prior.confidence) then
      raise exception 'A lower-authority or lower-confidence assertion cannot supersede the current assertion';
    end if;
    if successor.effective_from < prior.effective_from then
      raise exception 'A successor assertion cannot become effective before the assertion it supersedes';
    end if;

    insert into memory.assertion_supersessions (
      tenant_id, superseded_assertion_id, successor_assertion_id, reason, created_by_binding_id
    ) values (
      prior.tenant_id, prior.assertion_id, successor.assertion_id, trim(p_supersede_reason), context.binding_id
    );
    -- The prior stays effective until the successor takes effect, never
    -- earlier than the moment of the correction. When the successor starts
    -- at the same instant the prior would have, the prior is never effective;
    -- its interval is left as recorded and the supersession row hides it.
    close_at := greatest(now(), successor.effective_from);
    update memory.assertions assertion
    set status = 'superseded',
        effective_to = case
          when close_at > assertion.effective_from then least(coalesce(assertion.effective_to, close_at), close_at)
          else assertion.effective_to
        end
    where assertion.tenant_id = prior.tenant_id
      and assertion.assertion_id = prior.assertion_id;
    insert into memory.assertion_events (
      tenant_id, assertion_id, event_kind, actor_binding_id, reason, replacement_assertion_id
    ) values (
      prior.tenant_id, prior.assertion_id, 'superseded', context.binding_id, trim(p_supersede_reason), successor.assertion_id
    );
  end if;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, request_id, details)
  values (
    context.tenant_id, context.binding_id, 'memory.write_assertion', 'assertions', new_assertion_id, p_trace_id,
    jsonb_strip_nulls(jsonb_build_object(
      'created', was_created, 'receipt_id', new_receipt_id, 'idempotency_key', p_idempotency_key,
      'fact_type', p_fact_type, 'house', nullif(trim(coalesce(p_house_slug, '')), ''),
      'entity', nullif(trim(coalesce(p_entity_name, '')), ''), 'supersedes', p_supersedes,
      'span_id', nullif(trim(coalesce(p_span_id, '')), '')
    ))
  );

  assertion_id := new_assertion_id;
  receipt_id := new_receipt_id;
  created := was_created;
  superseded_assertion_id := p_supersedes;
  return next;
end;
$$;

revoke all on function memory.resolve_house_id(uuid, text) from public;
revoke all on function memory.resolve_entity_id(uuid, text, text) from public;
revoke all on function memory.record_authenticated_memory(
  text, text, memory.source_kind, text, timestamptz, bytea, text, text, text, text, text, date,
  timestamptz, timestamptz, text, text, text, text, memory.relation_kind, memory.lifecycle_kind,
  memory.fact_type_kind, memory.assertion_type_kind, memory.domain_kind, memory.volatility_kind,
  memory.sensitivity_kind, text, text, text, uuid, text, text
) from public;
grant execute on function memory.record_authenticated_memory(
  text, text, memory.source_kind, text, timestamptz, bytea, text, text, text, text, text, date,
  timestamptz, timestamptz, text, text, text, text, memory.relation_kind, memory.lifecycle_kind,
  memory.fact_type_kind, memory.assertion_type_kind, memory.domain_kind, memory.volatility_kind,
  memory.sensitivity_kind, text, text, text, uuid, text, text
) to memory_gateway;

comment on function memory.record_authenticated_memory(
  text, text, memory.source_kind, text, timestamptz, bytea, text, text, text, text, text, date,
  timestamptz, timestamptz, text, text, text, text, memory.relation_kind, memory.lifecycle_kind,
  memory.fact_type_kind, memory.assertion_type_kind, memory.domain_kind, memory.volatility_kind,
  memory.sensitivity_kind, text, text, text, uuid, text, text
) is 'Credential-bound, capability-scoped, idempotent write of one source-backed assertion, with optional authority-checked supersession and an audit row per call.';

-- The session-bound supersession from 0001 gets the same interval rule so both
-- correction paths agree on when a prior stops being effective.
create or replace function memory.supersede_assertion(
  p_superseded_assertion_id uuid,
  p_successor_assertion_id uuid,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  prior_assertion memory.assertions%rowtype;
  successor_assertion memory.assertions%rowtype;
  close_at timestamptz;
begin
  if char_length(trim(p_reason)) = 0 then
    raise exception 'A supersession reason is required';
  end if;

  select * into strict prior_assertion
  from memory.assertions
  where tenant_id = memory.current_tenant_id()
    and assertion_id = p_superseded_assertion_id
  for update;

  select * into strict successor_assertion
  from memory.assertions
  where tenant_id = memory.current_tenant_id()
    and assertion_id = p_successor_assertion_id
  for update;

  if not memory.can_access('write', prior_assertion.tenant_id, prior_assertion.principal_id, prior_assertion.house_id, prior_assertion.entity_id, prior_assertion.client_scope, prior_assertion.task_scope, prior_assertion.sensitivity)
    or not memory.can_access('write', successor_assertion.tenant_id, successor_assertion.principal_id, successor_assertion.house_id, successor_assertion.entity_id, successor_assertion.client_scope, successor_assertion.task_scope, successor_assertion.sensitivity) then
    raise exception 'The current binding cannot supersede these assertions';
  end if;

  if prior_assertion.status <> 'active' then
    raise exception 'Only an active assertion can be superseded';
  end if;

  if successor_assertion.authority_rank < prior_assertion.authority_rank
    or (successor_assertion.authority_rank = prior_assertion.authority_rank and successor_assertion.confidence < prior_assertion.confidence) then
    raise exception 'A lower-authority or lower-confidence assertion cannot supersede the current assertion';
  end if;
  if successor_assertion.effective_from < prior_assertion.effective_from then
    raise exception 'A successor assertion cannot become effective before the assertion it supersedes';
  end if;

  insert into memory.assertion_supersessions (
    tenant_id, superseded_assertion_id, successor_assertion_id, reason, created_by_binding_id
  ) values (
    prior_assertion.tenant_id, prior_assertion.assertion_id, successor_assertion.assertion_id, trim(p_reason), memory.current_binding_id()
  );

  close_at := greatest(now(), successor_assertion.effective_from);
  update memory.assertions
  set status = 'superseded',
      effective_to = case
        when close_at > effective_from then least(coalesce(effective_to, close_at), close_at)
        else effective_to
      end
  where tenant_id = prior_assertion.tenant_id
    and assertion_id = prior_assertion.assertion_id;

  insert into memory.assertion_events (
    tenant_id, assertion_id, event_kind, actor_binding_id, reason, replacement_assertion_id
  ) values (
    prior_assertion.tenant_id, prior_assertion.assertion_id, 'superseded', memory.current_binding_id(), trim(p_reason), successor_assertion.assertion_id
  );
end;
$$;
