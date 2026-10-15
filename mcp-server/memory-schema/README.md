# Canonical portable-memory schema

This is the database contract for the portable shared memory service: one PostgreSQL schema (`memory`) that every agent runtime reads and writes through credential-bound functions. It is deliberately separate from Myco's historical migration chain. It can have a database to itself or share one with the engine, applied before or after the engine migrations.

The contract covers source-backed facts recorded under one owner principal, house and client boundaries, temporal records, authority-aware supersession, scoped retrieval, and reviewed derived records (dossiers and patterns). It does not retain legacy Myco claims, ingestion, graph, proposal, or auto-promotion tables.

One install serves one business. The schema files name no business at all. The tenant an install serves and the human principal who owns it live in a single row, `memory.instance_settings`, written once by `memory.bootstrap_instance`. Until then the instance is closed: every owner-scoped check compares against a null owner and denies, and provisioning refuses to run.

## Fresh install

`mycobrain-memory init` does all of this for you, from an empty database to a working memory for one business: it places the extensions, creates the owner and gateway roles, applies these files, bootstraps the business with a starter template's houses, and provisions one agent binding per runtime (see `docs/memory-cli.md`, "Set up a new memory"). The steps it automates:

1. As a superuser, create the database owned by a role that bypasses RLS (or use the engine's database), and apply `0000_extensions.sql` to it (see "Extensions" below).
2. As that owner, apply `0001` through `0011` in order. `0008` and `0009` are upgrade steps for older stores; on a fresh install they change nothing.
3. As that owner, bootstrap the instance:

   ```sql
   select memory.bootstrap_instance(
     'acme-studio',          -- tenant slug
     'Acme Studio',          -- tenant name
     'alex',                 -- owner principal id (a human)
     'Alex',                 -- owner display name
     '[{"slug": "acme-studio", "display_name": "Acme Studio"}, "client-a"]'::jsonb
   );
   ```

   The `unassigned` house is always created. Houses are objects with `slug` and `display_name`, or bare slugs. Only the schema owner can call it; there is no grant to `memory_gateway`. Calling it again with the same tenant and owner only adds any new houses, so it is also how houses are added later. A call naming a different tenant or owner is refused.
4. Provision agent bindings with `memory.provision_binding(agent_id, runtime_name, audience, bcrypt_hash, credential_hint)` and grant scope with `memory.grant_capability(binding_id, action, principal, house_id, entity_id, client_scope, task_scope, max_sensitivity, reason)` (see "Sensitivity and agent bindings"). Both run as the schema owner. `agent_id` and `runtime_name` match `^[a-z][a-z0-9_-]{1,62}$` (the runtime name is unique per tenant), the hash is `extensions.crypt(<credential>, extensions.gen_salt('bf'))`, and `credential_hint` must match `^[a-z0-9_-]{4,32}$`. `mycobrain-memory binding add` does all of this for you (see `docs/memory-cli.md`, "Agent bindings").

## Sensitivity and agent bindings

Every fact carries a sensitivity, `normal` or `internal`, and every grant a `max_sensitivity`. A binding reads and writes only up to its cap.

The column default is `internal`. `brain_memory_write`, `mycobrain-memory write` and the harvester choose per fact instead, when the writer does not say. A fact is `internal` when it is about money or a private matter: domain `revenue` or `personal`, assertion type `price`, fact type `pricing_outcome`, or flagged sensitive by the writer (`--sensitivity internal`, or `sensitive: true` through `brain_memory_write`) or the harvest model. Every other fact is `normal`. That way a binding scoped to a client at `normal` sees the ordinary facts about its client, and the owner keeps margins, prices and private matters. A binding capped at `normal` always writes `normal`. Existing rows keep the sensitivity they were written with. To share one, supersede it with a `normal` copy (see "Sensitivity" in `docs/memory-cli.md`).

The owner's own agents need **read and write grants at `internal`**, so they recall everything they and the harvester wrote. That is the rule the installer (WP6) applies:

```sql
select memory.grant_capability(:binding, 'write', memory.owner_principal(), null, null, null, null, 'internal', 'owner agent');
select memory.grant_capability(:binding, 'read',  memory.owner_principal(), null, null, null, null, 'internal', 'owner agent');
```

A `normal` cap is for a binding that should see less than the owner does: an agent scoped to one client house, a contractor, a shared demo. Such a binding writes with `--sensitivity normal`, or its internal writes are refused. `verify.sh` provisions both kinds: `owner-agent` (internal read and write) and `scoped-agent` (one house), and its `claude-code` fixture binding keeps a `normal` read cap on purpose, to prove the cap.

## Dream merges

`0007_dream_merge.sql` gives duplicate proposals a way to change the store. `memory.apply_dream_merge` retires each redundant copy named in the proposal's payload in favor of its survivor (superseded, never deleted; the survivor absorbs their confirmations), `memory.revert_dream_merge` (admin only) undoes a merge exactly, newest first, and `memory.list_current_assertions` lets a consolidation job walk every current fact it may read. A merge never crosses a read boundary: a copy with a different house, entity, client or task scope, sensitivity, fact type or assertion type is skipped.

Whether a merge needs a human is one instance setting, `memory.instance_settings.dream_auto_merge`:

- `false` (the default on a fresh install): an open duplicate proposal is refused. An admin binding approves it with `memory.review_dream_proposal`, then the dream binding applies it.
- `true`: a binding holding `propose` may apply an open duplicate proposal directly; the proposal is recorded as reviewed by that binding. The owner turns it on with `update memory.instance_settings set dream_auto_merge = true;`.

Dossier and pattern proposals are unaffected; they follow the 0006 rules.

## Catalog

`memory.read_authenticated_catalog(credential, audience)` returns, as JSON, the owner (`principal_id`, `display_name`), the houses (`slug`, `display_name`) and the entities (`canonical_name`, `entity_kind`, `house_slugs`) that the binding's read grants cover. A grant limited to a house shows that house and the entities placed in it; a grant limited to an entity shows that entity and its houses; client, task and sensitivity limits narrow facts, not names. An agent capped to `client-a` never sees another house or its entities. Calls are audited. `mycobrain-memory` builds its banner from it, and falls back to inferring names from readable facts against a store without it.

## History

`memory.read_authenticated_history(credential, audience, assertion_id, canonical_ref, limit)` returns one fact's supersession chain, oldest first: start from an assertion id or a canonical ref (every assertion recorded under it) and it follows supersessions both ways. Each row carries its effective and recorded times, status, house and entity, `superseded_by`, `superseded_at` and the `supersede_reason`, and `is_current`. Every row is checked against the binding's read grants and the walk only passes through rows the binding may read, so a chain that crosses into a house the binding cannot see stops there; a successor it cannot read is not named, nor is the reason that points to it. Calls are audited. `mycobrain-memory history` prints it.

## Source kinds

`memory.source_kind` names the kind of channel a fact came from, not the product that carried it: `manual`, `import`, `meeting_transcript`, `email`, `chat`, `document`, `note`, `voice_note`, `agent_session`, `calendar`, `crm`, `web`, plus `derived`, which only the reviewed path (0006) writes. An install that wants its own label adds it with `alter type memory.source_kind add value '...'`.

A fresh install defines only these. A store built from the earlier files keeps the install-specific labels it was created with, because its rows use them and Postgres cannot drop an enum value safely; `0009_generic_source_kinds.sql` adds the generic list beside them, and old rows read back unchanged. `contract.test.mjs` requires 0001 and 0009 to carry the same list.

## Extensions

Every memory function runs with an empty `search_path` and names extension objects by schema (`extensions.vector`, `extensions.digest`, `extensions.crypt`, `extensions.gen_random_uuid`), so pgcrypto and pgvector must live in the schema `extensions`. `0000_extensions.sql` arranges that in any database, as a superuser:

- it creates `extensions` and installs both extensions there when they are missing;
- when either already lives elsewhere (the engine migrations put both in `public`), it moves it with `alter extension ... set schema extensions`. Both are relocatable, and existing columns, indexes, defaults and operators are bound by object id, so nothing that already uses them changes;
- it grants `usage` on `extensions` to `public` and appends `extensions` to the database `search_path`, so code that names the objects without a schema (the engine's migrations and queries: `vector(1536)`, `::vector`, `<=>`, `crypt(...)`) still resolves them. This matches Supabase's default layout.

The database `search_path` applies to new sessions, so restart an engine that is already running against the database (or recycle its pool) after applying 0000. A role with its own `search_path` setting needs `extensions` added to it. 0000 is idempotent. 0001 checks the layout first and refuses, with nothing created, if either extension is outside `extensions`. `myco-brain/mcp-server/test/memory-coexistence-check.mjs` proves both orders (engine then memory, memory then engine) and the engine's unqualified references in each.

## Upgrading a store built from the earlier files

Earlier revisions of these files seeded one tenant and one human owner. They wrote the owner's principal id and the tenant slug into two row-level policies and fourteen function bodies as literals. Such a store may also carry an earlier copy of the dream merge (the three functions above, with the owner as a literal, merging without review). `0008_generalize_instance.sql` converts it in place, in one transaction:

- It creates `memory.instance_settings` and the helper functions exactly as `0001` does. The block is byte-identical in both files, and `contract.test.mjs` enforces that.
- It fills the settings row from the store's own rows. The tenant is the only tenant. The owner is the one principal recorded as `created_by` / `issued_by` / `granted_by` on bindings, credentials and grants (provisioning always recorded the owner there), or, with no bindings yet, the only human principal. To pin either, run `set memory.upgrade_tenant_slug = '...'` and/or `set memory.upgrade_owner_principal = '...'` in the same session first.
- It redefines each affected function from its live definition, with the owner literal replaced by `memory.owner_principal()` and the tenant lookup replaced by `memory.instance_tenant_id()`, and alters the two policies the same way. Nothing else in a definition changes, so a hot-patched function keeps its patch.
- It adds `dream_auto_merge` and redefines `memory.apply_dream_merge` from the current text (the block is byte-identical with `0007`), and generalizes `revert_dream_merge` and `list_current_assertions` like the other functions. If the store already merged without review, `dream_auto_merge` is set to `true`, so it keeps working exactly as before; otherwise it stays `false`.
- It refuses and rolls back if any of those definitions still carries the literal afterwards, for example because the pinned owner is not the one the definitions were written for.

Order: a store that carries the earlier dream merge applies `0008` through `0011`; `0007` refuses to run on it before `0008` (it would replace the autonomous merge before `0008` could see it) and is a no-op afterwards. A store without it applies `0007` through `0011`. Applying any of them again, or to a store built from the current files, changes nothing. The upgrade test proves the path end to end (see below).

## Files

- `0000_extensions.sql`: superuser preparation that places pgcrypto and pgvector in `extensions` and keeps unqualified references working (see "Extensions").
- `0001_canonical.sql`: ledger, evidence receipts, capability data, audit records, default-deny row-level policies, the no-login `memory_gateway` group role, and the instance settings: `memory.instance_settings`, `memory.owner_principal()`, `memory.instance_tenant_id()`, `memory.bootstrap_instance(...)`. It seeds nothing.
- `0002_gateway_api.sql`: credential-bound write primitives (`record_authenticated_source_receipt`, `record_authenticated_assertion`) and deployment-only provisioning (`provision_binding`, `grant_capability`). Provisioning acts on the bootstrapped tenant, records the owner as creator, and refuses to provision the owner as an agent.
- `0003_read_api.sql`: credential-bound read path (`read_authenticated_context`). Every row is checked against the binding's read grants; `as_of` selects effective time and `known_at` optionally limits results to what had been recorded by then. Reads are written to `audit_events`.
- `0004_write_api.sql`: credential-bound write path (`record_authenticated_memory`) that the MCP server's `brain.memory_write` calls. One idempotent call records the source receipt and the assertion, resolves the house by slug and entities by canonical name, checks the binding's write grants before any row is written, optionally supersedes a prior assertion under the authority and effective-time rules, and writes an audit row. The gateway assigns the owner principal, attestation `reported`, authority rank 2 and confidence 0.75; dossier, pattern and pricing_outcome facts are refused. A source receipt is provenance, not scope: facts from one source may land in different houses and scopes, each gated by the assertion-level grant check, and the receipt's classification only escalates to internal, never downgrades. Supersession closes the prior at the later of now and the successor's effective start, so a scheduled change leaves no gap and a not-yet-effective fact can still be corrected; `memory.supersede_assertion` from 0001 is redefined with the same rule. The idempotency digest renders timestamps in UTC so a replay from a differently configured connection still matches. The two 0002 primitives remain for callers that already hold receipt and entity ids.
- `0005_semantic_recall.sql`: embedding registration and storage, and the hybrid read `read_authenticated_hybrid_context`, which matches on meaning or words and counts what it returns as used. Authority still outranks relevance.
- `0006_derived_layer.sql`: the reviewed path for dossiers and patterns (dream runs, proposals, review, apply) and pricing outcomes.
- `0007_dream_merge.sql`: duplicate merges, their revert, the whole-store walk, and the `dream_auto_merge` setting (see "Dream merges").
- `0008_generalize_instance.sql`: the upgrade step described above.
- `0009_generic_source_kinds.sql`: adds the generic source kinds to a store built from earlier files; a no-op on a fresh install.
- `0010_catalog_read.sql`: `memory.read_authenticated_catalog` (see "Catalog").
- `0011_history_read.sql`: `memory.read_authenticated_history` (see "History").
- `templates/*.json`: the starter templates `mycobrain-memory init` offers (agency, design studio, architecture or landscape firm, solo consultant, custom). Not SQL; they shape the houses, the entity kinds and the session-start guidance.
- `verify.sh`: applies 0000 as the superuser and the owner's files to a throwaway database with the production role layout (a bypass-RLS owner, a non-bypass service login inheriting `memory_gateway`). It checks that a fresh install is empty and closed until bootstrapped, bootstraps a neutral fixture (tenant `acme-studio`, owner `alex`, houses `acme-studio`, `client-a`, `unassigned`), and exercises write, read, scope, idempotency, supersession, and bitemporal behavior at the SQL level. It checks the catalog read's scoping, provisions the two agent bindings described under "Sensitivity and agent bindings", and runs `derived-layer.test.sh` and `dream-merge.test.sh`. With `KEEP_DATABASE=1` it prints the `PORTABLE_MEMORY_E2E_*` values the CLI and MCP end-to-end tests read. Needs a superuser connection to a cluster with pgcrypto and pgvector. Two more checks live in the source repository, not in this package, and run when `MEMORY_VERIFY_EXTRAS_DIR` names their directory: an MCP stdio end to end (portable store, scope-capped credential, and the `store: legacy-myco` fallback label), and the upgrade test for stores built from the earlier single-business files, with its fixtures. `SKIP_MCP=1` and `SKIP_UPGRADE=1` skip them.
- `verify-lib.sh`: the shared checks, sourced by `verify.sh` and the upgrade test. The fixture (owner, tenant, houses, entity) is passed in, and a `TAG` suffix lets the checks run twice against one database.
- The upgrade test (source repository only): builds a store from the earlier files (read from git at `BASE_REF`, default `9129b61`) plus the earlier dream merge, populates it, applies `0008` through `0011`, and requires the same answers, a settings row derived from the store, a catalog identical to a fresh install apart from the original source-kind labels, a refused upgrade for a wrong owner, and no trace of the earlier business in the files in this directory.
- `dream-merge.test.sh`: contract for 0007, run with `AUTO_MERGE=off` (review required, then the setting turned on and off again), `on` or `legacy`. Same fixture variables as `derived-layer.test.sh`, plus `OTHER_HOUSE_SLUG`.
- `derived-layer.test.sh`: contract for 0006. Runs against any bootstrapped database as the schema owner; the fixture comes from `TENANT_SLUG`, `OWNER`, `HOUSE_SLUG`, `ENTITY` and `TAG`.
- `*.test.mjs`: dependency-free contract checks (`node --test memory-schema/*.test.mjs`, from `myco-brain/mcp-server`).

## Role layout the functions assume

The gateway functions are `security definer`, so they run as the schema owner. Every table has `force row level security`, and the policies read a per-transaction binding setting that the credential-bound gateway never sets. The owner must therefore be a role that bypasses RLS (or a superuser); otherwise even the bootstrap fails with a policy violation. Scope for gateway calls is enforced inside the functions through `binding_can_access`, never through those policies. The service login used by the MCP server must be a non-superuser, non-bypass member of `memory_gateway`, which holds no table privileges at all.

## MCP server configuration

`brain.memory_context` and `brain.memory_write` use this database when the server process has `MEMORY_DATABASE_URL`, `MEMORY_GATEWAY_CREDENTIAL`, and `MEMORY_GATEWAY_AUDIENCE` set. `MEMORY_DATABASE_URL_FILE` and `MEMORY_GATEWAY_CREDENTIAL_FILE` name files holding those values instead, so a client's MCP config carries paths rather than secrets (this is what `mycobrain-setup memory` writes). The credential never travels in tool input. Without those variables both tools answer that the memory store is not configured. The memory tools do not use the engine's `BRAIN_API_KEY`, workspace or call log. When the memory variables are set and no engine key is (a memory-only install, which is what `mycobrain-setup memory` writes), the server lists only these two tools and its MCP instructions describe only them; with an engine key as well, it lists everything and describes both layers.

Through `brain.memory_write`, `raw_payload` is the source body and is digested, never stored: every fact taken from the same source must send the same payload, or the same `source.content_sha256` when the body is not at hand (exactly one of the two is required), and `source.locator` says where the body lives. Content and the supersession reason pass through the same tag-stripping sanitizer as the legacy path. `span_id` is kept in the audit row; `metadata` is accepted for legacy compatibility and not stored. Houses are slugs; entities are canonical names, with `entity_kind` to disambiguate. Entities and their house assignments are created by an administrator, not through the gateway.
