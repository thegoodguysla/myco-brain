import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const schema = readFileSync(new URL("./0001_canonical.sql", import.meta.url), "utf8");
const upgrade = readFileSync(new URL("./0008_generalize_instance.sql", import.meta.url), "utf8");
const dreamMerge = readFileSync(new URL("./0007_dream_merge.sql", import.meta.url), "utf8");
const catalogRead = readFileSync(new URL("./0010_catalog_read.sql", import.meta.url), "utf8");
const laterFiles = ["0002_gateway_api.sql", "0003_read_api.sql", "0004_write_api.sql", "0005_semantic_recall.sql", "0006_derived_layer.sql", "0007_dream_merge.sql", "0010_catalog_read.sql", "0011_history_read.sql"]
  .map((name) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8"));

function markedBlock(text, name) {
  const start = text.indexOf(`-- BEGIN ${name}`);
  const end = text.indexOf(`-- END ${name}`);
  assert.ok(start >= 0 && end > start, `${name} block markers missing`);
  return text.slice(start, end);
}
const instanceBlock = (text) => markedBlock(text, "instance settings");

test("defines the complete memory category contract with a standalone memory schema", () => {
  for (const type of [
    "source_kind", "relation_kind", "lifecycle_kind", "fact_type_kind",
    "assertion_type_kind", "domain_kind", "assertion_status", "volatility_kind",
    "attestation_kind", "sensitivity_kind",
  ]) {
    assert.match(schema, new RegExp(`create type memory\\.${type} as enum`, "i"));
  }
  assert.match(schema, /create schema if not exists memory/i);
  assert.doesNotMatch(schema, /references\s+(public\.)?(workspaces|claims|hyobjects|ingestion_sources|proposals)\b/i);
});

test("keeps source bodies and legacy raw payloads out of the assertion ledger", () => {
  assert.match(schema, /create table memory\.source_receipts/i);
  assert.match(schema, /content_digest bytea not null/i);
  assert.doesNotMatch(schema, /raw_payload/i);
  assert.doesNotMatch(schema, /create table memory\.source_bodies/i);
  assert.match(schema, /primary_receipt_id uuid not null/i);
  assert.match(schema, /references memory\.source_receipts\(tenant_id, receipt_id\)/i);
});

test("keeps semantic retrieval as a rebuildable, model-versioned index", () => {
  assert.match(schema, /create extension if not exists vector with schema extensions/i);
  assert.match(schema, /create table memory\.embedding_models/i);
  assert.match(schema, /create table memory\.assertion_embeddings/i);
  assert.match(schema, /embedding extensions\.vector not null/i);
  assert.match(schema, /source_content_digest bytea not null/i);
});

test("requires RLS, authority history, and a derived-only Dream layer", () => {
  for (const table of ["assertions", "source_receipts", "agent_bindings", "credential_issuances", "capability_grants", "assertion_embeddings"]) {
    assert.match(schema, new RegExp(`alter table memory\\.${table} force row level security`, "i"));
  }
  assert.match(schema, /create table memory\.assertion_supersessions/i);
  assert.match(schema, /create table memory\.assertion_events/i);
  assert.match(schema, /create or replace function memory\.supersede_assertion/i);
  assert.match(schema, /lower-authority or lower-confidence assertion cannot supersede/i);
  assert.match(schema, /create table memory\.pricing_outcomes/i);
  assert.match(schema, /create table memory\.dream_proposals/i);
  assert.match(schema, /derived boolean not null default false/i);
  for (const table of ["entities", "assertion_evidence", "assertion_events", "assertion_supersessions"]) {
    assert.match(schema, new RegExp(`create policy [a-z_]+ on memory\\.${table} for select`, "i"));
  }
  assert.match(schema, /create role memory_gateway nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls/i);
  assert.match(schema, /revoke all on all functions in schema memory from public/i);
  assert.match(schema, /grant usage on schema memory to memory_gateway/i);
  assert.match(schema, /create or replace function memory\.authenticate_credential/i);
  assert.match(schema, /extensions\.crypt\(p_credential, issuance\.credential_hash\)/i);
  assert.match(schema, /grant execute on function memory\.authenticate_credential\(text, text\) to memory_gateway/i);
  assert.match(schema, /set search_path = ''/i);
});

test("holds the tenant and owner in instance settings and seeds no business", () => {
  assert.match(schema, /create table if not exists memory\.instance_settings/i);
  assert.match(schema, /create or replace function memory\.owner_principal\(\)/i);
  assert.match(schema, /create or replace function memory\.instance_tenant_id\(\)/i);
  assert.match(schema, /create or replace function memory\.bootstrap_instance\(/i);
  assert.match(schema, /revoke all on function memory\.bootstrap_instance\(text, text, text, text, jsonb\) from public/i);
  assert.doesNotMatch(schema, /grant execute on function memory\.bootstrap_instance/i);
  assert.match(schema, /memory\.can_access\('read', tenant_id, memory\.owner_principal\(\), null, entity_id/i);
  // Outside the bootstrap function body, nothing inserts tenants, principals or houses.
  const outsideBlock = schema.replace(instanceBlock(schema), "");
  assert.doesNotMatch(outsideBlock, /insert into memory\.(tenants|principals|houses)/i);
  for (const text of [outsideBlock, ...laterFiles]) {
    assert.doesNotMatch(text, /principal_id = '[a-z][a-z0-9_-]*'|, '[a-z][a-z0-9_-]*', (house_ref|lesson_agent_id|null, null)/);
    assert.doesNotMatch(text, /where slug = '[a-z0-9-]+'/i);
    assert.doesNotMatch(text, /insert into memory\.houses/i);
  }
});

test("the upgrade migration re-declares the instance settings block verbatim and runs in one transaction", () => {
  assert.equal(instanceBlock(upgrade), instanceBlock(schema));
  assert.match(upgrade, /^begin;$/m);
  assert.match(upgrade, /^commit;$/m);
  assert.match(upgrade, /to_regclass\('memory\.instance_settings'\) is null/);
  assert.match(upgrade, /memory\.upgrade_owner_principal/);
  assert.match(upgrade, /Upgrade incomplete/);
});

const generic = readFileSync(new URL("./0009_generic_source_kinds.sql", import.meta.url), "utf8");
const extensions = readFileSync(new URL("./0000_extensions.sql", import.meta.url), "utf8");

function sourceKindsIn0001(text) {
  const match = text.match(/create type memory\.source_kind as enum \(([^)]*)\)/i);
  assert.ok(match, "source_kind enum missing from 0001");
  return [...match[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
}

test("source kinds are generic channel kinds, and 0009 adds exactly the 0001 list", () => {
  const fresh = sourceKindsIn0001(schema);
  const added = [...generic.matchAll(/alter type memory\.source_kind add value if not exists '([a-z_]+)';/g)].map((m) => m[1]);
  assert.deepEqual(added, fresh);
  // Exactly the generic list: no product or install-specific channel. (The
  // original install's channel names are kept out of these files by the leak
  // check in upgrade.test.sh.)
  assert.deepEqual(fresh, [
    "manual", "import", "meeting_transcript", "email", "chat", "document",
    "note", "voice_note", "agent_session", "calendar", "crm", "web",
  ]);
  for (const text of laterFiles) {
    assert.doesNotMatch(text.replace(/^--.*$/gm, ""), /source_kind add value if not exists '(?!derived')/);
  }
  assert.doesNotMatch(generic.replace(/^--.*$/gm, ""), /\bdrop\b|rename value/i);
});

test("0000 places pgcrypto and pgvector in the extensions schema and 0001 refuses any other placement", () => {
  assert.match(extensions, /alter extension %I set schema extensions/);
  assert.match(extensions, /create extension %I with schema extensions/);
  assert.match(extensions, /grant usage on schema extensions to public/i);
  assert.match(extensions, /alter database %I set search_path/);
  assert.match(schema, /Extensions outside the extensions schema/);
  assert.ok(schema.indexOf("Extensions outside the extensions schema") < schema.indexOf("create extension if not exists pgcrypto"),
    "0001 must check the placement before create extension if not exists, which would silently no-op");
});

test("dream merges wait for review unless the instance turns dream_auto_merge on", () => {
  const setting = markedBlock(dreamMerge, "dream merge setting");
  assert.match(setting, /add column if not exists dream_auto_merge boolean not null default false/);
  const apply = markedBlock(dreamMerge, "dream merge apply");
  assert.match(apply, /create or replace function memory\.apply_dream_merge\(/);
  assert.match(apply, /settings\.dream_auto_merge/);
  assert.match(apply, /has not been reviewed/);
  // 0008 carries both blocks verbatim, so an upgraded store runs the same code.
  assert.equal(markedBlock(upgrade, "dream merge setting"), setting);
  assert.equal(markedBlock(upgrade, "dream merge apply"), apply);
  // An upgraded store that merged without review keeps doing so.
  assert.match(upgrade, /memory\.upgrade_dream_merge_autonomous/);
  assert.match(upgrade, /'apply_dream_merge', 'revert_dream_merge', 'list_current_assertions'/);
  // 0007 refuses to replace an earlier autonomous merge before 0008 has seen it.
  assert.match(dreamMerge, /apply 0008_generalize_instance\.sql first/);
  for (const fn of ["apply_dream_merge", "revert_dream_merge", "list_current_assertions"]) {
    assert.match(dreamMerge, new RegExp(`grant execute on function memory\\.${fn}\\(`));
  }
  assert.match(dreamMerge, /alter type memory\.event_kind add value if not exists 'restored'/);
});

test("the catalog read is credential-bound and scoped by read grants", () => {
  assert.match(catalogRead, /create or replace function memory\.read_authenticated_catalog\(\s*p_credential text,\s*p_audience text\s*\)/);
  assert.match(catalogRead, /security definer/);
  assert.match(catalogRead, /memory\.resolve_credential_context\(p_credential, p_audience\)/);
  assert.match(catalogRead, /capability\.action in \('read', 'admin'\)/);
  assert.match(catalogRead, /revoke all on function memory\.read_authenticated_catalog\(text, text\) from public/);
  assert.match(catalogRead, /grant execute on function memory\.read_authenticated_catalog\(text, text\) to memory_gateway/);
  assert.match(catalogRead, /'memory\.read_catalog'/);
});
