-- Instance settings for stores created before the schema was generalized.
--
-- Earlier revisions of 0001-0006 seeded one tenant and one human owner and
-- wrote that owner's principal id and the tenant's slug into policies and
-- function bodies as literals. The current files hold both in
-- memory.instance_settings instead and seed nothing (see
-- memory.bootstrap_instance in 0001).
--
-- Apply this file to every store, in order after 0006. It runs in one
-- transaction and is safe to apply more than once.
--
--   * A store built from the current files already has instance_settings, so
--     the re-declarations below change nothing and the upgrade step is
--     skipped. Bootstrap such a store with memory.bootstrap_instance, before
--     or after this file.
--
--   * A store built from the earlier files gets the settings row, derived
--     from its own rows rather than assumed:
--       tenant  the only tenant in the store;
--       owner   the one principal recorded as created_by / issued_by /
--               granted_by on bindings, credentials and grants (provisioning
--               always recorded the owner there), or, in a store with no
--               bindings yet, its only human principal.
--     Either can be pinned instead, for a store where derivation is
--     ambiguous, by setting these before running the file:
--       set memory.upgrade_tenant_slug = '<slug>';
--       set memory.upgrade_owner_principal = '<principal id>';
--     Then each function and the two policies that carried the owner or
--     tenant literal are redefined from their live definitions with the
--     literal replaced by memory.owner_principal() /
--     memory.instance_tenant_id(). Nothing else in a definition changes, so a
--     store that was hot-patched keeps its patch, and the result matches the
--     current files exactly. The file refuses, and rolls back, if any of
--     those definitions still carries the literal afterwards.
--
--   * Dream merges (0007_dream_merge.sql). Before 0007 was generalized, a
--     store could already carry an earlier copy of it whose functions named
--     the owner as a literal and merged open duplicate proposals without
--     review. This file adds the dream_auto_merge setting (the block below is
--     byte-identical with 0007), redefines memory.apply_dream_merge from the
--     current text, which reads that setting, and generalizes
--     revert_dream_merge and list_current_assertions like the functions
--     above. When the store it upgrades already had the autonomous merge,
--     dream_auto_merge is set to true, so merges keep working exactly as they
--     did; otherwise it stays false and merges wait for review. On a store
--     with no dream merge yet, apply 0007 before this file, as the numbering
--     says; on a current store all of this changes nothing.

begin;

select set_config(
  'memory.upgrade_from_literals',
  case when to_regclass('memory.instance_settings') is null then 'on' else 'off' end,
  true
);

-- A store from the earlier files whose apply_dream_merge predates the
-- dream_auto_merge setting merged open duplicates without review. It keeps
-- doing so after the upgrade.
select set_config(
  'memory.upgrade_dream_merge_autonomous',
  case when to_regclass('memory.instance_settings') is null
        and exists (
          select 1 from pg_proc proc
          join pg_namespace namespace on namespace.oid = proc.pronamespace
          where namespace.nspname = 'memory' and proc.proname = 'apply_dream_merge'
            and strpos(proc.prosrc, 'dream_auto_merge') = 0
        )
       then 'on' else 'off' end,
  true
);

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

-- BEGIN dream merge setting (kept byte-identical in 0007_dream_merge.sql and
-- 0008_generalize_instance.sql; contract.test.mjs enforces it)
--
-- Whether a binding holding `propose` may merge an open duplicate proposal
-- without review. Off by default. A store that has no instance_settings yet
-- (one built from the earlier files) gets the column from 0008.
do $$
begin
  if to_regclass('memory.instance_settings') is not null then
    alter table memory.instance_settings
      add column if not exists dream_auto_merge boolean not null default false;
    comment on column memory.instance_settings.dream_auto_merge is
      'When true, a binding holding propose may apply an open duplicate proposal with memory.apply_dream_merge; when false, the proposal must be approved through memory.review_dream_proposal first.';
  end if;
end;
$$;
-- END dream merge setting

-- BEGIN dream merge apply (kept byte-identical in 0007_dream_merge.sql and
-- 0008_generalize_instance.sql; contract.test.mjs enforces it)
--
-- Apply an approved duplicate proposal: retire every redundant atom in favour
-- of the survivor named in the payload.
--
-- Returns one row per redundant assertion, so a caller can report "3 of 4
-- merged, 1 already superseded elsewhere" rather than a bare success.
create or replace function memory.apply_dream_merge(
  p_credential text,
  p_audience text,
  p_proposal_id uuid,
  p_fresh_reason text default null
) returns table(redundant_assertion_id uuid, survivor_assertion_id uuid, merged boolean, skipped_reason text)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  context record;
  proposal memory.dream_proposals%rowtype;
  survivor memory.assertions%rowtype;
  prior memory.assertions%rowtype;
  member text;
  reason_text text;
  close_at timestamptz;
  merged_count integer := 0;
  merge_seq integer;
  retired jsonb := '[]'::jsonb;
  absorbed_confirmed timestamptz;
  after_row memory.assertions%rowtype;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  select * into proposal from memory.dream_proposals
  where tenant_id = context.tenant_id and proposal_id = p_proposal_id
  for update;
  if not found then
    raise exception 'No proposal with that id';
  end if;

  if proposal.proposal_kind <> 'duplicate' then
    raise exception 'apply_dream_merge applies a duplicate proposal; % is a % proposal',
      p_proposal_id, proposal.proposal_kind;
  end if;

  -- Approved through the review path, or, when the instance allows unreviewed
  -- merges, still open and applied by the job that raised it. Anything else
  -- (applied, rejected) is finished and is never re-applied.
  if proposal.status = 'open' then
    if not coalesce((select settings.dream_auto_merge
                     from memory.instance_settings settings
                     where settings.singleton), false) then
      raise exception 'Proposal % has not been reviewed: approve it with memory.review_dream_proposal, or turn on memory.instance_settings.dream_auto_merge', p_proposal_id
        using errcode = '42501';
    end if;
    if not memory.binding_can_access(
      context.binding_id, 'propose', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
    ) then
      raise exception 'Applying an unreviewed merge needs the propose capability' using errcode = '42501';
    end if;
  elsif proposal.status <> 'approved' then
    raise exception 'Proposal % is already %', p_proposal_id, proposal.status;
  end if;

  -- A proposal from an earlier night that tonight's sweep re-judged carries
  -- tonight's reason, so the audit trail says why it was applied now.
  reason_text := 'Merged as duplicate by dream run ' || proposal.dream_run_id::text
                 || ': ' || coalesce(nullif(trim(p_fresh_reason), ''),
                                     trim(proposal.proposed_payload ->> 'reason'));

  select * into survivor from memory.assertions
  where tenant_id = context.tenant_id
    and assertion_id = (proposal.proposed_payload ->> 'survivor')::uuid
  for update;
  if not found then
    raise exception 'The survivor named in the payload is not an assertion in this tenant';
  end if;
  if survivor.status <> 'active' then
    -- Merging into a retired atom would hide the group behind a fact no read
    -- returns. The proposal is stale: close it, so it stops occupying the
    -- queue, and let tonight's sweep re-raise the group from current input.
    update memory.dream_proposals
    set status = 'rejected',
        reviewed_by = coalesce(reviewed_by, context.agent_principal_id),
        reviewed_at = coalesce(reviewed_at, now())
    where tenant_id = context.tenant_id and proposal_id = p_proposal_id;
    insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
    values (context.tenant_id, context.binding_id, 'memory.apply_dream_merge', 'dream_proposals',
            p_proposal_id, jsonb_build_object('closed', 'survivor is ' || survivor.status::text));
    redundant_assertion_id := null;
    survivor_assertion_id := survivor.assertion_id;
    merged := false;
    skipped_reason := 'survivor is ' || survivor.status::text || '; proposal closed as stale';
    return next;
    return;
  end if;

  if not memory.binding_can_access(
    context.binding_id, 'write', survivor.tenant_id, survivor.principal_id, survivor.house_id,
    survivor.entity_id, survivor.client_scope, survivor.task_scope, survivor.sensitivity
  ) then
    raise exception 'The authenticated binding cannot merge into that assertion' using errcode = '42501';
  end if;

  for member in
    select jsonb_array_elements_text(proposal.proposed_payload -> 'redundant')
  loop
    redundant_assertion_id := member::uuid;
    survivor_assertion_id := survivor.assertion_id;
    merged := false;
    skipped_reason := null;

    select * into prior from memory.assertions
    where tenant_id = context.tenant_id and assertion_id = redundant_assertion_id
    for update;

    if not found then
      skipped_reason := 'not an assertion in this tenant';
      return next;
      continue;
    end if;

    -- Re-running a merge must be safe: the nightly job and a human can both
    -- reach this, and a half-applied merge is the normal recovery case.
    if prior.status <> 'active' then
      skipped_reason := 'already ' || prior.status::text;
      return next;
      continue;
    end if;

    if not memory.binding_can_access(
      context.binding_id, 'write', prior.tenant_id, prior.principal_id, prior.house_id,
      prior.entity_id, prior.client_scope, prior.task_scope, prior.sensitivity
    ) then
      raise exception 'The authenticated binding cannot retire assertion %', prior.assertion_id
        using errcode = '42501';
    end if;

    -- Identical words in two scopes are two facts. Retiring one would leave a
    -- reader of that scope with nothing, or show it a fact filed elsewhere.
    if (prior.principal_id, prior.house_id, prior.entity_id, prior.client_scope,
        prior.task_scope, prior.sensitivity, prior.fact_type, prior.assertion_type)
       is distinct from
       (survivor.principal_id, survivor.house_id, survivor.entity_id, survivor.client_scope,
        survivor.task_scope, survivor.sensitivity, survivor.fact_type, survivor.assertion_type) then
      skipped_reason := 'scope or classification differs from the survivor';
      return next;
      continue;
    end if;

    -- The same authority guard the write path and supersede_assertion enforce.
    -- Supersession follows authority, never recency: if the copy we planned to
    -- retire outranks the one we planned to keep, the merge is wrong, not the
    -- guard.
    if survivor.authority_rank < prior.authority_rank
       or (survivor.authority_rank = prior.authority_rank and survivor.confidence < prior.confidence) then
      skipped_reason := 'the survivor is lower authority or confidence than this copy';
      return next;
      continue;
    end if;
    if survivor.effective_from < prior.effective_from then
      skipped_reason := 'the survivor becomes effective before this copy';
      return next;
      continue;
    end if;

    insert into memory.assertion_supersessions (
      tenant_id, superseded_assertion_id, successor_assertion_id, reason, created_by_binding_id
    ) values (
      prior.tenant_id, prior.assertion_id, survivor.assertion_id, reason_text, context.binding_id
    ) on conflict do nothing;

    close_at := greatest(now(), survivor.effective_from);
    -- What revert_dream_merge needs to put this atom back exactly as it was.
    retired := retired || jsonb_build_array(jsonb_build_object(
      'assertion', prior.assertion_id, 'effective_to', prior.effective_to));
    absorbed_confirmed := greatest(absorbed_confirmed, prior.last_confirmed);
    update memory.assertions
    set status = 'superseded',
        effective_to = case
          when close_at > effective_from then least(coalesce(effective_to, close_at), close_at)
          else effective_to
        end
    where tenant_id = prior.tenant_id and assertion_id = prior.assertion_id;

    insert into memory.assertion_events (
      tenant_id, assertion_id, event_kind, actor_binding_id, reason, replacement_assertion_id
    ) values (
      prior.tenant_id, prior.assertion_id, 'superseded', context.binding_id, reason_text, survivor.assertion_id
    );

    merged := true;
    merged_count := merged_count + 1;
    return next;
  end loop;

  -- Nothing merged: every copy was already retired, out of scope or outranked.
  -- The proposal is finished either way, so it is closed rather than left to be
  -- retried nightly, and it is not marked applied, because nothing was.
  if merged_count = 0 then
    update memory.dream_proposals
    set status = 'rejected',
        reviewed_by = coalesce(reviewed_by, context.agent_principal_id),
        reviewed_at = coalesce(reviewed_at, now())
    where tenant_id = context.tenant_id and proposal_id = p_proposal_id;
    insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
    values (context.tenant_id, context.binding_id, 'memory.apply_dream_merge', 'dream_proposals',
            p_proposal_id, jsonb_build_object('closed', 'nothing eligible to merge'));
    return;
  end if;

  -- The surviving atom now stands for the copies folded into it. Confirmations
  -- is what the read path uses to express "several sources say this", and a
  -- merge is exactly that, discovered late. last_confirmed moves only as far as
  -- the newest confirmation among those copies: tidying the store is not
  -- evidence that anyone checked the fact again.
  update memory.assertions
  set confirmations = confirmations + merged_count,
      last_confirmed = greatest(last_confirmed, absorbed_confirmed)
  where tenant_id = context.tenant_id and assertion_id = survivor.assertion_id
  returning * into after_row;

  update memory.dream_proposals
  set status = 'applied',
      applied_assertion_id = survivor.assertion_id,
      reviewed_by = coalesce(reviewed_by, context.agent_principal_id),
      reviewed_at = coalesce(reviewed_at, now())
  where tenant_id = context.tenant_id and proposal_id = p_proposal_id;

  -- merge_seq orders the merges into one survivor. The survivor row is locked
  -- for this whole function, so the count cannot race, and equal timestamps
  -- cannot make two merges ambiguous. revert_dream_merge undoes them strictly
  -- newest first.
  select coalesce(max((e.details ->> 'merge_seq')::integer), 0) + 1 into merge_seq
  from memory.audit_events e
  where e.tenant_id = context.tenant_id and e.action = 'memory.apply_dream_merge'
    and e.details ? 'retired' and e.details ->> 'survivor' = survivor.assertion_id::text;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
  values (context.tenant_id, context.binding_id, 'memory.apply_dream_merge', 'dream_proposals',
          p_proposal_id, jsonb_build_object(
            'survivor', survivor.assertion_id, 'merged', merged_count, 'retired', retired,
            'merge_seq', merge_seq, 'reason', reason_text,
            'survivor_before', jsonb_build_object('confirmations', survivor.confirmations,
                                                  'last_confirmed', survivor.last_confirmed),
            'survivor_after', jsonb_build_object('confirmations', after_row.confirmations,
                                                 'last_confirmed', after_row.last_confirmed)));
end;
$function$;

revoke all on function memory.apply_dream_merge(text, text, uuid, text) from public;
grant execute on function memory.apply_dream_merge(text, text, uuid, text) to memory_gateway;
-- END dream merge apply

do $$
declare
  from_literals boolean := coalesce(current_setting('memory.upgrade_from_literals', true), 'off') = 'on';
  dream_autonomous boolean := coalesce(current_setting('memory.upgrade_dream_merge_autonomous', true), 'off') = 'on';
  tenant_slug text := nullif(trim(coalesce(current_setting('memory.upgrade_tenant_slug', true), '')), '');
  owner_id text := nullif(trim(coalesce(current_setting('memory.upgrade_owner_principal', true), '')), '');
  target_tenant uuid;
  candidates text[];
  owner_kind memory.principal_kind;
  owner_literal text;
  tenant_clause text;
  -- Every function and policy the earlier files wrote a literal into.
  literal_functions text[] := array[
    'provision_binding', 'grant_capability',
    'record_authenticated_source_receipt', 'record_authenticated_assertion',
    'read_authenticated_context', 'record_authenticated_memory',
    'read_authenticated_hybrid_context',
    'open_dream_run', 'complete_dream_run', 'record_dream_proposal',
    'dream_proposal_for_inputs', 'list_dream_proposals',
    'review_dream_proposal', 'apply_dream_proposal',
    'apply_dream_merge', 'revert_dream_merge', 'list_current_assertions'
  ];
  tenant_functions text[] := array['provision_binding', 'grant_capability'];
  literal_policies text[] := array['entity_read_scoped', 'source_receipt_scoped'];
  fn record;
  pol record;
  definition text;
  using_clause text;
  check_clause text;
  rewritten integer := 0;
begin
  if not from_literals then
    raise notice 'memory.instance_settings already existed; no upgrade needed';
    return;
  end if;

  -- Tenant.
  if tenant_slug is null then
    if (select count(*) from memory.tenants) <> 1 then
      raise exception 'Cannot derive the tenant: the store has % tenants; set memory.upgrade_tenant_slug',
        (select count(*) from memory.tenants);
    end if;
    select tenant.tenant_id, tenant.slug into target_tenant, tenant_slug from memory.tenants tenant;
  else
    select tenant.tenant_id into target_tenant from memory.tenants tenant where tenant.slug = tenant_slug;
    if target_tenant is null then
      raise exception 'No tenant with slug %', tenant_slug;
    end if;
  end if;

  -- Owner.
  if owner_id is null then
    select array_agg(distinct recorded.who order by recorded.who) into candidates
    from (
      select binding.created_by as who from memory.agent_bindings binding where binding.tenant_id = target_tenant
      union all
      select issuance.issued_by from memory.credential_issuances issuance where issuance.tenant_id = target_tenant
      union all
      select capability.granted_by from memory.capability_grants capability where capability.tenant_id = target_tenant
    ) recorded;
    if coalesce(cardinality(candidates), 0) = 0 then
      select array_agg(principal.principal_id order by principal.principal_id) into candidates
      from memory.principals principal
      where principal.tenant_id = target_tenant and principal.kind = 'human' and principal.retired_at is null;
    end if;
    if coalesce(cardinality(candidates), 0) <> 1 then
      raise exception 'Cannot derive the owner principal (candidates: %); set memory.upgrade_owner_principal',
        coalesce(array_to_string(candidates, ', '), 'none');
    end if;
    owner_id := candidates[1];
  end if;

  select principal.kind into owner_kind
  from memory.principals principal
  where principal.tenant_id = target_tenant and principal.principal_id = owner_id;
  if owner_kind is null then
    raise exception 'Owner % is not a principal of tenant %', owner_id, tenant_slug;
  end if;
  if owner_kind <> 'human' then
    raise exception 'Owner % is a % principal, not a human', owner_id, owner_kind;
  end if;
  -- A literal that is also an enum label would be indistinguishable from it.
  if exists (
    select 1 from pg_enum label
    join pg_type type on type.oid = label.enumtypid
    join pg_namespace namespace on namespace.oid = type.typnamespace
    where namespace.nspname = 'memory' and label.enumlabel = owner_id
  ) then
    raise exception 'Owner id % collides with an enum label; upgrade this store by hand', owner_id;
  end if;

  insert into memory.instance_settings (tenant_id, owner_principal_id, dream_auto_merge)
  values (target_tenant, owner_id, dream_autonomous);

  owner_literal := quote_literal(owner_id);
  tenant_clause := 'from memory.tenants where slug = ' || quote_literal(tenant_slug);

  -- Functions: replace the literals in the live definition and re-create it.
  -- create or replace keeps the owner, grants and comments.
  for fn in
    select proc.oid, proc.proname
    from pg_proc proc
    join pg_namespace namespace on namespace.oid = proc.pronamespace
    where namespace.nspname = 'memory'
      and proc.prokind = 'f'
      and proc.proname = any (literal_functions)
      and (strpos(proc.prosrc, owner_literal) > 0 or strpos(proc.prosrc, tenant_clause) > 0)
  loop
    definition := pg_get_functiondef(fn.oid);
    definition := replace(definition, tenant_clause, 'from memory.tenants where tenant_id = memory.instance_tenant_id()');
    definition := replace(definition, owner_literal, 'memory.owner_principal()');
    execute definition;
    rewritten := rewritten + 1;
  end loop;

  -- Policies: same replacement on the stored expressions.
  for pol in
    select policy.polname, class.relname,
           pg_get_expr(policy.polqual, policy.polrelid) as using_expr,
           pg_get_expr(policy.polwithcheck, policy.polrelid) as check_expr
    from pg_policy policy
    join pg_class class on class.oid = policy.polrelid
    join pg_namespace namespace on namespace.oid = class.relnamespace
    where namespace.nspname = 'memory'
      and policy.polname = any (literal_policies)
  loop
    using_clause := case when pol.using_expr is null then ''
      else format(' using (%s)', replace(pol.using_expr, owner_literal || '::text', 'memory.owner_principal()')) end;
    check_clause := case when pol.check_expr is null then ''
      else format(' with check (%s)', replace(pol.check_expr, owner_literal || '::text', 'memory.owner_principal()')) end;
    execute format('alter policy %I on memory.%I', pol.polname, pol.relname) || using_clause || check_clause;
  end loop;

  -- Refuse to commit a half-generalized store.
  if exists (
    select 1 from pg_proc proc
    join pg_namespace namespace on namespace.oid = proc.pronamespace
    where namespace.nspname = 'memory'
      and proc.proname = any (literal_functions)
      and (strpos(proc.prosrc, owner_literal) > 0
           or strpos(proc.prosrc, tenant_clause) > 0
           or strpos(proc.prosrc, 'memory.owner_principal()') = 0)
  ) or exists (
    select 1 from pg_proc proc
    join pg_namespace namespace on namespace.oid = proc.pronamespace
    where namespace.nspname = 'memory'
      and proc.proname = any (tenant_functions)
      and strpos(proc.prosrc, 'memory.instance_tenant_id()') = 0
  ) or exists (
    select 1 from pg_policy policy
    join pg_class class on class.oid = policy.polrelid
    join pg_namespace namespace on namespace.oid = class.relnamespace
    where namespace.nspname = 'memory'
      and policy.polname = any (literal_policies)
      and (strpos(coalesce(pg_get_expr(policy.polqual, policy.polrelid), ''), owner_literal) > 0
           or strpos(coalesce(pg_get_expr(policy.polwithcheck, policy.polrelid), ''), owner_literal) > 0
           or strpos(pg_get_expr(policy.polqual, policy.polrelid), 'memory.owner_principal()') = 0)
  ) then
    raise exception 'Upgrade incomplete: a definition still carries the owner or tenant literal, or does not use the instance settings. Is % really the owner?', owner_id;
  end if;

  raise notice 'instance settings: tenant %, owner %, dream_auto_merge %; % functions and % policies redefined',
    tenant_slug, owner_id, case when dream_autonomous then 'on' else 'off' end, rewritten, cardinality(literal_policies);
end;
$$;

comment on schema memory is 'Standalone canonical agent memory for one business. No legacy Myco tables are used.';

commit;
