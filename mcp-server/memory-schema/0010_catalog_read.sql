-- Credential-bound catalog read: which houses and entities a binding may read,
-- and whose memory this is.
--
-- An agent runtime shows these names in its session banner and in readable
-- refusals ("Unknown house x; known houses: ..."). The service login holds no
-- table privileges, so without this function a client could only infer the
-- names from the facts its reads happen to return, which misses every house
-- and entity that has no facts yet.
--
-- Scope follows the binding's read grants (an admin grant counts, as it does
-- everywhere else), never the caller's input:
--
--   house   listed when a live read grant covers it: the grant names no house
--           or names this one, and, if it is limited to one entity, that
--           entity is currently placed in this house.
--   entity  listed when a live read grant covers it: the grant names no entity
--           or names this one, and, if it is limited to one house, the entity
--           is currently placed in that house.
--
-- Client scope, task scope and sensitivity limits on a grant narrow which facts
-- are returned, not which names exist, so they do not hide a house or entity
-- here. Retired houses and entities are left out. An entity's house_slugs list
-- only its current placements that the binding can see. The owner's principal
-- id and display name are returned to every authenticated binding: a banner
-- needs them, and they are not a fact about anyone's clients.
--
-- Every call is written to audit_events, like the other reads.

create or replace function memory.read_authenticated_catalog(
  p_credential text,
  p_audience text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  owner_id text := memory.owner_principal();
  result jsonb;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  with live_grant as (
    select capability.house_id, capability.entity_id
    from memory.capability_grants capability
    join memory.agent_bindings binding
      on binding.tenant_id = capability.tenant_id
     and binding.binding_id = capability.binding_id
    where capability.tenant_id = context.tenant_id
      and capability.binding_id = context.binding_id
      and capability.action in ('read', 'admin')
      and capability.revoked_at is null
      and (capability.expires_at is null or capability.expires_at > now())
      and binding.status = 'active'
      and (capability.principal_id is null or capability.principal_id = owner_id)
  ),
  placement as (
    select assignment.entity_id, assignment.house_id
    from memory.entity_house_assignments assignment
    where assignment.tenant_id = context.tenant_id
      and assignment.effective_from <= now()
      and (assignment.effective_to is null or assignment.effective_to > now())
  ),
  visible_house as (
    select house.house_id, house.slug, house.display_name
    from memory.houses house
    where house.tenant_id = context.tenant_id
      and house.retired_at is null
      and exists (
        select 1 from live_grant g
        where (g.house_id is null or g.house_id = house.house_id)
          and (g.entity_id is null or exists (
            select 1 from placement p where p.entity_id = g.entity_id and p.house_id = house.house_id))
      )
  ),
  visible_entity as (
    select entity.entity_id, entity.canonical_name, entity.entity_kind
    from memory.entities entity
    where entity.tenant_id = context.tenant_id
      and entity.retired_at is null
      and exists (
        select 1 from live_grant g
        where (g.entity_id is null or g.entity_id = entity.entity_id)
          and (g.house_id is null or exists (
            select 1 from placement p where p.entity_id = entity.entity_id and p.house_id = g.house_id))
      )
  )
  select jsonb_build_object(
    'owner', jsonb_build_object(
      'principal_id', owner_id,
      'display_name', (select principal.display_name from memory.principals principal
                       where principal.tenant_id = context.tenant_id and principal.principal_id = owner_id)
    ),
    'houses', coalesce((
      select jsonb_agg(jsonb_build_object('slug', h.slug, 'display_name', h.display_name) order by h.slug)
      from visible_house h
    ), '[]'::jsonb),
    'entities', coalesce((
      select jsonb_agg(jsonb_build_object(
               'canonical_name', e.canonical_name,
               'entity_kind', e.entity_kind,
               'house_slugs', coalesce((
                 select jsonb_agg(h.slug order by h.slug)
                 from placement p join visible_house h on h.house_id = p.house_id
                 where p.entity_id = e.entity_id
               ), '[]'::jsonb))
             order by e.canonical_name, e.entity_kind)
      from visible_entity e
    ), '[]'::jsonb)
  ) into result;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, details)
  values (context.tenant_id, context.binding_id, 'memory.read_catalog', 'catalog',
          jsonb_build_object('houses', jsonb_array_length(result -> 'houses'),
                             'entities', jsonb_array_length(result -> 'entities')));

  return result;
end;
$$;

revoke all on function memory.read_authenticated_catalog(text, text) from public;
grant execute on function memory.read_authenticated_catalog(text, text) to memory_gateway;

comment on function memory.read_authenticated_catalog(text, text) is
  'Credential-bound list of the houses and entities the binding''s read grants cover, plus the owner''s id and display name. Audited.';
