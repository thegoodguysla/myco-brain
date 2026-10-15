import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const gateway = readFileSync(new URL("./0002_gateway_api.sql", import.meta.url), "utf8");

test("every gateway operation resolves the credential inside the privileged RPC", () => {
  assert.match(gateway, /create or replace function memory\.resolve_credential_context/i);
  assert.match(gateway, /memory\.authenticate_credential\(p_credential, p_audience\)/i);
  assert.match(gateway, /record_authenticated_source_receipt\(/i);
  assert.match(gateway, /record_authenticated_assertion\(/i);
  assert.doesNotMatch(gateway, /set_config\('memory\.(tenant_id|binding_id)/i);
});

test("agent writes can reach only receipt-backed owner records through capability checks", () => {
  assert.match(gateway, /create or replace function memory\.record_authenticated_source_receipt/i);
  assert.match(gateway, /create or replace function memory\.record_authenticated_assertion/i);
  assert.match(gateway, /memory\.binding_can_access\(/i);
  assert.match(gateway, /context\.tenant_id, memory\.owner_principal\(\)/i);
  assert.match(gateway, /primary_receipt_id/i);
  assert.match(gateway, /insert into memory\.assertion_evidence/i);
  assert.match(gateway, /p_fact_type = 'lesson'/i);
  assert.match(gateway, /p_fact_type in \('dossier', 'pattern', 'pricing_outcome'\)/i);
});

test("credential provisioning accepts only a bcrypt hash and stays outside the agent gateway", () => {
  assert.match(gateway, /create or replace function memory\.provision_binding/i);
  assert.match(gateway, /p_credential_hash !~ /i);
  assert.match(gateway, /PostgreSQL-compatible bcrypt hash/i);
  assert.match(gateway, /p_agent_principal_id = memory\.owner_principal\(\)/i);
  assert.match(gateway, /where tenant_id = memory\.instance_tenant_id\(\)/i);
  assert.doesNotMatch(gateway, /where slug = /i);
  assert.match(gateway, /revoke all on function memory\.provision_binding/i);
  assert.doesNotMatch(gateway, /grant execute on function memory\.provision_binding[\s\S]*to memory_gateway/i);
  assert.doesNotMatch(gateway, /raw_payload/i);
});

test("all agent-executable functions use a fixed search path and explicit grants", () => {
  assert.equal((gateway.match(/set search_path = ''/g) ?? []).length, 6);
  assert.match(gateway, /revoke all on function memory\.supersede_assertion[\s\S]*from memory_gateway/i);
  assert.match(gateway, /grant execute on function memory\.record_authenticated_source_receipt/i);
  assert.match(gateway, /grant execute on function memory\.record_authenticated_assertion/i);
});
