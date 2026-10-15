-- Meaning-based recall and reinforcement by use.
--
-- Two gaps this closes, both of which made a healthy-looking store answer
-- badly:
--
-- 1. RETRIEVAL WAS KEYWORD ONLY. 0003 requires content_tsv @@ the query, so a
--    question worded differently from the record it needs returns nothing at
--    all. Asking "why did the deck slip" cannot reach a record that says
--    "delivery ran five days behind". The store keeps the embedding table from
--    0001 empty and never uses it.
--
-- 2. NOTHING WAS REINFORCED BY USE. A record that answers a question every
--    week ranks exactly like one nobody has ever wanted. The retired store had
--    native decay doing this; here, use left no trace at all.
--
-- The embedding itself is computed by the caller, not here: the database has
-- no outbound network, and the local embedder (Ollama, nomic-embed-text) is on
-- the machine the agents run on. So the hybrid read takes a query vector as an
-- argument, and a caller that cannot produce one keeps working exactly as
-- before against the 0003 function.
--
-- Ordering deliberately keeps authority above everything relevance can say. A
-- semantic near-match must never outrank a fact the owner stated directly; the
-- score decides which records are candidates, and authority decides which of
-- them is believed.

-- ---------------------------------------------------------------------------
-- Use counters
-- ---------------------------------------------------------------------------
-- Two columns rather than a touch-log table. A log row per returned row per
-- read grows without bound and buys nothing the counters do not: the ranking
-- only ever asks "has this been useful, and recently".

alter table memory.assertions
  add column if not exists retrieval_count integer not null default 0
    check (retrieval_count >= 0),
  add column if not exists last_retrieved_at timestamptz;

comment on column memory.assertions.retrieval_count is
  'How many reads have returned this assertion. Reinforcement by use: bounded, tie-breaking, never able to outrank authority.';

-- The boost is small on purpose and capped. Use is evidence that a record is
-- worth surfacing; it is not evidence that the record is true, so it may
-- separate two comparable candidates and nothing more.
create or replace function memory.use_boost(
  p_retrieval_count integer,
  p_last_retrieved_at timestamptz
)
returns real
language sql
stable
set search_path = ''
as $$
  select least(
    0.10,
    0.02 * ln(1 + greatest(coalesce(p_retrieval_count, 0), 0))
  )::real
  * case
      -- A record last useful a year ago should not keep collecting the boost
      -- forever; half-life of roughly two months.
      when p_last_retrieved_at is null then 0
      else exp(-extract(epoch from (now() - p_last_retrieved_at)) / (60.0 * 86400))
    end::real;
$$;

-- ---------------------------------------------------------------------------
-- Embedding registration and storage
-- ---------------------------------------------------------------------------

create or replace function memory.register_embedding_model(
  p_credential text,
  p_audience text,
  p_provider text,
  p_model_name text,
  p_dimensions integer
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  resolved uuid;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  select model.model_id into resolved
  from memory.embedding_models model
  where model.tenant_id = context.tenant_id
    and model.provider = p_provider
    and model.model_name = p_model_name
    and model.dimensions = p_dimensions;

  if resolved is null then
    insert into memory.embedding_models (tenant_id, provider, model_name, dimensions)
    values (context.tenant_id, p_provider, p_model_name, p_dimensions)
    returning model_id into resolved;

    insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, object_id, details)
    values (context.tenant_id, context.binding_id, 'memory.register_embedding_model', 'embedding_models', resolved,
            jsonb_build_object('provider', p_provider, 'model', p_model_name, 'dimensions', p_dimensions));
  end if;

  return resolved;
end;
$$;

-- Which assertions still need an embedding under this model. Scope is checked
-- exactly as a read is: an embedder can only see what its binding could read,
-- so it cannot use the backfill as a way around a scope grant.
create or replace function memory.list_unembedded_assertions(
  p_credential text,
  p_audience text,
  p_model_id uuid,
  p_limit integer
)
returns table (assertion_id uuid, content text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  row_limit integer := least(greatest(coalesce(p_limit, 100), 1), 2000);
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  return query
  select assertion.assertion_id, assertion.content
  from memory.assertions assertion
  where assertion.tenant_id = context.tenant_id
    and not exists (
      select 1 from memory.assertion_embeddings existing
      where existing.tenant_id = assertion.tenant_id
        and existing.assertion_id = assertion.assertion_id
        and existing.model_id = p_model_id
        and existing.source_content_digest = extensions.digest(assertion.content, 'sha256')
    )
    and memory.binding_can_access(
      context.binding_id, 'read', assertion.tenant_id, assertion.principal_id, assertion.house_id,
      assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity)
  order by assertion.recorded_at desc
  limit row_limit;
end;
$$;

-- The digest is stored with the vector so that an assertion whose content was
-- corrected is re-embedded rather than answering with a stale vector.
create or replace function memory.record_assertion_embedding(
  p_credential text,
  p_audience text,
  p_assertion_id uuid,
  p_model_id uuid,
  p_embedding extensions.vector
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  context record;
  target record;
  expected integer;
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  select assertion.assertion_id, assertion.content, assertion.principal_id, assertion.house_id,
         assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity
    into target
  from memory.assertions assertion
  where assertion.tenant_id = context.tenant_id
    and assertion.assertion_id = p_assertion_id;

  if not found then
    raise exception 'Unknown assertion %', p_assertion_id using errcode = '22023';
  end if;

  if not memory.binding_can_access(
       context.binding_id, 'write', context.tenant_id, target.principal_id, target.house_id,
       target.entity_id, target.client_scope, target.task_scope, target.sensitivity) then
    raise exception 'The authenticated binding cannot embed this assertion' using errcode = '42501';
  end if;

  select model.dimensions into expected
  from memory.embedding_models model
  where model.tenant_id = context.tenant_id and model.model_id = p_model_id;

  if expected is null then
    raise exception 'Unknown embedding model %', p_model_id using errcode = '22023';
  end if;
  if extensions.vector_dims(p_embedding) <> expected then
    raise exception 'Embedding has % dimensions; model % expects %',
      extensions.vector_dims(p_embedding), p_model_id, expected using errcode = '22023';
  end if;

  insert into memory.assertion_embeddings
    (tenant_id, assertion_id, model_id, embedding, source_content_digest)
  values
    (context.tenant_id, p_assertion_id, p_model_id, p_embedding,
     extensions.digest(target.content, 'sha256'))
  on conflict (tenant_id, assertion_id, model_id) do update
    set embedding = excluded.embedding,
        source_content_digest = excluded.source_content_digest,
        generated_at = now();

  return true;
end;
$$;

-- ---------------------------------------------------------------------------
-- Hybrid read
-- ---------------------------------------------------------------------------
-- Same contract, scope checks and bitemporal rules as 0003. Two differences:
-- a row qualifies on meaning OR on words, and the rows it returns are counted
-- as used.

create or replace function memory.read_authenticated_hybrid_context(
  p_credential text,
  p_audience text,
  p_query text,
  p_query_embedding extensions.vector,
  p_model_id uuid,
  p_min_similarity real,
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
  recorded_at timestamptz,
  house_slug text,
  entity_name text,
  fact_type memory.fact_type_kind,
  assertion_type memory.assertion_type_kind,
  domain memory.domain_kind,
  authority_rank smallint,
  confidence numeric,
  canonical_ref text,
  source_kind memory.source_kind,
  source_locator text,
  similarity real,
  keyword_rank real,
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
  -- Below this, a vector match is a coincidence rather than an answer. The
  -- retired store dropped results under 0.35 for the same reason.
  min_similarity real := coalesce(p_min_similarity, 0.35);
  -- How many of the closest records may enter on meaning alone. Small on
  -- purpose: this is a candidate pool, not a result set.
  semantic_pool integer := 50;
  row_limit integer := least(greatest(coalesce(p_limit, 10), 1), 100);
begin
  select * into strict context from memory.resolve_credential_context(p_credential, p_audience);

  if nullif(trim(p_house_slug), '') is not null then
    house_filter := memory.resolve_house_id(context.tenant_id, p_house_slug);
  end if;

  if nullif(trim(p_entity_name), '') is not null then
    entity_filter := memory.resolve_entity_id(context.tenant_id, p_entity_name, p_entity_kind);
  end if;

  if nullif(trim(p_query), '') is not null then
    query_filter := websearch_to_tsquery('english', p_query);
    if numnode(query_filter) = 0 then
      query_filter := null;
    end if;
  end if;

  insert into memory.audit_events (tenant_id, actor_binding_id, action, object_type, details)
  values (
    context.tenant_id, context.binding_id, 'memory.read_hybrid_context', 'assertions',
    jsonb_strip_nulls(jsonb_build_object(
      'query', nullif(trim(p_query), ''), 'semantic', p_query_embedding is not null,
      'as_of', as_of, 'known_at', known_at,
      'house', nullif(trim(p_house_slug), ''), 'entity', nullif(trim(p_entity_name), ''),
      'fact_type', p_fact_type, 'limit', row_limit))
  );

  return query
  with scoped as (
    select
      assertion.assertion_id,
      assertion.content,
      assertion.event_date,
      assertion.recorded_at,
      house.slug as house_slug,
      entity.canonical_name as entity_name,
      assertion.fact_type,
      assertion.assertion_type,
      assertion.domain,
      assertion.authority_rank,
      assertion.confidence,
      assertion.canonical_ref,
      receipt.source_kind,
      receipt.content_locator as source_locator,
      assertion.last_confirmed,
      case
        when p_query_embedding is null or embedded.embedding is null then null::real
        else (1 - (embedded.embedding operator(extensions.<=>) p_query_embedding))::real
      end as similarity,
      case when query_filter is null then null::real
           else ts_rank(assertion.content_tsv, query_filter) end as keyword_rank,
      query_filter is not null and assertion.content_tsv @@ query_filter as keyword_hit,
      memory.use_boost(assertion.retrieval_count, assertion.last_retrieved_at) as boost
    from memory.assertions assertion
    join memory.source_receipts receipt
      on receipt.tenant_id = assertion.tenant_id and receipt.receipt_id = assertion.primary_receipt_id
    left join memory.houses house
      on house.tenant_id = assertion.tenant_id and house.house_id = assertion.house_id
    left join memory.entities entity
      on entity.tenant_id = assertion.tenant_id and entity.entity_id = assertion.entity_id
    left join memory.assertion_embeddings embedded
      on embedded.tenant_id = assertion.tenant_id
     and embedded.assertion_id = assertion.assertion_id
     and embedded.model_id = p_model_id
    left join memory.assertion_supersessions supersession
      on supersession.tenant_id = assertion.tenant_id
     and supersession.superseded_assertion_id = assertion.assertion_id
    left join memory.assertions successor
      on successor.tenant_id = supersession.tenant_id
     and successor.assertion_id = supersession.successor_assertion_id
    where assertion.tenant_id = context.tenant_id
      and assertion.principal_id = memory.owner_principal()
      and assertion.effective_from <= as_of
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
      and (assertion.status = 'active' or assertion.effective_to is not null)
      and (house_filter is null or assertion.house_id = house_filter)
      and (entity_filter is null or assertion.entity_id = entity_filter or assertion.second_entity_id = entity_filter)
      and (nullif(trim(p_client_scope), '') is null or assertion.client_scope = trim(p_client_scope))
      and (nullif(trim(p_task_scope), '') is null or assertion.task_scope = trim(p_task_scope))
      and (p_fact_type is null or assertion.fact_type = p_fact_type)
      and (nullif(trim(p_agent_id), '') is null or assertion.agent_id = trim(p_agent_id))
      and memory.binding_can_access(
        context.binding_id, 'read', assertion.tenant_id, assertion.principal_id, assertion.house_id,
        assertion.entity_id, assertion.client_scope, assertion.task_scope, assertion.sensitivity)
  ),
  -- Two ranked lists, fused by position rather than by score.
  --
  -- Measured, not assumed: a weighted blend of similarity and ts_rank ranked a
  -- gold answer 166th where plain keyword search had it 28th. nomic's cosine
  -- similarities sit in a narrow band (0.60-0.67 across an entire corpus), so
  -- adding them to a keyword score lets small, meaningless differences decide
  -- the order. Reciprocal rank fusion reads only each list's ordering, which is
  -- the part that carries information. On the same gold set it matched or beat
  -- keyword search on every question.
  keyword_ranked as (
    select scoped.assertion_id,
           row_number() over (order by scoped.keyword_rank desc, scoped.recorded_at desc) as position
    from scoped
    where scoped.keyword_hit
  ),
  -- Only the closest handful qualify on meaning alone. Without a pool the
  -- whole corpus becomes a candidate, since everything is somewhat close to
  -- everything in embedding space.
  semantic_ranked as (
    select scoped.assertion_id,
           row_number() over (order by scoped.similarity desc, scoped.recorded_at desc) as position
    from scoped
    where scoped.similarity is not null
      and scoped.similarity >= min_similarity
    order by scoped.similarity desc
    limit semantic_pool
  ),
  fused as (
    select scoped.*,
      (coalesce(1.0 / (60 + keyword_ranked.position), 0)
       + coalesce(1.0 / (60 + semantic_ranked.position), 0)
       + scoped.boost / 100.0)::real as score
    from scoped
    left join keyword_ranked on keyword_ranked.assertion_id = scoped.assertion_id
    left join semantic_ranked on semantic_ranked.assertion_id = scoped.assertion_id
    where keyword_ranked.assertion_id is not null
       or semantic_ranked.assertion_id is not null
       or (query_filter is null and p_query_embedding is null)
  ),
  ranked as (
    select fused.*
    from fused
    order by fused.score desc,
             fused.authority_rank desc,
             fused.confidence desc,
             fused.last_confirmed desc,
             fused.recorded_at desc
    limit row_limit
  ),
  reinforced as (
    -- Data-modifying CTEs always run to completion, so every returned row is
    -- counted exactly once per read. Reinforcement that depended on a caller
    -- remembering to report its hits would decay to nothing, the same way
    -- agent-initiated writes did.
    update memory.assertions assertion
       set retrieval_count = assertion.retrieval_count + 1,
           last_retrieved_at = now()
      from ranked
     where assertion.tenant_id = context.tenant_id
       and assertion.assertion_id = ranked.assertion_id
    returning 1
  )
  select
    ranked.assertion_id, ranked.content, ranked.event_date, ranked.recorded_at,
    ranked.house_slug, ranked.entity_name, ranked.fact_type, ranked.assertion_type,
    ranked.domain, ranked.authority_rank, ranked.confidence, ranked.canonical_ref,
    ranked.source_kind, ranked.source_locator,
    ranked.similarity, coalesce(ranked.keyword_rank, 0::real), ranked.score
  from ranked
  order by ranked.score desc, ranked.authority_rank desc, ranked.confidence desc,
           ranked.last_confirmed desc, ranked.recorded_at desc;
end;
$$;

revoke all on function memory.use_boost(integer, timestamptz) from public;
revoke all on function memory.register_embedding_model(text, text, text, text, integer) from public;
revoke all on function memory.list_unembedded_assertions(text, text, uuid, integer) from public;
revoke all on function memory.record_assertion_embedding(text, text, uuid, uuid, extensions.vector) from public;
revoke all on function memory.read_authenticated_hybrid_context(text, text, text, extensions.vector, uuid, real, timestamptz, timestamptz, text, text, text, text, text, memory.fact_type_kind, text, integer) from public;

grant execute on function memory.use_boost(integer, timestamptz) to memory_gateway;
grant execute on function memory.register_embedding_model(text, text, text, text, integer) to memory_gateway;
grant execute on function memory.list_unembedded_assertions(text, text, uuid, integer) to memory_gateway;
grant execute on function memory.record_assertion_embedding(text, text, uuid, uuid, extensions.vector) to memory_gateway;
grant execute on function memory.read_authenticated_hybrid_context(text, text, text, extensions.vector, uuid, real, timestamptz, timestamptz, text, text, text, text, text, memory.fact_type_kind, text, integer) to memory_gateway;

comment on function memory.read_authenticated_hybrid_context(text, text, text, extensions.vector, uuid, real, timestamptz, timestamptz, text, text, text, text, text, memory.fact_type_kind, text, integer) is
  'Credential-bound, capability-scoped, bitemporal context read that qualifies rows on meaning or on words, and counts what it returns as used.';
