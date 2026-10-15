import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const readApi = readFileSync(new URL("./0003_read_api.sql", import.meta.url), "utf8");

test("the read path resolves the credential inside the privileged RPC and never trusts session settings", () => {
  assert.match(readApi, /create or replace function memory\.read_authenticated_context/i);
  assert.match(readApi, /memory\.resolve_credential_context\(p_credential, p_audience\)/i);
  assert.doesNotMatch(readApi, /set_config\('memory\.(tenant_id|binding_id)/i);
  assert.doesNotMatch(readApi, /current_setting\(/i);
  assert.match(readApi, /security definer/i);
  assert.match(readApi, /set search_path = ''/i);
});

test("every returned row is checked against the binding's read grants", () => {
  assert.match(readApi, /memory\.binding_can_access\(\s*context\.binding_id, 'read'/i);
  assert.match(readApi, /assertion\.principal_id = memory\.owner_principal\(\)/i);
  assert.match(readApi, /assertion\.sensitivity\s*\)/i);
});

test("temporal filters distinguish effective time from knowledge time", () => {
  assert.match(readApi, /assertion\.effective_from <= as_of/i);
  assert.match(readApi, /known_at is null or assertion\.recorded_at <= known_at/i);
  assert.match(readApi, /successor\.effective_from > as_of/i);
  assert.match(readApi, /known_at is not null and successor\.recorded_at > known_at/i);
  assert.match(readApi, /supersession\.created_at > known_at/i);
});

test("filters narrow by resolved house and entity and reject unknown names", () => {
  assert.match(readApi, /raise exception 'Unknown house %'/i);
  assert.match(readApi, /raise exception 'Unknown entity %'/i);
  assert.match(readApi, /is ambiguous; supply entity_kind/i);
  assert.match(readApi, /websearch_to_tsquery\('english', p_query\)/i);
  assert.match(readApi, /numnode\(query_filter\) = 0/i);
});

test("reads are audited and the function is granted only to the gateway role", () => {
  assert.match(readApi, /insert into memory\.audit_events/i);
  assert.match(readApi, /'memory\.read_context'/i);
  assert.match(readApi, /revoke all on function memory\.read_authenticated_context[\s\S]*from public/i);
  assert.match(readApi, /grant execute on function memory\.read_authenticated_context[\s\S]*to memory_gateway/i);
});
