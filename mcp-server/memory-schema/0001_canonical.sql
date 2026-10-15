-- Portable Memory: canonical bootstrap
--
-- This file is intentionally standalone. Apply it to a database without a
-- memory schema; it has no dependency on Myco's public schema or historical
-- migrations, and it can share a database with them (see 0000_extensions.sql).
-- It seeds no tenant, owner or house: after applying every file in order, the schema
-- owner calls memory.bootstrap_instance once to name the business it serves.
-- The gateway must authenticate a credential and SET LOCAL memory.tenant_id
-- and memory.binding_id inside each transaction. Those values are never MCP
-- tool inputs and are not accepted as a substitute for authentication.

-- Extensions live in the schema `extensions`, and every reference below names
-- it. 0000_extensions.sql (run as a superuser) puts them there in any database,
-- including one where the engine migrations already installed them in public.
-- Refuse, with nothing changed, rather than fail halfway on a missing type.
do $$
declare
  misplaced text;
begin
  select string_agg(format('%s (in schema %s)', e.extname, ns.nspname), ', ') into misplaced
  from pg_extension e join pg_namespace ns on ns.oid = e.extnamespace
  where e.extname in ('pgcrypto', 'vector') and ns.nspname <> 'extensions';
  if misplaced is not null then
    raise exception 'Extensions outside the extensions schema: %', misplaced
      using hint = 'Apply 0000_extensions.sql as a superuser first; it moves them and keeps unqualified references working.';
  end if;
end $$;

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists vector with schema extensions;

create schema if not exists memory;
revoke all on schema memory from public;

create type memory.principal_kind as enum ('human', 'agent', 'service');
create type memory.binding_status as enum ('active', 'disabled');
create type memory.capability_action as enum ('read', 'write', 'propose', 'admin');
create type memory.credential_status as enum ('active', 'revoked', 'expired');
-- Where a fact came from, by kind of channel rather than by product. The same
-- list is added by 0009 to stores built from earlier files; extend it per
-- install with ALTER TYPE memory.source_kind ADD VALUE.
create type memory.source_kind as enum (
  'manual', 'import', 'meeting_transcript', 'email', 'chat', 'document',
  'note', 'voice_note', 'agent_session', 'calendar', 'crm', 'web'
);
create type memory.relation_kind as enum ('client', 'prospect', 'partner', 'internal', 'vendor');
create type memory.lifecycle_kind as enum ('prospect', 'active', 'phasing_out', 'phased_out', 'dormant');
create type memory.fact_type_kind as enum (
  'assertion', 'dossier', 'pattern', 'pricing_outcome', 'entity_record', 'relationship', 'lesson'
);
create type memory.assertion_type_kind as enum ('price', 'commitment', 'decision', 'state', 'attribute', 'event', 'preference', 'lesson');
create type memory.domain_kind as enum ('revenue', 'delivery', 'positioning', 'systems', 'relationship', 'personal');
create type memory.assertion_status as enum ('active', 'superseded', 'expired', 'historical');
create type memory.volatility_kind as enum ('static', 'slow', 'deal_clock', 'perishable');
create type memory.attestation_kind as enum ('firsthand', 'reported', 'inferred', 'derived');
create type memory.sensitivity_kind as enum ('normal', 'internal');
create type memory.event_kind as enum ('created', 'confirmed', 'superseded', 'expired', 'conflict_noted', 'imported');
create type memory.dream_proposal_kind as enum ('duplicate', 'conflict', 'relationship', 'dossier', 'pattern', 'staleness');
create type memory.dream_proposal_status as enum ('open', 'approved', 'rejected', 'applied');

create table memory.tenants (
  tenant_id uuid primary key default extensions.gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  display_name text not null,
  created_at timestamptz not null default now()
);

create table memory.principals (
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  principal_id text not null check (principal_id ~ '^[a-z][a-z0-9_-]{1,62}$'),
  kind memory.principal_kind not null,
  display_name text not null,
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  primary key (tenant_id, principal_id)
);

create table memory.houses (
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  house_id uuid primary key default extensions.gen_random_uuid(),
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  display_name text not null,
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  unique (tenant_id, slug),
  unique (tenant_id, house_id)
);

create table memory.entities (
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  entity_id uuid primary key default extensions.gen_random_uuid(),
  canonical_name text not null,
  entity_kind text not null check (entity_kind ~ '^[a-z][a-z0-9_-]{1,62}$'),
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  unique (tenant_id, entity_id),
  unique (tenant_id, canonical_name, entity_kind)
);

create table memory.entity_house_assignments (
  assignment_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null,
  entity_id uuid not null,
  house_id uuid not null,
  effective_from timestamptz not null,
  effective_to timestamptz,
  recorded_at timestamptz not null default now(),
  recorded_by text not null,
  check (effective_to is null or effective_to > effective_from),
  foreign key (tenant_id, entity_id) references memory.entities(tenant_id, entity_id) on delete restrict,
  foreign key (tenant_id, house_id) references memory.houses(tenant_id, house_id) on delete restrict,
  foreign key (tenant_id, recorded_by) references memory.principals(tenant_id, principal_id) on delete restrict
);

create table memory.agent_bindings (
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  binding_id uuid primary key default extensions.gen_random_uuid(),
  agent_principal_id text not null,
  runtime_name text not null check (runtime_name ~ '^[a-z][a-z0-9_-]{1,62}$'),
  status memory.binding_status not null default 'active',
  created_by text not null,
  created_at timestamptz not null default now(),
  disabled_at timestamptz,
  unique (tenant_id, binding_id),
  unique (tenant_id, runtime_name),
  foreign key (tenant_id, agent_principal_id) references memory.principals(tenant_id, principal_id) on delete restrict,
  foreign key (tenant_id, created_by) references memory.principals(tenant_id, principal_id) on delete restrict,
  check ((status = 'active' and disabled_at is null) or (status = 'disabled' and disabled_at is not null))
);

create table memory.credential_issuances (
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  credential_id uuid primary key default extensions.gen_random_uuid(),
  binding_id uuid not null,
  credential_hash text not null unique check (credential_hash ~ '^\$2a\$'),
  credential_hint text not null check (credential_hint ~ '^[a-z0-9_-]{4,32}$'),
  audience text not null check (audience ~ '^[a-z][a-z0-9_.:-]{1,127}$'),
  status memory.credential_status not null default 'active',
  issued_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  issued_by text not null,
  unique (tenant_id, credential_id),
  foreign key (tenant_id, binding_id) references memory.agent_bindings(tenant_id, binding_id) on delete restrict,
  foreign key (tenant_id, issued_by) references memory.principals(tenant_id, principal_id) on delete restrict,
  check (expires_at is null or expires_at > issued_at),
  check ((status = 'active' and revoked_at is null) or (status <> 'active' and revoked_at is not null))
);

create table memory.capability_grants (
  grant_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null,
  binding_id uuid not null,
  action memory.capability_action not null,
  principal_id text,
  house_id uuid,
  entity_id uuid,
  client_scope text,
  task_scope text,
  max_sensitivity memory.sensitivity_kind not null default 'normal',
  granted_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  granted_by text not null,
  reason text not null,
  foreign key (tenant_id, binding_id) references memory.agent_bindings(tenant_id, binding_id) on delete restrict,
  foreign key (tenant_id, principal_id) references memory.principals(tenant_id, principal_id) on delete restrict,
  foreign key (tenant_id, house_id) references memory.houses(tenant_id, house_id) on delete restrict,
  foreign key (tenant_id, entity_id) references memory.entities(tenant_id, entity_id) on delete restrict,
  foreign key (tenant_id, granted_by) references memory.principals(tenant_id, principal_id) on delete restrict,
  check (expires_at is null or expires_at > granted_at)
);

create table memory.source_receipts (
  receipt_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  source_kind memory.source_kind not null,
  external_ref text not null,
  source_recorded_at timestamptz not null,
  captured_at timestamptz not null default now(),
  content_digest bytea not null check (octet_length(content_digest) = 32),
  content_locator text,
  content_classification memory.sensitivity_kind not null default 'internal',
  house_id uuid,
  client_scope text,
  task_scope text,
  captured_by_binding_id uuid,
  unique (tenant_id, receipt_id),
  unique (tenant_id, source_kind, external_ref),
  foreign key (tenant_id, house_id) references memory.houses(tenant_id, house_id) on delete restrict,
  foreign key (tenant_id, captured_by_binding_id) references memory.agent_bindings(tenant_id, binding_id) on delete restrict
);

create table memory.assertions (
  assertion_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  principal_id text not null,
  agent_id text,
  primary_receipt_id uuid not null,
  house_id uuid,
  client_scope text,
  task_scope text,
  content text not null check (char_length(trim(content)) > 0),
  event_date date not null,
  entity_id uuid,
  second_entity_id uuid,
  relation memory.relation_kind,
  lifecycle memory.lifecycle_kind not null,
  fact_type memory.fact_type_kind not null,
  assertion_type memory.assertion_type_kind not null,
  domain memory.domain_kind not null,
  status memory.assertion_status not null default 'active',
  volatility memory.volatility_kind not null,
  attestation memory.attestation_kind not null,
  sensitivity memory.sensitivity_kind not null default 'internal',
  authority_rank smallint not null check (authority_rank between 1 and 5),
  confidence numeric(3,2) not null check (confidence >= 0 and confidence <= 1),
  confirmations integer not null default 1 check (confirmations >= 0),
  last_confirmed timestamptz not null,
  effective_from timestamptz not null,
  effective_to timestamptz,
  recorded_at timestamptz not null default now(),
  canonical_ref text,
  derived boolean not null default false,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 200),
  trace_id text not null check (char_length(trace_id) between 8 and 200),
  content_tsv tsvector generated always as (to_tsvector('english', content)) stored,
  unique (tenant_id, idempotency_key),
  unique (tenant_id, assertion_id),
  foreign key (tenant_id, principal_id) references memory.principals(tenant_id, principal_id) on delete restrict,
  foreign key (tenant_id, agent_id) references memory.principals(tenant_id, principal_id) on delete restrict,
  foreign key (tenant_id, primary_receipt_id) references memory.source_receipts(tenant_id, receipt_id) on delete restrict,
  foreign key (tenant_id, house_id) references memory.houses(tenant_id, house_id) on delete restrict,
  foreign key (tenant_id, entity_id) references memory.entities(tenant_id, entity_id) on delete restrict,
  foreign key (tenant_id, second_entity_id) references memory.entities(tenant_id, entity_id) on delete restrict,
  check (effective_to is null or effective_to > effective_from),
  check (client_scope is null or house_id is not null),
  check ((fact_type = 'lesson') = (agent_id is not null)),
  check (fact_type <> 'lesson' or assertion_type = 'lesson'),
  check ((fact_type = 'relationship') = (second_entity_id is not null)),
  check ((fact_type in ('dossier', 'pattern')) = derived),
  check (attestation <> 'derived' or derived)
);

create table memory.assertion_evidence (
  assertion_id uuid not null,
  receipt_id uuid not null,
  tenant_id uuid not null,
  cited_by_binding_id uuid,
  cited_at timestamptz not null default now(),
  primary key (assertion_id, receipt_id),
  foreign key (tenant_id, assertion_id) references memory.assertions(tenant_id, assertion_id) on delete restrict,
  foreign key (tenant_id, receipt_id) references memory.source_receipts(tenant_id, receipt_id) on delete restrict,
  foreign key (tenant_id, cited_by_binding_id) references memory.agent_bindings(tenant_id, binding_id) on delete restrict
);

-- Embeddings are derived, model-versioned search indexes. They may be rebuilt
-- from the immutable assertion ledger and are never a source of truth.
create table memory.embedding_models (
  model_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  provider text not null check (provider ~ '^[a-z][a-z0-9_-]{1,62}$'),
  model_name text not null,
  dimensions integer not null check (dimensions > 0 and dimensions <= 16384),
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  unique (tenant_id, provider, model_name, dimensions),
  unique (tenant_id, model_id)
);

create table memory.assertion_embeddings (
  tenant_id uuid not null,
  assertion_id uuid not null,
  model_id uuid not null,
  embedding extensions.vector not null,
  source_content_digest bytea not null check (octet_length(source_content_digest) = 32),
  generated_at timestamptz not null default now(),
  primary key (tenant_id, assertion_id, model_id),
  foreign key (tenant_id, assertion_id) references memory.assertions(tenant_id, assertion_id) on delete restrict,
  foreign key (tenant_id, model_id) references memory.embedding_models(tenant_id, model_id) on delete restrict
);

create table memory.assertion_events (
  event_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null,
  assertion_id uuid not null,
  event_kind memory.event_kind not null,
  actor_binding_id uuid,
  reason text not null,
  occurred_at timestamptz not null default now(),
  replacement_assertion_id uuid,
  foreign key (tenant_id, assertion_id) references memory.assertions(tenant_id, assertion_id) on delete restrict,
  foreign key (tenant_id, replacement_assertion_id) references memory.assertions(tenant_id, assertion_id) on delete restrict,
  foreign key (tenant_id, actor_binding_id) references memory.agent_bindings(tenant_id, binding_id) on delete restrict,
  check (replacement_assertion_id is null or replacement_assertion_id <> assertion_id)
);

create table memory.pricing_outcomes (
  tenant_id uuid not null,
  assertion_id uuid not null,
  currency_code char(3) not null check (currency_code ~ '^[A-Z]{3}$'),
  first_quote numeric(14,2) not null check (first_quote >= 0),
  final_quote numeric(14,2) not null check (final_quote >= 0),
  first_to_final_ratio numeric(8,5) generated always as (
    case when first_quote = 0 then null else final_quote / first_quote end
  ) stored,
  outcome text not null check (char_length(trim(outcome)) > 0),
  buyer_reaction text,
  primary key (tenant_id, assertion_id),
  foreign key (tenant_id, assertion_id) references memory.assertions(tenant_id, assertion_id) on delete restrict
);

create table memory.assertion_supersessions (
  tenant_id uuid not null,
  superseded_assertion_id uuid not null,
  successor_assertion_id uuid not null,
  reason text not null,
  created_at timestamptz not null default now(),
  created_by_binding_id uuid,
  primary key (tenant_id, superseded_assertion_id),
  unique (tenant_id, successor_assertion_id, superseded_assertion_id),
  foreign key (tenant_id, superseded_assertion_id) references memory.assertions(tenant_id, assertion_id) on delete restrict,
  foreign key (tenant_id, successor_assertion_id) references memory.assertions(tenant_id, assertion_id) on delete restrict,
  foreign key (tenant_id, created_by_binding_id) references memory.agent_bindings(tenant_id, binding_id) on delete restrict,
  check (superseded_assertion_id <> successor_assertion_id)
);

create table memory.dream_runs (
  dream_run_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  generator_version text not null,
  input_after timestamptz,
  input_before timestamptz not null,
  input_hash bytea not null check (octet_length(input_hash) = 32),
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  status text not null check (status in ('running', 'completed', 'failed')),
  error_summary text
);

create table memory.dream_proposals (
  proposal_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null,
  dream_run_id uuid not null references memory.dream_runs(dream_run_id) on delete restrict,
  proposal_kind memory.dream_proposal_kind not null,
  status memory.dream_proposal_status not null default 'open',
  input_assertion_ids uuid[] not null check (cardinality(input_assertion_ids) > 0),
  input_hash bytea not null check (octet_length(input_hash) = 32),
  rationale text not null,
  proposed_payload jsonb not null default '{}'::jsonb,
  reviewed_by text,
  reviewed_at timestamptz,
  applied_assertion_id uuid,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, reviewed_by) references memory.principals(tenant_id, principal_id) on delete restrict,
  foreign key (tenant_id, applied_assertion_id) references memory.assertions(tenant_id, assertion_id) on delete restrict,
  check ((status = 'open' and reviewed_at is null) or (status <> 'open' and reviewed_at is not null)),
  check (status <> 'applied' or applied_assertion_id is not null)
);

create table memory.audit_events (
  audit_event_id uuid primary key default extensions.gen_random_uuid(),
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  actor_binding_id uuid,
  action text not null,
  object_type text not null,
  object_id uuid,
  occurred_at timestamptz not null default now(),
  request_id text,
  details jsonb not null default '{}'::jsonb,
  foreign key (tenant_id, actor_binding_id) references memory.agent_bindings(tenant_id, binding_id) on delete restrict
);

create index assertions_current_scope_idx on memory.assertions
  (tenant_id, principal_id, house_id, client_scope, task_scope, recorded_at desc)
  where status = 'active';
create index assertions_temporal_idx on memory.assertions
  (tenant_id, effective_from, effective_to, recorded_at desc);
create index assertions_content_idx on memory.assertions using gin (content_tsv);
create index assertion_evidence_receipt_idx on memory.assertion_evidence (receipt_id);
create index pricing_outcomes_outcome_idx on memory.pricing_outcomes (tenant_id, outcome);
create index assertion_embeddings_model_idx on memory.assertion_embeddings (tenant_id, model_id, generated_at desc);
create index source_receipts_scope_idx on memory.source_receipts
  (tenant_id, house_id, client_scope, task_scope, source_recorded_at desc);
create index capability_grants_lookup_idx on memory.capability_grants
  (tenant_id, binding_id, action, expires_at) where revoked_at is null;

create or replace function memory.current_tenant_id()
returns uuid language sql stable as $$
  select nullif(current_setting('memory.tenant_id', true), '')::uuid
$$;

create or replace function memory.current_binding_id()
returns uuid language sql stable as $$
  select nullif(current_setting('memory.binding_id', true), '')::uuid
$$;

create or replace function memory.is_admin(p_tenant_id uuid)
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
      on binding.tenant_id = capability.tenant_id and binding.binding_id = capability.binding_id
    where capability.tenant_id = p_tenant_id
      and capability.binding_id = memory.current_binding_id()
      and capability.action = 'admin'
      and capability.revoked_at is null
      and (capability.expires_at is null or capability.expires_at > now())
      and binding.status = 'active'
  )
$$;

create or replace function memory.can_access(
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
      on binding.tenant_id = capability.tenant_id and binding.binding_id = capability.binding_id
    where capability.tenant_id = p_tenant_id
      and capability.binding_id = memory.current_binding_id()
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

create or replace function memory.authenticate_credential(
  p_credential text,
  p_audience text
)
returns table (tenant_id uuid, binding_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if char_length(p_credential) < 32 or char_length(p_audience) = 0 then
    raise exception 'Invalid or expired credential' using errcode = '28000';
  end if;

  return query
  select issuance.tenant_id, issuance.binding_id
  from memory.credential_issuances issuance
  join memory.agent_bindings binding
    on binding.tenant_id = issuance.tenant_id
   and binding.binding_id = issuance.binding_id
  where issuance.status = 'active'
    and issuance.revoked_at is null
    and (issuance.expires_at is null or issuance.expires_at > now())
    and issuance.audience = p_audience
    and binding.status = 'active'
    and extensions.crypt(p_credential, issuance.credential_hash) = issuance.credential_hash;

  if not found then
    raise exception 'Invalid or expired credential' using errcode = '28000';
  end if;
end;
$$;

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

  insert into memory.assertion_supersessions (
    tenant_id, superseded_assertion_id, successor_assertion_id, reason, created_by_binding_id
  ) values (
    prior_assertion.tenant_id, prior_assertion.assertion_id, successor_assertion.assertion_id, trim(p_reason), memory.current_binding_id()
  );

  update memory.assertions
  set status = 'superseded',
      effective_to = least(coalesce(effective_to, now()), now())
  where tenant_id = prior_assertion.tenant_id
    and assertion_id = prior_assertion.assertion_id;

  insert into memory.assertion_events (
    tenant_id, assertion_id, event_kind, actor_binding_id, reason, replacement_assertion_id
  ) values (
    prior_assertion.tenant_id, prior_assertion.assertion_id, 'superseded', memory.current_binding_id(), trim(p_reason), successor_assertion.assertion_id
  );
end;
$$;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'memory_gateway') then
    create role memory_gateway nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
  end if;
end;
$$;

-- BEGIN instance settings (kept byte-identical in 0001_canonical.sql and
-- 0008_generalize_instance.sql; contract.test.mjs enforces it)
--
-- One install serves one business. Which tenant that is, and which human
-- principal owns it, is configuration held in this single row, never a
-- literal in a policy or function. Every function that writes or reads "the
-- owner's" facts asks memory.owner_principal(); provisioning asks
-- memory.instance_tenant_id(). Until memory.bootstrap_instance has run there is
-- no owner, so every owner comparison is null and nothing is readable or
-- writable: the instance starts closed.
create table if not exists memory.instance_settings (
  singleton boolean primary key default true check (singleton),
  tenant_id uuid not null references memory.tenants(tenant_id) on delete restrict,
  owner_principal_id text not null,
  bootstrapped_at timestamptz not null default now(),
  foreign key (tenant_id, owner_principal_id) references memory.principals(tenant_id, principal_id) on delete restrict
);

alter table memory.instance_settings enable row level security;
alter table memory.instance_settings force row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'memory' and tablename = 'instance_settings' and policyname = 'instance_settings_admin_only'
  ) then
    create policy instance_settings_admin_only on memory.instance_settings
      using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
  end if;
end;
$$;

-- Null before bootstrap, which makes every owner-scoped check deny.
create or replace function memory.owner_principal()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select settings.owner_principal_id
  from memory.instance_settings settings
  where settings.singleton
$$;

-- Raises before bootstrap, so provisioning fails loudly instead of guessing.
create or replace function memory.instance_tenant_id()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  resolved uuid;
begin
  select settings.tenant_id into resolved
  from memory.instance_settings settings
  where settings.singleton;
  if resolved is null then
    raise exception 'This memory instance has not been bootstrapped; run memory.bootstrap_instance first'
      using errcode = '55000';
  end if;
  return resolved;
end;
$$;

-- Seeds the tenant, its owner and its houses. Owner-only: no grant to the
-- gateway. Calling it again with the same tenant and owner is a no-op apart
-- from adding any new houses; a different tenant or owner is refused.
-- p_houses is a JSON array of {"slug": ..., "display_name": ...} objects (or
-- bare slug strings). The 'unassigned' house is always created.
create or replace function memory.bootstrap_instance(
  p_tenant_slug text,
  p_tenant_name text,
  p_owner_principal_id text,
  p_owner_display_name text,
  p_houses jsonb default '[]'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing memory.instance_settings%rowtype;
  target_tenant_id uuid;
  owner_kind memory.principal_kind;
  house jsonb;
  house_slug text;
  house_name text;
begin
  if nullif(trim(coalesce(p_tenant_slug, '')), '') is null
     or nullif(trim(coalesce(p_tenant_name, '')), '') is null
     or nullif(trim(coalesce(p_owner_principal_id, '')), '') is null
     or nullif(trim(coalesce(p_owner_display_name, '')), '') is null then
    raise exception 'Bootstrap needs a tenant slug and name and an owner id and display name' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_houses, '[]'::jsonb)) <> 'array' then
    raise exception 'p_houses must be a JSON array' using errcode = '22023';
  end if;

  select * into existing from memory.instance_settings settings where settings.singleton;
  if found then
    select tenant.tenant_id into target_tenant_id
    from memory.tenants tenant
    where tenant.tenant_id = existing.tenant_id and tenant.slug = trim(p_tenant_slug);
    if target_tenant_id is null or existing.owner_principal_id <> trim(p_owner_principal_id) then
      raise exception 'This memory instance is already bootstrapped for a different tenant or owner'
        using errcode = '55000';
    end if;
  else
    insert into memory.tenants (slug, display_name)
    values (trim(p_tenant_slug), trim(p_tenant_name))
    on conflict (slug) do nothing;
    select tenant.tenant_id into strict target_tenant_id
    from memory.tenants tenant where tenant.slug = trim(p_tenant_slug);

    insert into memory.principals (tenant_id, principal_id, kind, display_name)
    values (target_tenant_id, trim(p_owner_principal_id), 'human', trim(p_owner_display_name))
    on conflict (tenant_id, principal_id) do nothing;
    select principal.kind into strict owner_kind
    from memory.principals principal
    where principal.tenant_id = target_tenant_id and principal.principal_id = trim(p_owner_principal_id);
    if owner_kind <> 'human' then
      raise exception 'The owner principal must be a human, not %', owner_kind using errcode = '22023';
    end if;

    insert into memory.instance_settings (tenant_id, owner_principal_id)
    values (target_tenant_id, trim(p_owner_principal_id));
  end if;

  insert into memory.houses (tenant_id, slug, display_name)
  values (target_tenant_id, 'unassigned', 'Unassigned')
  on conflict (tenant_id, slug) do nothing;

  for house in select value from jsonb_array_elements(coalesce(p_houses, '[]'::jsonb))
  loop
    if jsonb_typeof(house) = 'string' then
      house_slug := trim(house #>> '{}');
      house_name := house_slug;
    else
      house_slug := trim(coalesce(house ->> 'slug', ''));
      house_name := trim(coalesce(house ->> 'display_name', house ->> 'slug', ''));
    end if;
    if house_slug = '' then
      raise exception 'Every house needs a slug' using errcode = '22023';
    end if;
    insert into memory.houses (tenant_id, slug, display_name)
    values (target_tenant_id, house_slug, house_name)
    on conflict (tenant_id, slug) do nothing;
  end loop;

  return target_tenant_id;
end;
$$;

revoke all on function memory.owner_principal() from public;
revoke all on function memory.instance_tenant_id() from public;
revoke all on function memory.bootstrap_instance(text, text, text, text, jsonb) from public;
-- Policies that compare against the owner run with the caller's privileges.
grant execute on function memory.owner_principal() to memory_gateway;

comment on table memory.instance_settings is
  'Single row: the tenant this install serves and the human principal who owns it. Written by memory.bootstrap_instance.';
comment on function memory.bootstrap_instance(text, text, text, text, jsonb) is
  'Owner-only, idempotent seed of tenant, owner principal and houses. Refuses a second bootstrap for a different tenant or owner.';
-- END instance settings

alter table memory.tenants enable row level security;
alter table memory.principals enable row level security;
alter table memory.houses enable row level security;
alter table memory.entities enable row level security;
alter table memory.entity_house_assignments enable row level security;
alter table memory.agent_bindings enable row level security;
alter table memory.credential_issuances enable row level security;
alter table memory.capability_grants enable row level security;
alter table memory.source_receipts enable row level security;
alter table memory.assertions enable row level security;
alter table memory.assertion_evidence enable row level security;
alter table memory.embedding_models enable row level security;
alter table memory.assertion_embeddings enable row level security;
alter table memory.assertion_events enable row level security;
alter table memory.pricing_outcomes enable row level security;
alter table memory.assertion_supersessions enable row level security;
alter table memory.dream_runs enable row level security;
alter table memory.dream_proposals enable row level security;
alter table memory.audit_events enable row level security;

alter table memory.tenants force row level security;
alter table memory.principals force row level security;
alter table memory.houses force row level security;
alter table memory.entities force row level security;
alter table memory.entity_house_assignments force row level security;
alter table memory.agent_bindings force row level security;
alter table memory.credential_issuances force row level security;
alter table memory.capability_grants force row level security;
alter table memory.source_receipts force row level security;
alter table memory.assertions force row level security;
alter table memory.assertion_evidence force row level security;
alter table memory.embedding_models force row level security;
alter table memory.assertion_embeddings force row level security;
alter table memory.assertion_events force row level security;
alter table memory.pricing_outcomes force row level security;
alter table memory.assertion_supersessions force row level security;
alter table memory.dream_runs force row level security;
alter table memory.dream_proposals force row level security;
alter table memory.audit_events force row level security;

create policy tenant_admin_only on memory.tenants
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy principal_admin_only on memory.principals
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy house_admin_only on memory.houses
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy entity_read_scoped on memory.entities for select
  using (memory.can_access('read', tenant_id, memory.owner_principal(), null, entity_id, null, null, 'internal'));
create policy entity_write_admin on memory.entities
  for all using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy entity_assignment_admin_only on memory.entity_house_assignments
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy binding_admin_only on memory.agent_bindings
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy credential_admin_only on memory.credential_issuances
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy capability_admin_only on memory.capability_grants
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy source_receipt_scoped on memory.source_receipts
  using (memory.can_access('read', tenant_id, memory.owner_principal(), house_id, null, client_scope, task_scope, content_classification))
  with check (memory.can_access('write', tenant_id, memory.owner_principal(), house_id, null, client_scope, task_scope, content_classification));
create policy assertion_scoped on memory.assertions
  using (memory.can_access('read', tenant_id, principal_id, house_id, entity_id, client_scope, task_scope, sensitivity))
  with check (memory.can_access('write', tenant_id, principal_id, house_id, entity_id, client_scope, task_scope, sensitivity));
create policy assertion_evidence_scoped on memory.assertion_evidence for select
  using (exists (
    select 1 from memory.assertions assertion
    where assertion.tenant_id = assertion_evidence.tenant_id
      and assertion.assertion_id = assertion_evidence.assertion_id
      and memory.can_access('read', assertion.tenant_id, assertion.principal_id, assertion.house_id, assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity)
  ));
create policy embedding_model_admin_only on memory.embedding_models
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy assertion_embedding_scoped on memory.assertion_embeddings for select
  using (exists (
    select 1 from memory.assertions assertion
    where assertion.tenant_id = assertion_embeddings.tenant_id
      and assertion.assertion_id = assertion_embeddings.assertion_id
      and memory.can_access('read', assertion.tenant_id, assertion.principal_id, assertion.house_id, assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity)
  ));
create policy assertion_event_scoped on memory.assertion_events for select
  using (exists (
    select 1 from memory.assertions assertion
    where assertion.tenant_id = assertion_events.tenant_id
      and assertion.assertion_id = assertion_events.assertion_id
      and memory.can_access('read', assertion.tenant_id, assertion.principal_id, assertion.house_id, assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity)
  ));
create policy pricing_outcome_scoped on memory.pricing_outcomes for select
  using (exists (
    select 1 from memory.assertions assertion
    where assertion.tenant_id = pricing_outcomes.tenant_id
      and assertion.assertion_id = pricing_outcomes.assertion_id
      and memory.can_access('read', assertion.tenant_id, assertion.principal_id, assertion.house_id, assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity)
  ));
create policy supersession_scoped on memory.assertion_supersessions for select
  using (exists (
    select 1 from memory.assertions assertion
    where assertion.tenant_id = assertion_supersessions.tenant_id
      and assertion.assertion_id = assertion_supersessions.superseded_assertion_id
      and memory.can_access('read', assertion.tenant_id, assertion.principal_id, assertion.house_id, assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity)
  ));
create policy dream_admin_only on memory.dream_runs
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy dream_proposal_admin_only on memory.dream_proposals
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));
create policy audit_admin_only on memory.audit_events
  using (memory.is_admin(tenant_id)) with check (memory.is_admin(tenant_id));

revoke all on all tables in schema memory from public;
revoke all on all sequences in schema memory from public;
revoke all on all functions in schema memory from public;
alter default privileges in schema memory revoke execute on functions from public;
grant usage on schema memory to memory_gateway;
grant execute on function memory.current_tenant_id() to memory_gateway;
grant execute on function memory.current_binding_id() to memory_gateway;
grant execute on function memory.is_admin(uuid) to memory_gateway;
grant execute on function memory.can_access(
  memory.capability_action, uuid, text, uuid, uuid, text, text, memory.sensitivity_kind
) to memory_gateway;
grant execute on function memory.authenticate_credential(text, text) to memory_gateway;
grant execute on function memory.supersede_assertion(uuid, uuid, text) to memory_gateway;


create view memory.current_assertions
with (security_invoker = true)
as
select assertion.*
from memory.assertions assertion
where assertion.status = 'active'
  and assertion.effective_from <= now()
  and (assertion.effective_to is null or assertion.effective_to > now())
  and not exists (
    select 1
    from memory.assertion_supersessions supersession
    where supersession.tenant_id = assertion.tenant_id
      and supersession.superseded_assertion_id = assertion.assertion_id
  );

comment on schema memory is 'Standalone canonical agent memory for one business. No legacy Myco tables are used.';
comment on table memory.assertions is 'Immutable factual atoms. Corrections are new assertions joined by a supersession event.';
comment on function memory.supersede_assertion(uuid, uuid, text) is 'Authority-aware correction path. It never replaces a fact because it is merely newer.';
comment on function memory.authenticate_credential(text, text) is 'Server-side credential verifier. It returns only the bound tenant and agent binding.';
comment on table memory.source_receipts is 'Immutable source metadata and digest only. Raw source bodies belong in protected storage, not the ledger.';
comment on table memory.assertion_embeddings is 'Rebuildable semantic index keyed to an assertion and embedding-model version.';
comment on table memory.dream_proposals is 'Derived suggestions only. A Dream run cannot modify canonical assertions.';
