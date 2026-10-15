import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const writeApi = readFileSync(new URL("./0004_write_api.sql", import.meta.url), "utf8");
// The credential-bound gateway function alone; the session-bound
// memory.supersede_assertion redefinition that follows it legitimately uses
// the session binding.
const gatewayFn = writeApi.slice(
  writeApi.indexOf("create or replace function memory.record_authenticated_memory"),
  writeApi.indexOf("create or replace function memory.supersede_assertion"),
);

test("the write path resolves the credential inside the privileged RPC and never trusts session settings", () => {
  assert.match(gatewayFn, /memory\.resolve_credential_context\(p_credential, p_audience\)/i);
  assert.doesNotMatch(writeApi, /set_config\('memory\.(tenant_id|binding_id)/i);
  assert.doesNotMatch(gatewayFn, /current_setting\(/i);
  assert.doesNotMatch(gatewayFn, /memory\.current_(binding|tenant)_id\(\)/i);
  assert.equal((writeApi.match(/set search_path = ''/g) ?? []).length, 4);
});

test("scope is checked against the binding's grants before any row is written", () => {
  const check = writeApi.indexOf("memory.binding_can_access(\n    context.binding_id, 'write'");
  const insert = writeApi.indexOf("insert into memory.source_receipts");
  assert.ok(check > 0 && insert > check, "capability check must precede the first insert");
  assert.match(writeApi, /memory\.owner_principal\(\), house_ref, entity_ref/i);
  assert.match(writeApi, /raise exception 'The authenticated binding cannot write this assertion' using errcode = '42501'/i);
});

test("the gateway assigns principal, attestation, authority and confidence itself", () => {
  assert.match(writeApi, /context\.tenant_id, memory\.owner_principal\(\), lesson_agent_id/i);
  assert.match(writeApi, /'reported', p_sensitivity,\s*2, 0\.75, 1, now\(\)/i);
  assert.match(writeApi, /p_fact_type in \('dossier', 'pattern', 'pricing_outcome'\)/i);
  assert.doesNotMatch(writeApi, /p_authority_rank|p_attestation|p_confidence/i);
  assert.doesNotMatch(writeApi, /raw_payload/i);
});

test("houses and entities are resolved by name, receipts are replay-safe, and idempotency covers the temporal fields", () => {
  assert.match(writeApi, /create or replace function memory\.resolve_house_id/i);
  assert.match(writeApi, /create or replace function memory\.resolve_entity_id/i);
  assert.match(writeApi, /raise exception 'Unknown house %'/i);
  assert.match(writeApi, /is ambiguous; supply entity_kind/i);
  assert.match(writeApi, /A source receipt cannot be replayed with changed content/i);
  assert.doesNotMatch(writeApi, /belongs to a different scope/i);
  assert.match(writeApi, /content_classification = 'normal' and p_sensitivity = 'internal'/i);
  assert.match(writeApi, /to_char\(effective_from_value at time zone 'UTC'/i);
  assert.match(writeApi, /to_char\(p_effective_to at time zone 'UTC'/i);
  assert.match(writeApi, /'supersedes', p_supersedes/i);
  assert.match(writeApi, /An idempotency key cannot be replayed with a changed assertion/i);
});

test("supersession keeps the authority and effective-time rules and stays idempotent", () => {
  assert.match(writeApi, /lower-authority or lower-confidence assertion cannot supersede/i);
  assert.match(writeApi, /cannot become effective before the assertion it supersedes/i);
  assert.match(writeApi, /Only an active assertion can be superseded/i);
  assert.match(writeApi, /A supersession reason is required/i);
  assert.match(writeApi, /insert into memory\.assertion_supersessions/i);
  assert.match(writeApi, /event_kind, actor_binding_id, reason, replacement_assertion_id/i);
  assert.match(writeApi, /not exists \(\s*select 1 from memory\.assertion_supersessions/i);
  assert.match(writeApi, /close_at := greatest\(now\(\), successor\.effective_from\)/i);
  assert.match(writeApi, /close_at := greatest\(now\(\), successor_assertion\.effective_from\)/i);
  assert.match(writeApi, /create or replace function memory\.supersede_assertion/i);
  assert.doesNotMatch(writeApi, /least\(coalesce\([a-z_.]*effective_to, now\(\)\), now\(\)\)/i);
});

test("the write path seeds no houses; houses come from memory.bootstrap_instance", () => {
  assert.doesNotMatch(writeApi, /insert into memory\.houses/i);
  assert.doesNotMatch(writeApi, /memory\.tenants/i);
});

test("writes are audited and only the gateway role may execute the write; helpers stay private", () => {
  assert.match(writeApi, /insert into memory\.audit_events/i);
  assert.match(writeApi, /'memory\.write_assertion'/i);
  assert.match(writeApi, /revoke all on function memory\.resolve_house_id\(uuid, text\) from public/i);
  assert.match(writeApi, /revoke all on function memory\.resolve_entity_id\(uuid, text, text\) from public/i);
  assert.match(writeApi, /revoke all on function memory\.record_authenticated_memory\([\s\S]*?\) from public/i);
  assert.match(writeApi, /grant execute on function memory\.record_authenticated_memory\([\s\S]*?\) to memory_gateway/i);
  assert.doesNotMatch(writeApi, /grant execute on function memory\.resolve_(house|entity)_id/i);
});
