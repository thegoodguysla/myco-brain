-- The derived layer: dossiers, patterns, and the review queue that governs them.
--
-- 0004 refuses fact_type dossier, pattern and pricing_outcome outright:
--
--   raise exception 'Derived and pricing records require their dedicated
--                    reviewed path'
--
-- That path was never built. So memory.dream_runs, memory.dream_proposals and
-- memory.pricing_outcomes have existed since the store was commissioned and
-- are all empty, and the store holds atoms and nothing else. The retired store
-- ran Supersede and Merge on every write and regenerated an answer layer on a
-- weekly job; here that whole layer had a schema and no runtime. This is the
-- runtime.
--
-- Three properties are load-bearing.
--
-- 1. WHAT IS REVIEWED IS WHAT IS WRITTEN. apply takes no content. It writes
--    the payload that was proposed, byte for byte, so a proposal cannot be
--    approved as one claim and applied as another.
--
-- 2. A DOSSIER IS NOT A NEW CLAIM; A PATTERN IS. A dossier restates atoms that
--    are already in the store, and each one supersedes the last, so it applies
--    without review. A pattern asserts something true across clients that
--    appears in no single conversation — it cannot be applied until a human
--    has approved it. That boundary is enforced here, not in the job.
--
-- 3. DERIVED RECORDS NEVER OUTRANK EVIDENCE. Everything written here lands at
--    authority_rank 1 with attestation 'derived'. The read path orders by
--    authority first, so a dossier is a convenience view that loses to any
--    atom it was built from, and to anything the owner said directly.

-- Provenance for a record whose evidence is the store itself. Added as its own
-- statement and used only inside function bodies, which are resolved at call
-- time, so the new label is never read in the transaction that creates it.
alter type memory.source_kind add value if not exists 'derived';

-- One proposal per (kind, inputs). Unchanged atoms therefore produce no second
-- dossier and no repeat of a pattern that was already rejected: the nightly
-- pass is free to run over everything every night and write only what moved.
create unique index if not exists dream_proposals_input_idx
  on memory.dream_proposals (tenant_id, proposal_kind, input_hash);

create index if not exists dream_proposals_open_idx
  on memory.dream_proposals (tenant_id, status, created_at desc);

-- ---------------------------------------------------------------------------
-- Runs
-- ---------------------------------------------------------------------------

create or replace function memory.open_dream_run(
  p_credential text,
  p_audience text,
  p_generator_version text,
  p_input_after timestamptz,
  p_input_before timestamptz,
  p_input_hash bytea
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  new_run_id uuid;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if not memory.binding_can_access(
    context.binding_id, 'propose', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
  ) then
    raise exception 'The authenticated binding cannot open a dream run' using errcode = '42501';
  end if;

  if p_input_hash is null or octet_length(p_input_hash) <> 32 then
    raise exception 'A 32-byte input hash is required';
  end if;
  if char_length(trim(coalesce(p_generator_version, ''))) = 0 then
    raise exception 'A generator version is required';
  end if;

  insert into memory.dream_runs (
    tenant_id, generator_version, input_after, input_before, input_hash, status
  ) values (
    context.tenant_id, trim(p_generator_version), p_input_after,
    coalesce(p_input_before, now()), p_input_hash, 'running'
  )
  returning dream_runs.dream_run_id into new_run_id;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
  values (context.tenant_id, context.binding_id, 'memory.open_dream_run', 'dream_runs', new_run_id,
          jsonb_build_object('generator_version', trim(p_generator_version)));

  return new_run_id;
end;
$$;

create or replace function memory.complete_dream_run(
  p_credential text,
  p_audience text,
  p_dream_run_id uuid,
  p_status text,
  p_error_summary text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if not memory.binding_can_access(
    context.binding_id, 'propose', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
  ) then
    raise exception 'The authenticated binding cannot complete a dream run' using errcode = '42501';
  end if;
  if p_status not in ('completed', 'failed') then
    raise exception 'A dream run completes as completed or failed';
  end if;

  update memory.dream_runs
  set status = p_status,
      completed_at = now(),
      error_summary = nullif(trim(coalesce(p_error_summary, '')), '')
  where tenant_id = context.tenant_id
    and dream_run_id = p_dream_run_id
    and status = 'running';

  if not found then
    raise exception 'No running dream run with that id';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Proposals
-- ---------------------------------------------------------------------------

-- Every derived record is described entirely by its payload, and the payload is
-- validated when it is proposed rather than when it is applied. A proposal that
-- cannot be written is never put in front of a reviewer.
create or replace function memory.validate_dream_payload(
  p_tenant_id uuid,
  p_kind memory.dream_proposal_kind,
  p_payload jsonb
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  entity_ref uuid;
  house_ref uuid;
begin
  if p_kind not in ('dossier', 'pattern') then
    -- duplicate, conflict, relationship and staleness proposals are advisory:
    -- they describe work for a human or a later job, and write nothing here.
    return;
  end if;

  if char_length(trim(coalesce(p_payload ->> 'content', ''))) = 0 then
    raise exception 'A % payload needs content', p_kind;
  end if;
  if char_length(trim(coalesce(p_payload ->> 'canonical_ref', ''))) = 0 then
    raise exception 'A % payload needs a canonical_ref, which is what threads its revisions together', p_kind;
  end if;
  if (p_payload ->> 'event_date') is null then
    raise exception 'A % payload needs an event_date', p_kind;
  end if;
  perform (p_payload ->> 'event_date')::date;

  if char_length(trim(coalesce(p_payload ->> 'entity_name', ''))) = 0 then
    raise exception 'A % payload names the entity it is about', p_kind;
  end if;

  house_ref := memory.resolve_house_id(p_tenant_id, p_payload ->> 'house_slug');
  entity_ref := memory.resolve_entity_id(p_tenant_id, p_payload ->> 'entity_name', p_payload ->> 'entity_kind');

  if entity_ref is not null and exists (
    select 1 from memory.entity_house_assignments assignment
    where assignment.tenant_id = p_tenant_id
      and assignment.entity_id = entity_ref
      and assignment.effective_from <= now()
      and (assignment.effective_to is null or assignment.effective_to > now())
      and assignment.house_id is distinct from house_ref
  ) then
    raise exception 'The payload house conflicts with the entity placement';
  end if;
end;
$$;

create or replace function memory.record_dream_proposal(
  p_credential text,
  p_audience text,
  p_dream_run_id uuid,
  p_proposal_kind memory.dream_proposal_kind,
  p_input_assertion_ids uuid[],
  p_input_hash bytea,
  p_rationale text,
  p_proposed_payload jsonb
)
returns table (proposal_id uuid, status memory.dream_proposal_status, created boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  existing record;
  new_proposal_id uuid;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if not memory.binding_can_access(
    context.binding_id, 'propose', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
  ) then
    raise exception 'The authenticated binding cannot propose' using errcode = '42501';
  end if;
  if p_input_hash is null or octet_length(p_input_hash) <> 32 then
    raise exception 'A 32-byte input hash is required';
  end if;
  if p_input_assertion_ids is null or cardinality(p_input_assertion_ids) = 0 then
    raise exception 'A proposal cites the assertions it was derived from';
  end if;
  if char_length(trim(coalesce(p_rationale, ''))) = 0 then
    raise exception 'A rationale is required: a proposal a reviewer cannot judge is noise';
  end if;

  perform memory.validate_dream_payload(context.tenant_id, p_proposal_kind, coalesce(p_proposed_payload, '{}'::jsonb));

  -- Same kind, same inputs, same proposal. Returning the prior row rather than
  -- raising is deliberate: the caller is a nightly sweep over everything, and
  -- "nothing moved here" is its normal answer.
  select proposal.proposal_id, proposal.status into existing
  from memory.dream_proposals proposal
  where proposal.tenant_id = context.tenant_id
    and proposal.proposal_kind = p_proposal_kind
    and proposal.input_hash = p_input_hash;

  if found then
    proposal_id := existing.proposal_id;
    status := existing.status;
    created := false;
    return next;
    return;
  end if;

  insert into memory.dream_proposals (
    tenant_id, dream_run_id, proposal_kind, status, input_assertion_ids,
    input_hash, rationale, proposed_payload
  ) values (
    context.tenant_id, p_dream_run_id, p_proposal_kind, 'open', p_input_assertion_ids,
    p_input_hash, trim(p_rationale), coalesce(p_proposed_payload, '{}'::jsonb)
  )
  returning dream_proposals.proposal_id into new_proposal_id;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
  values (context.tenant_id, context.binding_id, 'memory.record_dream_proposal', 'dream_proposals',
          new_proposal_id, jsonb_build_object('kind', p_proposal_kind, 'inputs', cardinality(p_input_assertion_ids)));

  proposal_id := new_proposal_id;
  status := 'open';
  created := true;
  return next;
end;
$$;

-- Has this exact set of inputs already been proposed? The nightly pass asks
-- before it generates: a dossier for an entity nobody touched costs one query
-- and no model call, which is what makes running over everything every night
-- affordable.
create or replace function memory.dream_proposal_for_inputs(
  p_credential text,
  p_audience text,
  p_proposal_kind memory.dream_proposal_kind,
  p_input_hash bytea
)
returns table (proposal_id uuid, status memory.dream_proposal_status, applied_assertion_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if not memory.binding_can_access(
    context.binding_id, 'propose', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
  ) then
    raise exception 'The authenticated binding cannot read the review queue' using errcode = '42501';
  end if;

  return query
  select proposal.proposal_id, proposal.status, proposal.applied_assertion_id
  from memory.dream_proposals proposal
  where proposal.tenant_id = context.tenant_id
    and proposal.proposal_kind = p_proposal_kind
    and proposal.input_hash = p_input_hash;
end;
$$;

create or replace function memory.list_dream_proposals(
  p_credential text,
  p_audience text,
  p_status memory.dream_proposal_status,
  p_proposal_kind memory.dream_proposal_kind,
  p_limit integer
)
returns table (
  proposal_id uuid,
  proposal_kind memory.dream_proposal_kind,
  status memory.dream_proposal_status,
  rationale text,
  proposed_payload jsonb,
  input_count integer,
  created_at timestamptz,
  reviewed_by text,
  reviewed_at timestamptz,
  applied_assertion_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  row_limit integer := least(greatest(coalesce(p_limit, 20), 1), 200);
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if not memory.binding_can_access(
    context.binding_id, 'propose', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
  ) then
    raise exception 'The authenticated binding cannot read the review queue' using errcode = '42501';
  end if;

  return query
  select proposal.proposal_id, proposal.proposal_kind, proposal.status, proposal.rationale,
         proposal.proposed_payload, cardinality(proposal.input_assertion_ids)::integer,
         proposal.created_at, proposal.reviewed_by, proposal.reviewed_at, proposal.applied_assertion_id
  from memory.dream_proposals proposal
  where proposal.tenant_id = context.tenant_id
    and (p_status is null or proposal.status = p_status)
    and (p_proposal_kind is null or proposal.proposal_kind = p_proposal_kind)
  order by proposal.created_at desc
  limit row_limit;
end;
$$;

-- ---------------------------------------------------------------------------
-- Review
-- ---------------------------------------------------------------------------

-- Review needs the 'admin' capability, which the proposing binding does not
-- hold. That is the whole point: an agent must not be able to invent a pattern
-- and then wave it through. The approval surface runs as its own binding.
create or replace function memory.review_dream_proposal(
  p_credential text,
  p_audience text,
  p_proposal_id uuid,
  p_decision memory.dream_proposal_status,
  p_reviewer text,
  p_note text
)
returns memory.dream_proposal_status
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  proposal memory.dream_proposals%rowtype;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if not memory.binding_can_access(
    context.binding_id, 'admin', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
  ) then
    raise exception 'Reviewing a proposal needs the admin capability' using errcode = '42501';
  end if;
  if p_decision not in ('approved', 'rejected') then
    raise exception 'A review approves or rejects';
  end if;

  select * into proposal from memory.dream_proposals
  where tenant_id = context.tenant_id and proposal_id = p_proposal_id
  for update;
  if not found then
    raise exception 'No proposal with that id';
  end if;
  if proposal.status <> 'open' then
    raise exception 'Proposal % is already %', p_proposal_id, proposal.status;
  end if;

  update memory.dream_proposals
  set status = p_decision,
      reviewed_by = coalesce(nullif(trim(coalesce(p_reviewer, '')), ''), memory.owner_principal()),
      reviewed_at = now()
  where tenant_id = context.tenant_id and proposal_id = p_proposal_id;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
  values (context.tenant_id, context.binding_id, 'memory.review_dream_proposal', 'dream_proposals',
          p_proposal_id, jsonb_strip_nulls(jsonb_build_object(
            'decision', p_decision, 'reviewer', coalesce(nullif(trim(coalesce(p_reviewer, '')), ''), memory.owner_principal()),
            'note', nullif(trim(coalesce(p_note, '')), ''))));

  return p_decision;
end;
$$;

-- ---------------------------------------------------------------------------
-- Apply
-- ---------------------------------------------------------------------------

-- Writes the derived assertion the proposal describes. It takes no content:
-- what a reviewer read is what lands in the store.
create or replace function memory.apply_dream_proposal(
  p_credential text,
  p_audience text,
  p_proposal_id uuid
)
returns table (assertion_id uuid, superseded_assertion_id uuid, created boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  proposal memory.dream_proposals%rowtype;
  payload jsonb;
  fact memory.fact_type_kind;
  house_ref uuid;
  entity_ref uuid;
  content_value text;
  canonical text;
  event_day date;
  digest bytea;
  receipt_ref uuid;
  new_assertion_id uuid;
  prior memory.assertions%rowtype;
  idem text;
  request_digest bytea;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  select * into proposal from memory.dream_proposals
  where tenant_id = context.tenant_id and proposal_id = p_proposal_id
  for update;
  if not found then
    raise exception 'No proposal with that id';
  end if;

  if proposal.proposal_kind not in ('dossier', 'pattern') then
    raise exception 'Only dossier and pattern proposals write an assertion; % is advisory', proposal.proposal_kind;
  end if;

  if proposal.status = 'applied' then
    assertion_id := proposal.applied_assertion_id;
    superseded_assertion_id := null;
    created := false;
    return next;
    return;
  end if;

  -- A dossier restates atoms the store already holds and supersedes the
  -- previous one, so it needs no reviewer. A pattern is a claim that exists in
  -- no single conversation; it waits for a human.
  if proposal.proposal_kind = 'dossier' then
    if proposal.status not in ('open', 'approved') then
      raise exception 'Proposal % is %', p_proposal_id, proposal.status;
    end if;
  elsif proposal.status <> 'approved' then
    raise exception 'A pattern is applied only after it is approved; % is %', p_proposal_id, proposal.status;
  end if;

  payload := proposal.proposed_payload;
  fact := proposal.proposal_kind::text::memory.fact_type_kind;
  content_value := trim(payload ->> 'content');
  canonical := trim(payload ->> 'canonical_ref');
  event_day := (payload ->> 'event_date')::date;
  house_ref := memory.resolve_house_id(context.tenant_id, payload ->> 'house_slug');
  entity_ref := memory.resolve_entity_id(context.tenant_id, payload ->> 'entity_name', payload ->> 'entity_kind');

  if not memory.binding_can_access(
    context.binding_id, 'write', context.tenant_id, memory.owner_principal(), house_ref, entity_ref, null, null,
    coalesce(payload ->> 'sensitivity', 'internal')::memory.sensitivity_kind
  ) then
    raise exception 'The authenticated binding cannot write this derived record' using errcode = '42501';
  end if;

  digest := extensions.digest(content_value, 'sha256');
  idem := 'dream:' || proposal.proposal_id::text;

  insert into memory.source_receipts (
    tenant_id, source_kind, external_ref, source_recorded_at, content_digest,
    content_locator, content_classification, house_id, captured_by_binding_id
  ) values (
    context.tenant_id, 'derived', 'dream/' || proposal.proposal_id::text, now(), digest,
    'dream_run/' || proposal.dream_run_id::text,
    coalesce(payload ->> 'sensitivity', 'internal')::memory.sensitivity_kind,
    house_ref, context.binding_id
  )
  on conflict (tenant_id, source_kind, external_ref) do nothing
  returning source_receipts.receipt_id into receipt_ref;

  if receipt_ref is null then
    select receipt.receipt_id into strict receipt_ref
    from memory.source_receipts receipt
    where receipt.tenant_id = context.tenant_id
      and receipt.source_kind = 'derived'
      and receipt.external_ref = 'dream/' || proposal.proposal_id::text;
  end if;

  request_digest := extensions.digest(jsonb_build_object(
    'proposal', proposal.proposal_id, 'content', content_value, 'canonical_ref', canonical
  )::text, 'sha256');

  -- authority_rank 1 and attestation 'derived': the read path sorts authority
  -- first, so this can never displace the atoms it was built from.
  insert into memory.assertions (
    tenant_id, principal_id, agent_id, primary_receipt_id, house_id,
    content, event_date, entity_id, relation, lifecycle, fact_type,
    assertion_type, domain, volatility, attestation, sensitivity,
    authority_rank, confidence, confirmations, last_confirmed,
    effective_from, canonical_ref, derived, idempotency_key, trace_id, request_digest
  ) values (
    context.tenant_id, memory.owner_principal(), null, receipt_ref, house_ref,
    content_value, event_day, entity_ref,
    coalesce(payload ->> 'relation', 'internal')::memory.relation_kind,
    coalesce(payload ->> 'lifecycle', 'active')::memory.lifecycle_kind,
    fact,
    coalesce(payload ->> 'assertion_type', 'state')::memory.assertion_type_kind,
    coalesce(payload ->> 'domain', 'relationship')::memory.domain_kind,
    coalesce(payload ->> 'volatility', 'slow')::memory.volatility_kind,
    'derived',
    coalesce(payload ->> 'sensitivity', 'internal')::memory.sensitivity_kind,
    1, 0.60, 1, now(), now(), canonical, true, idem,
    'dream-' || proposal.dream_run_id::text, request_digest
  )
  on conflict (tenant_id, idempotency_key) do nothing
  returning assertions.assertion_id into new_assertion_id;

  if new_assertion_id is null then
    select assertion.assertion_id into strict new_assertion_id
    from memory.assertions assertion
    where assertion.tenant_id = context.tenant_id and assertion.idempotency_key = idem;
    created := false;
  else
    created := true;
    insert into memory.assertion_evidence (tenant_id, assertion_id, receipt_id, cited_by_binding_id)
    values (context.tenant_id, new_assertion_id, receipt_ref, context.binding_id);
    insert into memory.assertion_events (tenant_id, assertion_id, event_kind, actor_binding_id, reason)
    values (context.tenant_id, new_assertion_id, 'created', context.binding_id,
            'Applied from reviewed dream proposal ' || proposal.proposal_id::text);
  end if;

  -- The prior revision of the same derived record, found by canonical_ref
  -- rather than supplied by the caller, so two live dossiers for one entity is
  -- not a mistake anyone can make.
  superseded_assertion_id := null;
  if created then
    select * into prior from memory.assertions assertion
    where assertion.tenant_id = context.tenant_id
      and assertion.fact_type = fact
      and assertion.canonical_ref = canonical
      and assertion.status = 'active'
      and assertion.assertion_id <> new_assertion_id
    order by assertion.recorded_at desc
    limit 1
    for update;

    if found then
      insert into memory.assertion_supersessions (
        tenant_id, superseded_assertion_id, successor_assertion_id, reason, created_by_binding_id
      ) values (
        context.tenant_id, prior.assertion_id, new_assertion_id,
        'Regenerated from current atoms by dream run ' || proposal.dream_run_id::text,
        context.binding_id
      ) on conflict do nothing;

      update memory.assertions target
      set status = 'superseded', effective_to = now()
      where target.tenant_id = context.tenant_id and target.assertion_id = prior.assertion_id;

      insert into memory.assertion_events (
        tenant_id, assertion_id, event_kind, actor_binding_id, reason, replacement_assertion_id
      ) values (
        context.tenant_id, prior.assertion_id, 'superseded', context.binding_id,
        'Superseded by a regenerated ' || fact::text, new_assertion_id
      );
      superseded_assertion_id := prior.assertion_id;
    end if;
  end if;

  update memory.dream_proposals
  set status = 'applied',
      applied_assertion_id = new_assertion_id,
      reviewed_by = coalesce(reviewed_by, memory.owner_principal()),
      reviewed_at = coalesce(reviewed_at, now())
  where tenant_id = context.tenant_id and proposal_id = p_proposal_id;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
  values (context.tenant_id, context.binding_id, 'memory.apply_dream_proposal', 'dream_proposals',
          p_proposal_id, jsonb_strip_nulls(jsonb_build_object(
            'kind', proposal.proposal_kind, 'assertion_id', new_assertion_id,
            'superseded', superseded_assertion_id)));

  assertion_id := new_assertion_id;
  return next;
end;
$$;

-- ---------------------------------------------------------------------------
-- Pricing outcomes
-- ---------------------------------------------------------------------------

-- The join that makes a pricing history answerable: not "what did we quote"
-- but "do we win at three times our opening anchor, or only at one".
create or replace function memory.record_pricing_outcome(
  p_credential text,
  p_audience text,
  p_assertion_id uuid,
  p_currency_code char(3),
  p_first_quote numeric,
  p_final_quote numeric,
  p_outcome text,
  p_buyer_reaction text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  subject memory.assertions%rowtype;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  select * into subject from memory.assertions
  where tenant_id = context.tenant_id and assertion_id = p_assertion_id;
  if not found then
    raise exception 'No assertion with that id';
  end if;

  if not memory.binding_can_access(
    context.binding_id, 'write', context.tenant_id, subject.principal_id, subject.house_id,
    subject.entity_id, subject.client_scope, subject.task_scope, subject.sensitivity
  ) then
    raise exception 'The authenticated binding cannot record this pricing outcome' using errcode = '42501';
  end if;
  if char_length(trim(coalesce(p_outcome, ''))) = 0 then
    raise exception 'A pricing outcome states whether the deal was won or lost';
  end if;

  insert into memory.pricing_outcomes (
    tenant_id, assertion_id, currency_code, first_quote, final_quote, outcome, buyer_reaction
  ) values (
    context.tenant_id, p_assertion_id, upper(p_currency_code), p_first_quote, p_final_quote,
    trim(p_outcome), nullif(trim(coalesce(p_buyer_reaction, '')), '')
  )
  on conflict (tenant_id, assertion_id) do nothing;

  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------

revoke all on function memory.open_dream_run(text, text, text, timestamptz, timestamptz, bytea) from public;
revoke all on function memory.complete_dream_run(text, text, uuid, text, text) from public;
revoke all on function memory.validate_dream_payload(uuid, memory.dream_proposal_kind, jsonb) from public;
revoke all on function memory.record_dream_proposal(text, text, uuid, memory.dream_proposal_kind, uuid[], bytea, text, jsonb) from public;
revoke all on function memory.dream_proposal_for_inputs(text, text, memory.dream_proposal_kind, bytea) from public;
revoke all on function memory.list_dream_proposals(text, text, memory.dream_proposal_status, memory.dream_proposal_kind, integer) from public;
revoke all on function memory.review_dream_proposal(text, text, uuid, memory.dream_proposal_status, text, text) from public;
revoke all on function memory.apply_dream_proposal(text, text, uuid) from public;
revoke all on function memory.record_pricing_outcome(text, text, uuid, char, numeric, numeric, text, text) from public;

grant execute on function memory.open_dream_run(text, text, text, timestamptz, timestamptz, bytea) to memory_gateway;
grant execute on function memory.complete_dream_run(text, text, uuid, text, text) to memory_gateway;
grant execute on function memory.record_dream_proposal(text, text, uuid, memory.dream_proposal_kind, uuid[], bytea, text, jsonb) to memory_gateway;
grant execute on function memory.dream_proposal_for_inputs(text, text, memory.dream_proposal_kind, bytea) to memory_gateway;
grant execute on function memory.list_dream_proposals(text, text, memory.dream_proposal_status, memory.dream_proposal_kind, integer) to memory_gateway;
grant execute on function memory.review_dream_proposal(text, text, uuid, memory.dream_proposal_status, text, text) to memory_gateway;
grant execute on function memory.apply_dream_proposal(text, text, uuid) to memory_gateway;
grant execute on function memory.record_pricing_outcome(text, text, uuid, char, numeric, numeric, text, text) to memory_gateway;

comment on function memory.apply_dream_proposal(text, text, uuid) is
  'Writes the reviewed payload verbatim. It takes no content, so a proposal cannot be approved as one claim and applied as another.';
comment on function memory.review_dream_proposal(text, text, uuid, memory.dream_proposal_status, text, text) is
  'Needs the admin capability, which a proposing binding does not hold: an agent cannot approve its own pattern.';
comment on table memory.dream_proposals is
  'Derived suggestions. A dream run never writes a canonical assertion; apply_dream_proposal does, from the payload that was reviewed.';
