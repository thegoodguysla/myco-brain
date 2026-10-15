-- 0007_dream_merge.sql: the door a duplicate proposal walks through.
--
-- 0006 gave the derived layer two kinds that write an assertion (dossier and
-- pattern) and four that were declared advisory: duplicate, conflict,
-- relationship and staleness proposals described work "for a human or a later
-- job" and wrote nothing. `memory.supersede_assertion` is the primitive a
-- merge needs, but it reads its actor from a session setting rather than a
-- credential, so no binding can reach it. An approved duplicate proposal
-- therefore changed nothing.
--
-- This migration adds `memory.apply_dream_merge`, its inverse
-- `memory.revert_dream_merge`, `memory.list_current_assertions` (the
-- whole-store walk a consolidation job needs), one event kind (`restored`),
-- payload validation for the four advisory kinds, and one instance setting,
-- `memory.instance_settings.dream_auto_merge`. It creates no table and changes
-- no existing row.
--
-- The properties, all enforced here rather than by the job above:
--
--   - REVIEW FIRST, UNLESS THE OWNER SAYS OTHERWISE. With dream_auto_merge
--     false (the default) a duplicate proposal is merged only after an admin
--     binding approves it through memory.review_dream_proposal. With it true,
--     a binding holding the `propose` capability may apply an open duplicate
--     proposal directly; the proposal is recorded as reviewed by that
--     binding's principal. The owner turns it on with
--       update memory.instance_settings set dream_auto_merge = true;
--     A store upgraded by 0008 from the earlier files, which already merged
--     autonomously, gets true so it keeps behaving as it did.
--   - EVERY MERGE CAN BE UNDONE. `revert_dream_merge` (admin only) restores
--     each retired atom exactly as it was, from the per-atom record written
--     into the audit event at merge time.
--   - WHAT IS PROPOSED IS WHAT IS MERGED. The survivor and the redundant list
--     come from the stored payload. A proposal cannot be approved as one merge
--     and applied as another.
--   - A MERGE NEVER CROSSES A READ BOUNDARY. Every retired copy must share the
--     survivor's principal, house, entity, client and task scope, sensitivity,
--     fact type and assertion type, so identical text filed for two clients
--     stays two facts.
--   - A MERGE IS NOT A CONFIRMATION. The survivor's last_confirmed moves only
--     to the latest confirmation among the copies it absorbs, never to now().
--   - NOTHING IS DELETED. Every redundant atom is superseded, pointed at its
--     survivor, and kept. `assertion_supersessions` and `assertion_events`
--     record who did it and why.
--
-- Apply after 0006 and before 0008. A store built from the earlier,
-- single-business files that already carries an earlier copy of this
-- migration applies 0008 first (it generalizes those functions and keeps
-- their autonomy); this file refuses to run on such a store until then, and is
-- a no-op on it afterwards.

do $$
begin
  if to_regclass('memory.instance_settings') is null
     and exists (
       select 1 from pg_proc proc
       join pg_namespace namespace on namespace.oid = proc.pronamespace
       where namespace.nspname = 'memory' and proc.proname = 'apply_dream_merge'
         and strpos(proc.prosrc, 'dream_auto_merge') = 0
     ) then
    raise exception 'This store already merges duplicates without review settings; apply 0008_generalize_instance.sql first, then this file'
      using errcode = '55000';
  end if;
end;
$$;

-- The event a revert writes. Added before any function that names it; a
-- plpgsql body resolves it only when it runs, after this commits.
alter type memory.event_kind add value if not exists 'restored';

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

-- Payload shapes for the advisory kinds. Nothing wrote these before, so there
-- was nothing to validate and no shape to agree on; naming one now is what lets
-- a reviewer trust the queue and a later job act on it.
create or replace function memory.validate_dream_payload(
  p_tenant_id uuid,
  p_kind memory.dream_proposal_kind,
  p_payload jsonb
) returns void
language plpgsql
stable
security definer
set search_path to ''
as $function$
declare
  entity_ref uuid;
  house_ref uuid;
  redundant jsonb;
  member text;
begin
  if p_kind = 'duplicate' then
    -- A merge is the one advisory kind that later changes the store, so its
    -- payload is checked as strictly as a dossier's.
    if char_length(trim(coalesce(p_payload ->> 'survivor', ''))) = 0 then
      raise exception 'A duplicate payload names the survivor it keeps';
    end if;
    perform (p_payload ->> 'survivor')::uuid;
    redundant := p_payload -> 'redundant';
    if redundant is null or jsonb_typeof(redundant) <> 'array'
       or jsonb_array_length(redundant) = 0 then
      raise exception 'A duplicate payload lists at least one redundant assertion';
    end if;
    for member in select jsonb_array_elements_text(redundant) loop
      perform member::uuid;
      if member = (p_payload ->> 'survivor') then
        raise exception 'An assertion cannot be both the survivor and redundant';
      end if;
    end loop;
    if char_length(trim(coalesce(p_payload ->> 'reason', ''))) = 0 then
      raise exception 'A duplicate payload states why these are the same fact';
    end if;
    return;
  end if;

  if p_kind in ('conflict', 'relationship', 'staleness') then
    -- Still advisory: these describe work for a human and write nothing. They
    -- need a summary a reviewer can act on without opening the database, and
    -- the assertions they are about, so the queue is auditable.
    if char_length(trim(coalesce(p_payload ->> 'summary', ''))) = 0 then
      raise exception 'A % payload needs a summary a reviewer can act on', p_kind;
    end if;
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
$function$;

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

-- Undo one applied merge. Every atom it retired becomes active again with the
-- effective_to it had before, the supersession link is removed, the survivor
-- gives back the confirmations the merge added, and the proposal is closed as
-- rejected so the same group is never merged again from unchanged evidence.
-- Admin only: an autonomous job may merge, but undoing is a correction, and a
-- correction is recorded against whoever made it.
create or replace function memory.revert_dream_merge(
  p_credential text,
  p_audience text,
  p_proposal_id uuid,
  p_reason text
) returns table(restored_assertion_id uuid, restored boolean, skipped_reason text)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  context record;
  proposal memory.dream_proposals%rowtype;
  merge_event memory.audit_events%rowtype;
  item jsonb;
  prior memory.assertions%rowtype;
  survivor memory.assertions%rowtype;
  restored_count integer := 0;
  kept_confirmed timestamptz;
  after_confirmed timestamptz;
  after_confirmations integer;
  untouched boolean := false;
  restored_confirmed timestamptz;
  why text;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);
  if not memory.binding_can_access(
    context.binding_id, 'admin', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
  ) then
    raise exception 'Reverting a merge needs the admin capability' using errcode = '42501';
  end if;
  why := nullif(trim(coalesce(p_reason, '')), '');
  if why is null then
    raise exception 'A revert states why the merge was wrong';
  end if;

  select * into proposal from memory.dream_proposals
  where tenant_id = context.tenant_id and proposal_id = p_proposal_id
  for update;
  if not found then
    raise exception 'No proposal with that id';
  end if;
  if proposal.proposal_kind <> 'duplicate' or proposal.status <> 'applied' then
    raise exception 'Only an applied duplicate merge can be reverted; % is a % %',
      p_proposal_id, proposal.status, proposal.proposal_kind;
  end if;

  select * into merge_event from memory.audit_events
  where tenant_id = context.tenant_id and object_id = p_proposal_id
    and action = 'memory.apply_dream_merge' and details ? 'retired'
  order by occurred_at desc limit 1;
  if not found then
    raise exception 'No record of what merge % retired, so it cannot be restored exactly', p_proposal_id;
  end if;

  -- The survivor's history since the merge decides whether undoing it is safe.
  -- If it has been retracted, or superseded by a later correction or a later
  -- merge, its absorbed copies would come back alongside whatever replaced it:
  -- the correction would be silently undone. That later change is reverted
  -- first, or the copies stay retired.
  select * into survivor from memory.assertions a
  where a.tenant_id = context.tenant_id and a.assertion_id = proposal.applied_assertion_id
  for update;
  if not found then
    raise exception 'The survivor of merge % no longer exists', p_proposal_id;
  end if;
  if survivor.status <> 'active' or exists (
    select 1 from memory.assertion_supersessions s
    where s.tenant_id = survivor.tenant_id and s.superseded_assertion_id = survivor.assertion_id
  ) then
    raise exception 'The survivor of merge % is % and has been replaced since; revert that change first',
      p_proposal_id, survivor.status using errcode = '55000';
  end if;

  -- Merges into one survivor are undone newest first. Each merge recorded the
  -- survivor's freshness as it stood just before, which already includes every
  -- earlier merge and every genuine confirmation up to then; undoing an older
  -- merge while a newer one stands would restore a value that discards the
  -- newer merge's evidence. So a newer merge that is still applied is reverted
  -- first. A merge event without merge_seq cannot be ordered and refuses if
  -- any other merge into the survivor still stands.
  if exists (
    select 1
    from memory.dream_proposals other
    join memory.audit_events e
      on e.tenant_id = other.tenant_id and e.object_id = other.proposal_id
     and e.action = 'memory.apply_dream_merge' and e.details ? 'retired'
    where other.tenant_id = context.tenant_id
      and other.proposal_kind = 'duplicate' and other.status = 'applied'
      and other.applied_assertion_id = survivor.assertion_id
      and other.proposal_id <> p_proposal_id
      and (merge_event.details ->> 'merge_seq' is null
           or e.details ->> 'merge_seq' is null
           or (e.details ->> 'merge_seq')::integer > (merge_event.details ->> 'merge_seq')::integer)
  ) then
    raise exception 'A later merge into the survivor of merge % still stands; revert it first',
      p_proposal_id using errcode = '55000';
  end if;

  for item in select jsonb_array_elements(merge_event.details -> 'retired') loop
    restored_assertion_id := (item ->> 'assertion')::uuid;
    restored := false;
    skipped_reason := null;
    select * into prior from memory.assertions a
    where a.tenant_id = context.tenant_id and a.assertion_id = (item ->> 'assertion')::uuid
    for update;
    if not found then
      skipped_reason := 'not an assertion in this tenant';
      return next;
      continue;
    end if;
    -- Superseded since by something other than this merge: that later
    -- correction stands, and restoring this copy would contradict it.
    if prior.status <> 'superseded' or not exists (
      select 1 from memory.assertion_supersessions s
      where s.tenant_id = prior.tenant_id and s.superseded_assertion_id = prior.assertion_id
        and s.successor_assertion_id = proposal.applied_assertion_id
    ) then
      skipped_reason := 'no longer retired by this merge';
      return next;
      continue;
    end if;

    delete from memory.assertion_supersessions s
    where s.tenant_id = prior.tenant_id and s.superseded_assertion_id = prior.assertion_id
      and s.successor_assertion_id = proposal.applied_assertion_id;
    update memory.assertions a
    set status = 'active', effective_to = nullif(item ->> 'effective_to', '')::timestamptz
    where a.tenant_id = prior.tenant_id and a.assertion_id = prior.assertion_id;
    insert into memory.assertion_events (
      tenant_id, assertion_id, event_kind, actor_binding_id, reason, replacement_assertion_id
    ) values (
      prior.tenant_id, prior.assertion_id, 'restored', context.binding_id,
      'Dream merge ' || p_proposal_id::text || ' reverted: ' || why, null
    );
    restored := true;
    restored_count := restored_count + 1;
    return next;
  end loop;

  if restored_count > 0 then
    -- Freshness it inherited from the copies now going back is given up, raised
    -- by whichever copies stay merged. Only a survivor that is provably
    -- untouched since the merge may be rolled back: the merge recorded the
    -- exact pair it left behind, so BOTH the timestamp and the confirmation
    -- count have to still match it. A timestamp on its own does not prove
    -- anything, because a confirmation carrying the same date as the absorbed
    -- copy moves the count and leaves the timestamp where the merge put it, and
    -- rolling back then throws that evidence away. Anything else, and this
    -- merge's share of the freshness cannot be told apart from a later
    -- confirmation's, so the current value stands: an undo never lowers
    -- freshness on a guess, and the copies it restores carry their own dates.
    select max(a.last_confirmed) into kept_confirmed
    from memory.assertions a
    join memory.assertion_supersessions s
      on s.tenant_id = a.tenant_id and s.superseded_assertion_id = a.assertion_id
     and s.successor_assertion_id = proposal.applied_assertion_id
    where a.tenant_id = context.tenant_id
      and a.assertion_id in (select (r ->> 'assertion')::uuid
                             from jsonb_array_elements(merge_event.details -> 'retired') r);
    after_confirmed := (merge_event.details -> 'survivor_after' ->> 'last_confirmed')::timestamptz;
    after_confirmations := (merge_event.details -> 'survivor_after' ->> 'confirmations')::integer;
    untouched := merge_event.details ? 'survivor_after'
                 and merge_event.details ? 'survivor_before'
                 and after_confirmations is not null
                 and survivor.last_confirmed is not distinct from after_confirmed
                 and survivor.confirmations is not distinct from after_confirmations;
    if untouched then
      restored_confirmed := greatest(
        (merge_event.details -> 'survivor_before' ->> 'last_confirmed')::timestamptz, kept_confirmed);
    else
      restored_confirmed := survivor.last_confirmed;
    end if;
    update memory.assertions a
    set confirmations = greatest(1, a.confirmations - restored_count),
        last_confirmed = restored_confirmed
    where a.tenant_id = context.tenant_id and a.assertion_id = proposal.applied_assertion_id;
  end if;

  update memory.dream_proposals
  set status = 'rejected'
  where tenant_id = context.tenant_id and proposal_id = p_proposal_id;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
  values (context.tenant_id, context.binding_id, 'memory.revert_dream_merge', 'dream_proposals',
          p_proposal_id, jsonb_build_object(
            'restored', restored_count, 'reason', why,
            'survivor_untouched_since_merge', untouched,
            'last_confirmed_was', survivor.last_confirmed,
            'last_confirmed_now', case when restored_count > 0 then restored_confirmed
                                       else survivor.last_confirmed end));
end;
$function$;

revoke all on function memory.revert_dream_merge(text, text, uuid, text) from public;
grant execute on function memory.revert_dream_merge(text, text, uuid, text) to memory_gateway;

-- Enumerate every current assertion a binding may read, for a whole-store
-- sweep. `read_authenticated_context` cannot do this: it caps at 100 rows,
-- orders by rank, and its `known_at` argument is a historical snapshot, not a
-- cursor, so paging with it both skips current rows and returns superseded
-- ones. Measured on a live store: one paged sweep read 5,001 rows
-- against 4,985 current atoms, and the next read 2,481.
--
-- Current means active and in effect now. Keyset pagination on assertion_id
-- gives one stable order, so a page boundary never skips or repeats a row.
-- Restricted to bindings holding `propose`: an agent reads by relevance, and
-- only a consolidation job has a reason to walk the whole store.
create or replace function memory.list_current_assertions(
  p_credential text,
  p_audience text,
  p_after uuid,
  p_limit integer
) returns table(
  assertion_id uuid, content text, event_date date, recorded_at timestamptz,
  entity_name text, fact_type memory.fact_type_kind, assertion_type memory.assertion_type_kind,
  domain memory.domain_kind, volatility memory.volatility_kind, authority_rank smallint,
  confidence numeric, confirmations integer, last_confirmed timestamptz, canonical_ref text,
  house_slug text, source_kind memory.source_kind, sensitivity memory.sensitivity_kind,
  client_scope text, task_scope text
)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  context record;
  row_limit integer := least(greatest(coalesce(p_limit, 500), 1), 1000);
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);
  if not memory.binding_can_access(
    context.binding_id, 'propose', context.tenant_id, memory.owner_principal(), null, null, null, null, 'internal'
  ) then
    raise exception 'Listing the whole store needs the propose capability' using errcode = '42501';
  end if;

  if p_after is null then
    insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, details)
    values (context.tenant_id, context.binding_id, 'memory.list_current_assertions', 'assertions',
            jsonb_build_object('limit', row_limit));
  end if;

  return query
  select
    assertion.assertion_id, assertion.content, assertion.event_date, assertion.recorded_at,
    entity.canonical_name, assertion.fact_type, assertion.assertion_type, assertion.domain,
    assertion.volatility, assertion.authority_rank, assertion.confidence, assertion.confirmations,
    assertion.last_confirmed, assertion.canonical_ref, house.slug, receipt.source_kind,
    assertion.sensitivity, assertion.client_scope, assertion.task_scope
  from memory.assertions assertion
  join memory.source_receipts receipt
    on receipt.tenant_id = assertion.tenant_id and receipt.receipt_id = assertion.primary_receipt_id
  left join memory.houses house
    on house.tenant_id = assertion.tenant_id and house.house_id = assertion.house_id
  left join memory.entities entity
    on entity.tenant_id = assertion.tenant_id and entity.entity_id = assertion.entity_id
  where assertion.tenant_id = context.tenant_id
    and assertion.principal_id = memory.owner_principal()
    and assertion.status = 'active'
    and assertion.effective_from <= now()
    and (assertion.effective_to is null or assertion.effective_to > now())
    and (p_after is null or assertion.assertion_id > p_after)
    and memory.binding_can_access(
      context.binding_id, 'read', assertion.tenant_id, assertion.principal_id, assertion.house_id,
      assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity
    )
  order by assertion.assertion_id
  limit row_limit;
end;
$function$;

revoke all on function memory.list_current_assertions(text, text, uuid, integer) from public;
grant execute on function memory.list_current_assertions(text, text, uuid, integer) to memory_gateway;
