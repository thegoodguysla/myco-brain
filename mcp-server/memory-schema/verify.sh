#!/usr/bin/env bash
# Applies the portable-memory schema to a throwaway database with the
# production role layout, bootstraps it for a neutral fixture business
# (tenant acme-studio, owner alex, houses acme-studio / client-a / unassigned),
# and exercises the credential-bound write and read paths, the derived layer
# and Dream merges. Requires a superuser connection to a
# PostgreSQL 16+ cluster that has pgcrypto and pgvector available.
#
#   PGHOST=127.0.0.1 PGPORT=5432 PGSUPERUSER=postgres ./verify.sh
#
# The superuser connection uses libpq's normal PGPASSWORD / .pgpass lookup.
# The two throwaway roles are created with the password "verify".
# Nothing here touches an existing database: it creates and drops
# portable_memory_verify and the roles memory_admin_verify / memory_service_verify.
# Set KEEP_DATABASE=1 to leave them in place (for the vitest e2e);
# the script then prints the service connection details it created.
#
# Two further checks live outside the published package, in the source
# repository it is built from: an MCP stdio end-to-end run against that
# repository's server (portable store, scope cap and the store=legacy-myco
# fallback label), and the upgrade test for stores built from the earlier
# single-business files. Set MEMORY_VERIFY_EXTRAS_DIR to the directory that
# holds mcp-e2e.mjs and upgrade.test.sh to run them; the repository's
# own wrapper does. SKIP_MCP=1 and SKIP_UPGRADE=1 skip
# them individually.
set -euo pipefail

export PGHOST="${PGHOST:-127.0.0.1}"
export PGPORT="${PGPORT:-5432}"
PGSUPERUSER="${PGSUPERUSER:-postgres}"
DB=portable_memory_verify
ADMIN=memory_admin_verify
SERVICE=memory_service_verify
LEGACY_DB=brain_legacy_verify
LEGACY_ROLE=brain_legacy_verify
CRED="verify-credential-0123456789abcdef"
HERE="$(cd "$(dirname "$0")" && pwd)"
SCHEMA_DIR="$HERE"
EXTRAS="${MEMORY_VERIFY_EXTRAS_DIR:-}"

# Neutral fixture. A real install names its own business in bootstrap_instance.
OWNER=alex
TENANT_SLUG=acme-studio
HOUSES="acme-studio client-a unassigned"
HOUSE_PRIMARY=acme-studio
HOUSE_SECOND=client-a
ENTITY="Northwind Labs"
TAG=""
. "$HERE/verify-lib.sh"

cleanup() {
  super -c "drop database if exists $DB" >/dev/null 2>&1 || true
  super -c "drop database if exists $LEGACY_DB" >/dev/null 2>&1 || true
  super -c "drop role if exists $SERVICE" -c "drop role if exists $ADMIN" -c "drop role if exists $LEGACY_ROLE" >/dev/null 2>&1 || true
}
if [ "${KEEP_DATABASE:-0}" != "1" ]; then trap cleanup EXIT; fi
cleanup

# Production layout: the schema owner bypasses RLS (security definer functions
# run as it); the service login inherits memory_gateway and bypasses nothing.
super -c "create role $ADMIN login nosuperuser bypassrls createrole password 'verify'" >/dev/null
create_database "$DB"

for file in $SCHEMA_FILES; do
  as_admin -q -f "$HERE/$file" >/dev/null 2>&1 || fail "could not apply $file"
  pass "applied $file"
done

[ "$(as_admin -c "select count(*) from pg_tables where schemaname='memory'")" = "20" ] || fail "expected 20 tables"
[ "$(as_admin -c "select count(*) from pg_policies where schemaname='memory'")" = "21" ] || fail "expected 21 policies"
pass "20 tables, 21 policies"

# A fresh install holds no tenant, owner or house until it is bootstrapped,
# and nothing can be provisioned before then.
[ "$(as_admin -c "select (select count(*) from memory.tenants) + (select count(*) from memory.principals) + (select count(*) from memory.houses) + (select count(*) from memory.instance_settings)")" = "0" ] \
  || fail "a fresh install was seeded with data"
OUT=$(as_admin -c "select memory.provision_binding('early-agent', 'early-agent', 'mcp.early', extensions.crypt('early-$CRED', extensions.gen_salt('bf')), 'early')" 2>&1 || true)
echo "$OUT" | grep -q "has not been bootstrapped" || fail "provisioning before bootstrap was not refused: $OUT"
pass "fresh install is empty and closed until bootstrapped"

super -c "create role $SERVICE login nosuperuser nobypassrls inherit password 'verify' in role memory_gateway" \
  -c "grant connect on database $DB to $SERVICE" >/dev/null
if as_service -c "select memory.bootstrap_instance('evil', 'Evil', 'mallory', 'Mallory', '[]')" >/dev/null 2>&1; then fail "the gateway login could bootstrap the instance"; fi
pass "only the schema owner can bootstrap"

BOOT="select memory.bootstrap_instance('$TENANT_SLUG', 'Acme Studio', '$OWNER', 'Alex', '[{\"slug\": \"acme-studio\", \"display_name\": \"Acme Studio\"}, \"client-a\"]'::jsonb)"
TENANT_ID=$(as_admin -c "$BOOT")
[ -n "$TENANT_ID" ] || fail "bootstrap returned no tenant"
[ "$(as_admin -c "$BOOT")" = "$TENANT_ID" ] || fail "a repeated bootstrap was not idempotent"
if as_admin -c "select memory.bootstrap_instance('$TENANT_SLUG', 'Acme Studio', 'someone-else', 'Someone', '[]')" >/dev/null 2>&1; then fail "a bootstrap for a different owner was accepted"; fi
if as_admin -c "select memory.bootstrap_instance('other-tenant', 'Other', '$OWNER', 'Alex', '[]')" >/dev/null 2>&1; then fail "a bootstrap for a different tenant was accepted"; fi
[ "$(as_admin -c "select tenant.slug || '/' || settings.owner_principal_id || '/' || principal.kind from memory.instance_settings settings join memory.tenants tenant using (tenant_id) join memory.principals principal on principal.tenant_id = settings.tenant_id and principal.principal_id = settings.owner_principal_id")" = "$TENANT_SLUG/$OWNER/human" ] \
  || fail "instance settings do not name the bootstrapped tenant and owner"
pass "bootstrap seeds tenant, owner and houses; repeats are idempotent; a second identity is refused"

# Re-applying 0007, 0008, 0010 and 0011 to a bootstrapped install changes nothing.
BEFORE=$(catalog_fingerprint)
for file in 0007_dream_merge.sql 0008_generalize_instance.sql 0010_catalog_read.sql 0011_history_read.sql; do
  as_admin -q -f "$HERE/$file" >/dev/null 2>&1 || fail "re-applying $file failed"
done
[ "$(catalog_fingerprint)" = "$BEFORE" ] || fail "re-applying 0007, 0008, 0010 or 0011 changed the catalog"
[ "$(as_admin -c "select dream_auto_merge from memory.instance_settings")" = "f" ] || fail "a fresh install merges without review"
pass "0007, 0008, 0010 and 0011 are no-ops on a current install; unreviewed merges are off"

core_checks
catalog_checks
history_checks

# The bindings an installer gives the owner's own agents: read and write at
# internal, so an agent recalls what it wrote under the CLI's default
# sensitivity. (core_checks' claude-code binding reads only normal, on purpose,
# to prove the cap.) Plus one agent capped to the second house, to show a
# client-scoped banner. Printed for the CLI end-to-end test under KEEP_DATABASE.
AGENT_CRED="agent-$CRED"
AGENT=$(as_admin -c "select memory.provision_binding('owner-agent', 'owner-agent', 'mcp.agent', extensions.crypt('$AGENT_CRED', extensions.gen_salt('bf')), 'agent')")
as_admin -c "select memory.grant_capability('$AGENT', 'write', '$OWNER', null, null, null, null, 'internal', 'owner agent')" \
  -c "select memory.grant_capability('$AGENT', 'read', '$OWNER', null, null, null, null, 'internal', 'owner agent')" >/dev/null
SCOPED=$(as_admin -c "select memory.provision_binding('scoped-agent', 'scoped-agent', 'mcp.scoped', extensions.crypt('scoped-$CRED', extensions.gen_salt('bf')), 'scoped')")
as_admin -c "select memory.grant_capability('$SCOPED', 'read', '$OWNER', house_id, null, null, null, 'internal', 'second house only') from memory.houses where slug = '$HOUSE_SECOND'" >/dev/null
pass "owner agent (read and write at internal) and a second-house agent provisioned"

# ── MCP server end to end (stdio), portable and legacy ───────────────────
if [ -z "$EXTRAS" ]; then
  echo "skip MCP stdio end to end and upgrade test (MEMORY_VERIFY_EXTRAS_DIR not set)"
elif [ "${SKIP_MCP:-0}" != "1" ]; then
  SERVER_DIR="$EXTRAS/../packages/mcp-server"
  command -v node >/dev/null || fail "node is required for the MCP end-to-end checks (SKIP_MCP=1 to skip)"
  [ -f "$SERVER_DIR/dist/index.js" ] || fail "build packages/mcp-server first (npm install --legacy-peer-deps && npm run build); SKIP_MCP=1 to skip"

  # Throwaway legacy Myco schema for the fallback label, applied the way CI does it.
  super -c "create role $LEGACY_ROLE login superuser password 'verify'" >/dev/null
  super -c "create database $LEGACY_DB owner $LEGACY_ROLE" >/dev/null
  for migration in "$EXTRAS"/../supabase/migrations/*.sql; do
    PGPASSWORD=verify psql -U "$LEGACY_ROLE" -d "$LEGACY_DB" -v ON_ERROR_STOP=1 -q -f "$migration" >/dev/null 2>&1 || fail "legacy migration failed: $(basename "$migration")"
  done
  PGPASSWORD=verify psql -U "$LEGACY_ROLE" -d "$LEGACY_DB" -v ON_ERROR_STOP=1 -q -c "insert into workspaces (workspace_id, name, slug, plan, settings, tenant_id, status) values ('00000000-0000-4000-a000-00000000a048', 'Verify', 'verify', 'free', '{}'::jsonb, '00000000-0000-0000-0000-000000000001', 'active') on conflict (workspace_id) do nothing" >/dev/null
  pass "legacy Myco schema applied for the fallback check"

  STAMP="verify$$"
  LEGACY_URL="postgresql://$LEGACY_ROLE:verify@$PGHOST:$PGPORT/$LEGACY_DB"
  SERVICE_URL="postgresql://$SERVICE:verify@$PGHOST:$PGPORT/$DB"
  API_KEY="brain_00000000-0000-4000-a000-00000000a048_00000000-0000-4000-a000-00000000a049_verify"

  # DOTENV_CONFIG_PATH keeps a developer .env from re-injecting MEMORY_* into
  # the spawned server; the legacy run must see none of those variables.
  env -u MEMORY_DATABASE_URL -u MEMORY_GATEWAY_CREDENTIAL -u MEMORY_GATEWAY_AUDIENCE \
    DOTENV_CONFIG_PATH=/dev/null \
    DATABASE_URL="$LEGACY_URL" DATABASE_SSL=false BRAIN_API_KEY="$API_KEY" MCP_E2E_STAMP="$STAMP" \
    MEMORY_DATABASE_URL="$SERVICE_URL" MEMORY_DATABASE_SSL=false \
    MEMORY_GATEWAY_CREDENTIAL="$CRED" MEMORY_GATEWAY_AUDIENCE="mcp.claude" \
    node "$EXTRAS/mcp-e2e.mjs" portable || fail "MCP portable e2e failed"

  env -u MEMORY_DATABASE_URL -u MEMORY_GATEWAY_CREDENTIAL -u MEMORY_GATEWAY_AUDIENCE \
    DOTENV_CONFIG_PATH=/dev/null \
    DATABASE_URL="$LEGACY_URL" DATABASE_SSL=false BRAIN_API_KEY="$API_KEY" MCP_E2E_STAMP="$STAMP" \
    MEMORY_DATABASE_URL="$SERVICE_URL" MEMORY_DATABASE_SSL=false \
    MEMORY_GATEWAY_CREDENTIAL="capped-$CRED" MEMORY_GATEWAY_AUDIENCE="mcp.capped" \
    node "$EXTRAS/mcp-e2e.mjs" capped || fail "MCP scope-capped e2e failed"

  env -u MEMORY_DATABASE_URL -u MEMORY_GATEWAY_CREDENTIAL -u MEMORY_GATEWAY_AUDIENCE -u MEMORY_DATABASE_SSL \
    DOTENV_CONFIG_PATH=/dev/null \
    DATABASE_URL="$LEGACY_URL" DATABASE_SSL=false BRAIN_API_KEY="$API_KEY" MCP_E2E_STAMP="$STAMP" \
    node "$EXTRAS/mcp-e2e.mjs" legacy || fail "MCP legacy fallback e2e failed"
  pass "MCP server end to end: portable store, scope cap, and legacy fallback label"
fi

# The derived layer has its own contract file so it can also be run against a
# database that is already live, where recreating roles is not an option.
RUN_SQL="env PGPASSWORD=verify psql -U $ADMIN -d $DB -v ON_ERROR_STOP=1 -qtA" \
  TENANT_SLUG="$TENANT_SLUG" OWNER="$OWNER" HOUSE_SLUG="$HOUSE_SECOND" ENTITY="$ENTITY" \
  "$HERE/derived-layer.test.sh" || fail "derived-layer contract failed"

RUN_SQL="env PGPASSWORD=verify psql -U $ADMIN -d $DB -v ON_ERROR_STOP=1 -qtA" \
  OWNER="$OWNER" HOUSE_SLUG="$HOUSE_SECOND" OTHER_HOUSE_SLUG="$HOUSE_PRIMARY" AUTO_MERGE=off \
  "$HERE/dream-merge.test.sh" || fail "dream-merge contract failed"

# The same checks against a store built from the earlier, single-business
# files and then upgraded with 0008.
if [ -n "$EXTRAS" ] && [ "${SKIP_UPGRADE:-0}" != "1" ]; then
  "$EXTRAS/upgrade.test.sh" || fail "upgrade path failed"
fi

echo "all checks passed"
if [ "${KEEP_DATABASE:-0}" = "1" ]; then
  echo "kept: PORTABLE_MEMORY_E2E_URL=postgresql://$SERVICE:verify@$PGHOST:$PGPORT/$DB"
  echo "kept: PORTABLE_MEMORY_E2E_CREDENTIAL=$CRED"
  echo "kept: PORTABLE_MEMORY_E2E_AUDIENCE=mcp.claude"
  echo "kept: PORTABLE_MEMORY_E2E_AGENT_CREDENTIAL=$AGENT_CRED"
  echo "kept: PORTABLE_MEMORY_E2E_AGENT_AUDIENCE=mcp.agent"
  echo "kept: PORTABLE_MEMORY_E2E_SCOPED_CREDENTIAL=scoped-$CRED"
  echo "kept: PORTABLE_MEMORY_E2E_SCOPED_AUDIENCE=mcp.scoped"
fi
