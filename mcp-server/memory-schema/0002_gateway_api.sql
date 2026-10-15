-- Credential-bound portable-memory gateway. No caller-set PostgreSQL setting
-- is accepted as identity or scope proof.

alter table memory.credential_issuances
  drop constraint credential_issuances_credential_hash_check;
alter table memory.credential_issuances
  add constraint credential_issuances_credential_hash_check
  check (credential_hash ~ '^\$2a\$[0-9]{2}\$[./A-Za-z0-9]{53}$');

alter table memory.assertions
  add column if not exists request_digest bytea;
alter table memory.assertions
  add constraint assertions_request_digest_check
  check (request_digest is null or octet_length(request_digest) = 32);

create or replace function memory.binding_can_access(
  p_binding_id uuid,
  p_action memory.capability_action,
  p_tenant_id uuid,
  p_principal_id text,
  p_house_id uuid,
  p_entity_id uuid,
  p_client_scope text,
  p_task_scope text,
  p_sensitivity memory.sensitivity_kind
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from memory.capability_grants capability
    join memory.agent_bindings binding
      on binding.tenant_id = capability.tenant_id
     and binding.binding_id = capability.binding_id
    where capability.tenant_id = p_tenant_id
      and capability.binding_id = p_binding_id
      and capability.action in (p_action, 'admin')
      and capability.revoked_at is null
      and (capability.expires_at is null or capability.expires_at > now())
      and binding.status = 'active'
      and (capability.principal_id is null or capability.principal_id = p_principal_id)
      and (capability.house_id is null or capability.house_id = p_house_id)
      and (capability.entity_id is null or capability.entity_id = p_entity_id)
      and (capability.client_scope is null or capability.client_scope = p_client_scope)
      and (capability.task_scope is null or capability.task_scope = p_task_scope)
      and (capability.max_sensitivity = 'internal' or p_sensitivity = 'normal')
  )
$$;

create or replace function memory.resolve_credential_context(
  p_credential text,
  p_audience text
)
returns table (tenant_id uuid, binding_id uuid, agent_principal_id text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved record;
begin
  select * into strict resolved
  from memory.authenticate_credential(p_credential, p_audience);

  select binding.agent_principal_id
  into strict agent_principal_id
  from memory.agent_bindings binding
  where binding.tenant_id = resolved.tenant_id
    and binding.binding_id = resolved.binding_id
    and binding.status = 'active';

  tenant_id := resolved.tenant_id;
  binding_id := resolved.binding_id;
  return next;
end;
$$;

create or replace function memory.record_authenticated_source_receipt(
  p_credential text,
  p_audience text,
  p_source_kind memory.source_kind,
  p_external_ref text,
  p_source_recorded_at timestamptz,
  p_content_digest bytea,
  p_content_locator text,
  p_content_classification memory.sensitivity_kind,
  p_house_id uuid,
  p_client_scope text,
  p_task_scope text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  receipt_id uuid;
  existing_digest bytea;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);
  if char_length(trim(p_external_ref)) = 0 or octet_length(p_content_digest) <> 32 then
    raise exception 'A non-empty external reference and SHA-256 digest are required';
  end if;
  if not memory.binding_can_access(context.binding_id, 'write', context.tenant_id, memory.owner_principal(), p_house_id, null, p_client_scope, p_task_scope, p_content_classification) then
    raise exception 'The authenticated binding cannot write this source receipt' using errcode = '42501';
  end if;

  insert into memory.source_receipts (
    tenant_id, source_kind, external_ref, source_recorded_at, content_digest,
    content_locator, content_classification, house_id, client_scope, task_scope,
    captured_by_binding_id
  ) values (
    context.tenant_id, p_source_kind, trim(p_external_ref), p_source_recorded_at,
    p_content_digest, nullif(trim(p_content_locator), ''), p_content_classification,
    p_house_id, nullif(trim(p_client_scope), ''), nullif(trim(p_task_scope), ''), context.binding_id
  ) on conflict (tenant_id, source_kind, external_ref) do nothing
  returning source_receipts.receipt_id into receipt_id;

  if receipt_id is null then
    select receipt.receipt_id, receipt.content_digest into strict receipt_id, existing_digest
    from memory.source_receipts receipt
    where receipt.tenant_id = context.tenant_id and receipt.source_kind = p_source_kind and receipt.external_ref = trim(p_external_ref);
    if existing_digest <> p_content_digest then
      raise exception 'A source receipt cannot be replayed with changed content' using errcode = '23505';
    end if;
  end if;
  return receipt_id;
end;
$$;

create or replace function memory.record_authenticated_assertion(
  p_credential text,
  p_audience text,
  p_primary_receipt_id uuid,
  p_content text,
  p_event_date date,
  p_entity_id uuid,
  p_second_entity_id uuid,
  p_relation memory.relation_kind,
  p_lifecycle memory.lifecycle_kind,
  p_fact_type memory.fact_type_kind,
  p_assertion_type memory.assertion_type_kind,
  p_domain memory.domain_kind,
  p_volatility memory.volatility_kind,
  p_canonical_ref text,
  p_idempotency_key text,
  p_trace_id text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  receipt record;
  assertion_id uuid;
  existing_digest bytea;
  request_digest bytea;
  lesson_agent_id text;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);
  select * into strict receipt from memory.source_receipts
  where tenant_id = context.tenant_id and receipt_id = p_primary_receipt_id;

  if p_fact_type in ('dossier', 'pattern', 'pricing_outcome') then
    raise exception 'Derived and pricing records require their dedicated reviewed path' using errcode = '42501';
  end if;
  if p_relation in ('client', 'prospect', 'partner', 'vendor') and receipt.house_id is null then
    raise exception 'Client, prospect, partner, and vendor facts require a house';
  end if;
  if exists (
    select 1 from memory.entity_house_assignments assignment
    where assignment.tenant_id = context.tenant_id and assignment.entity_id = p_entity_id
      and assignment.effective_from <= now() and (assignment.effective_to is null or assignment.effective_to > now())
      and assignment.house_id is distinct from receipt.house_id
  ) then
    raise exception 'The assertion house conflicts with the entity placement';
  end if;
  if not memory.binding_can_access(context.binding_id, 'write', context.tenant_id, memory.owner_principal(), receipt.house_id, p_entity_id, receipt.client_scope, receipt.task_scope, receipt.content_classification) then
    raise exception 'The authenticated binding cannot write this assertion' using errcode = '42501';
  end if;

  request_digest := extensions.digest(jsonb_build_object(
    'receipt', p_primary_receipt_id, 'content', trim(p_content), 'event_date', p_event_date,
    'entity', p_entity_id, 'second_entity', p_second_entity_id, 'relation', p_relation,
    'lifecycle', p_lifecycle, 'fact_type', p_fact_type, 'assertion_type', p_assertion_type,
    'domain', p_domain, 'volatility', p_volatility, 'canonical_ref', nullif(trim(p_canonical_ref), '')
  )::text, 'sha256');
  lesson_agent_id := case when p_fact_type = 'lesson' then context.agent_principal_id else null end;

  insert into memory.assertions (
    tenant_id, principal_id, agent_id, primary_receipt_id, house_id, client_scope, task_scope,
    content, event_date, entity_id, second_entity_id, relation, lifecycle, fact_type,
    assertion_type, domain, volatility, attestation, sensitivity, authority_rank, confidence,
    confirmations, last_confirmed, effective_from, canonical_ref, derived, idempotency_key,
    trace_id, request_digest
  ) values (
    context.tenant_id, memory.owner_principal(), lesson_agent_id, p_primary_receipt_id, receipt.house_id,
    receipt.client_scope, receipt.task_scope, trim(p_content), p_event_date, p_entity_id,
    p_second_entity_id, p_relation, p_lifecycle, p_fact_type, p_assertion_type, p_domain,
    p_volatility, 'reported', receipt.content_classification, 2, 0.75, 1, now(), now(),
    nullif(trim(p_canonical_ref), ''), false, p_idempotency_key, p_trace_id, request_digest
  ) on conflict (tenant_id, idempotency_key) do nothing returning assertions.assertion_id into assertion_id;

  if assertion_id is null then
    select assertion.assertion_id, assertion.request_digest into strict assertion_id, existing_digest
    from memory.assertions assertion
    where assertion.tenant_id = context.tenant_id and assertion.idempotency_key = p_idempotency_key;
    if existing_digest <> request_digest then
      raise exception 'An idempotency key cannot be replayed with a changed assertion' using errcode = '23505';
    end if;
    return assertion_id;
  end if;
  insert into memory.assertion_evidence (tenant_id, assertion_id, receipt_id, cited_by_binding_id)
  values (context.tenant_id, assertion_id, p_primary_receipt_id, context.binding_id);
  insert into memory.assertion_events (tenant_id, assertion_id, event_kind, actor_binding_id, reason)
  values (context.tenant_id, assertion_id, 'created', context.binding_id, 'Recorded through a credential-bound portable-memory gateway');
  return assertion_id;
end;
$$;

-- Deployment-only provisioning accepts a bcrypt hash, never a plaintext token.
create or replace function memory.provision_binding(
  p_agent_principal_id text, p_runtime_name text, p_audience text,
  p_credential_hash text, p_credential_hint text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare target_tenant_id uuid; created_binding_id uuid;
begin
  if p_agent_principal_id = memory.owner_principal() or p_agent_principal_id !~ '^[a-z][a-z0-9_-]{1,62}$' or p_credential_hash !~ '^\$2a\$[0-9]{2}\$[./A-Za-z0-9]{53}$' then
    raise exception 'Provisioning requires an agent identity and PostgreSQL-compatible bcrypt hash';
  end if;
  select tenant_id into strict target_tenant_id from memory.tenants where tenant_id = memory.instance_tenant_id();
  insert into memory.principals (tenant_id, principal_id, kind, display_name) values (target_tenant_id, p_agent_principal_id, 'agent', p_runtime_name) on conflict (tenant_id, principal_id) do nothing;
  insert into memory.agent_bindings (tenant_id, agent_principal_id, runtime_name, created_by) values (target_tenant_id, p_agent_principal_id, p_runtime_name, memory.owner_principal()) returning binding_id into created_binding_id;
  insert into memory.credential_issuances (tenant_id, binding_id, credential_hash, credential_hint, audience, issued_by) values (target_tenant_id, created_binding_id, p_credential_hash, p_credential_hint, p_audience, memory.owner_principal());
  return created_binding_id;
end;
$$;

create or replace function memory.grant_capability(
  p_binding_id uuid, p_action memory.capability_action, p_principal_id text,
  p_house_id uuid, p_entity_id uuid, p_client_scope text, p_task_scope text,
  p_max_sensitivity memory.sensitivity_kind, p_reason text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare target_tenant_id uuid; created_grant_id uuid;
begin
  select tenant_id into strict target_tenant_id from memory.tenants where tenant_id = memory.instance_tenant_id();
  if char_length(trim(p_reason)) = 0 or not exists (select 1 from memory.agent_bindings binding where binding.tenant_id = target_tenant_id and binding.binding_id = p_binding_id and binding.status = 'active') then
    raise exception 'Capability grants require an active binding and reason';
  end if;
  insert into memory.capability_grants (tenant_id, binding_id, action, principal_id, house_id, entity_id, client_scope, task_scope, max_sensitivity, granted_by, reason)
  values (target_tenant_id, p_binding_id, p_action, p_principal_id, p_house_id, p_entity_id, nullif(trim(p_client_scope), ''), nullif(trim(p_task_scope), ''), p_max_sensitivity, memory.owner_principal(), trim(p_reason)) returning grant_id into created_grant_id;
  return created_grant_id;
end;
$$;

revoke all on function memory.authenticate_credential(text, text) from memory_gateway;
revoke all on function memory.supersede_assertion(uuid, uuid, text) from memory_gateway;
revoke all on function memory.binding_can_access(uuid, memory.capability_action, uuid, text, uuid, uuid, text, text, memory.sensitivity_kind) from public;
revoke all on function memory.resolve_credential_context(text, text) from public;
revoke all on function memory.record_authenticated_source_receipt(text, text, memory.source_kind, text, timestamptz, bytea, text, memory.sensitivity_kind, uuid, text, text) from public;
revoke all on function memory.record_authenticated_assertion(text, text, uuid, text, date, uuid, uuid, memory.relation_kind, memory.lifecycle_kind, memory.fact_type_kind, memory.assertion_type_kind, memory.domain_kind, memory.volatility_kind, text, text, text) from public;
revoke all on function memory.provision_binding(text, text, text, text, text) from public;
revoke all on function memory.grant_capability(uuid, memory.capability_action, text, uuid, uuid, text, text, memory.sensitivity_kind, text) from public;
grant execute on function memory.record_authenticated_source_receipt(text, text, memory.source_kind, text, timestamptz, bytea, text, memory.sensitivity_kind, uuid, text, text) to memory_gateway;
grant execute on function memory.record_authenticated_assertion(text, text, uuid, text, date, uuid, uuid, memory.relation_kind, memory.lifecycle_kind, memory.fact_type_kind, memory.assertion_type_kind, memory.domain_kind, memory.volatility_kind, text, text, text) to memory_gateway;
