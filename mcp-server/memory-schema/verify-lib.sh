# Shared by verify.sh and upgrade.test.sh; source it, do not run it.
#
# Callers set PGHOST/PGPORT, PGSUPERUSER, and the globals DB, ADMIN and SERVICE
# before calling anything here. core_checks additionally reads the fixture:
#
#   OWNER          the instance owner principal
#   TENANT_SLUG    the tenant slug
#   HOUSES         space-separated house slugs that must exist
#   HOUSE_PRIMARY  a house used for client facts
#   HOUSE_SECOND   a second house, to prove one source can feed two
#   ENTITY         a client entity name (created here if missing)
#   TAG            suffix that keeps credentials, runtimes, refs and keys
#                  unique, so the checks can run twice against one database
#                  (empty by default)

super() { psql -U "$PGSUPERUSER" -d postgres -v ON_ERROR_STOP=1 -qtA "$@"; }
as_admin() { PGPASSWORD=verify psql -U "$ADMIN" -d "$DB" -v ON_ERROR_STOP=1 -qtA "$@"; }
as_service() { PGPASSWORD=verify psql -U "$SERVICE" -d "$DB" -v ON_ERROR_STOP=1 -qtA "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok   $*"; }

# create_database <db>: owned by $ADMIN, with pgcrypto and pgvector placed in
# the extensions schema by 0000_extensions.sql, run as the superuser.
create_database() {
  super -c "create database $1 owner $ADMIN" >/dev/null
  psql -U "$PGSUPERUSER" -d "$1" -v ON_ERROR_STOP=1 -q -f "${SCHEMA_DIR:-$HERE}/0000_extensions.sql" >/dev/null 2>&1 \
    || fail "0000_extensions.sql failed on $1"
  psql -U "$PGSUPERUSER" -d "$1" -v ON_ERROR_STOP=1 -q -c "grant all on schema extensions to $ADMIN" >/dev/null
}

# The current schema files the owner applies, in order. 0008 and 0009 are
# upgrade steps for older stores and change nothing on a store built from
# these files.
SCHEMA_FILES="0001_canonical.sql 0002_gateway_api.sql 0003_read_api.sql 0004_write_api.sql 0005_semantic_recall.sql 0006_derived_layer.sql 0007_dream_merge.sql 0008_generalize_instance.sql 0009_generic_source_kinds.sql 0010_catalog_read.sql 0011_history_read.sql"

# Source kind for the shared-meeting checks. It must exist in the store under
# test: upgrade.test.sh uses a label the earlier files defined until 0009 runs.
MEETING_KIND="${MEETING_KIND:-meeting_transcript}"

# Enum labels a store built from earlier files keeps beside the current ones.
# catalog_fingerprint leaves them out so an upgraded store can still be
# compared with a fresh install; upgrade.test.sh checks them separately.
IGNORE_ENUM_LABELS="${IGNORE_ENUM_LABELS:-}"

# Structural fingerprint of the memory schema: every function (definition and
# grants), policy, column, constraint and index. Two stores with the same
# fingerprint run the same code against the same shape.
catalog_fingerprint() {
  as_admin -c "
    select 'function ' || proc.oid::regprocedure::text || ' ' || md5(pg_get_functiondef(proc.oid)) || ' ' || coalesce(array_to_string(proc.proacl, ','), '')
    from pg_proc proc join pg_namespace ns on ns.oid = proc.pronamespace where ns.nspname = 'memory'
    union all
    select 'policy ' || tablename || '.' || policyname || ' ' || cmd || ' ' || coalesce(qual, '') || ' / ' || coalesce(with_check, '')
    from pg_policies where schemaname = 'memory'
    union all
    select 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '')
    from information_schema.columns where table_schema = 'memory'
    union all
    select 'constraint ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(con.oid)
    from pg_constraint con join pg_namespace ns on ns.oid = con.connamespace where ns.nspname = 'memory'
    union all
    select 'index ' || indexdef from pg_indexes where schemaname = 'memory'
    union all
    select 'enum ' || type.typname || ' ' || label.enumlabel
    from pg_enum label join pg_type type on type.oid = label.enumtypid join pg_namespace ns on ns.oid = type.typnamespace
    where ns.nspname = 'memory'
      and not (type.typname = 'source_kind' and label.enumlabel = any(string_to_array('$IGNORE_ENUM_LABELS', ' ')))
    union all
    select 'rls ' || relname || ' ' || relrowsecurity || ' ' || relforcerowsecurity
    from pg_class class join pg_namespace ns on ns.oid = class.relnamespace where ns.nspname = 'memory' and relkind = 'r'
    order by 1"
}

# The credential-bound write and read paths, end to end at the SQL level.
core_checks() {
  local T="${TAG:-}"
  CRED="verify-credential-0123456789abcdef$T"

  # Provision one binding with a read grant limited to normal sensitivity and a
  # full write grant, plus a second binding with no read grant at all.
  BINDING=$(as_admin -c "select memory.provision_binding('claude-code$T', 'claude-code$T', 'mcp.claude$T', extensions.crypt('$CRED', extensions.gen_salt('bf')), 'verify')")
  as_admin -c "select memory.grant_capability('$BINDING', 'write', '$OWNER', null, null, null, null, 'internal', 'verify write')" >/dev/null
  as_admin -c "select memory.grant_capability('$BINDING', 'read',  '$OWNER', null, null, null, null, 'normal',   'verify read')" >/dev/null
  as_admin -c "select memory.provision_binding('other-agent$T', 'other-agent$T', 'mcp.other$T', extensions.crypt('other-$CRED', extensions.gen_salt('bf')), 'other')" >/dev/null
  pass "bindings provisioned"

  # The owner is a human principal and can never be provisioned as an agent.
  if as_admin -c "select memory.provision_binding('$OWNER', 'owner-as-agent$T', 'mcp.owner$T', extensions.crypt('owner-$CRED', extensions.gen_salt('bf')), 'owner')" >/dev/null 2>&1; then fail "the owner was provisioned as an agent"; fi
  pass "the owner principal cannot be provisioned as an agent"

  # Service login cannot touch tables directly.
  if as_service -c "select count(*) from memory.assertions" >/dev/null 2>&1; then fail "service login can read assertions directly"; fi
  if as_service -c "select count(*) from memory.instance_settings" >/dev/null 2>&1; then fail "service login can read instance settings directly"; fi
  pass "service login has no direct table access"

  # The service login has no access to the extensions schema; a real gateway
  # computes the SHA-256 digest client-side and sends bytes, as done here.
  local DIGEST_N DIGEST_I RECEIPT_NORMAL RECEIPT_INTERNAL A1 A2 A3 ROWS READ NOW_ROWS EARLY SNAPSHOT AUDIT
  DIGEST_N=$(as_admin -c "select encode(extensions.digest('n$T','sha256'),'hex')")
  DIGEST_I=$(as_admin -c "select encode(extensions.digest('i$T','sha256'),'hex')")
  RECEIPT_NORMAL=$(as_service -c "select memory.record_authenticated_source_receipt('$CRED','mcp.claude$T','manual','verify://normal$T', now(), decode('$DIGEST_N','hex'), null, 'normal', null, null, null)")
  RECEIPT_INTERNAL=$(as_service -c "select memory.record_authenticated_source_receipt('$CRED','mcp.claude$T','manual','verify://internal$T', now(), decode('$DIGEST_I','hex'), null, 'internal', null, null, null)")

  A1=$(as_service -c "select memory.record_authenticated_assertion('$CRED','mcp.claude$T','$RECEIPT_NORMAL','The owner prefers Tuesday morning calls.','2026-09-01', null, null, 'internal', 'active', 'assertion', 'preference', 'personal', 'slow', null, 'verify-idem-1$T', 'verify-trace-1')")
  A2=$(as_service -c "select memory.record_authenticated_assertion('$CRED','mcp.claude$T','$RECEIPT_INTERNAL','Internal margin note about Tuesday pricing.','2026-09-01', null, null, 'internal', 'active', 'assertion', 'state', 'revenue', 'slow', null, 'verify-idem-2$T', 'verify-trace-2')")
  [ "$(as_admin -c "select principal_id from memory.assertions where assertion_id = '$A1'")" = "$OWNER" ] || fail "gateway assertion not recorded under the owner"
  pass "assertions written through the gateway, under the owner principal"

  READ="select assertion_id from memory.read_authenticated_context('$CRED','mcp.claude$T', %s, null, null, null, null, null, null, null, null, null, 10)"

  # Query search returns the normal-sensitivity row and hides the internal one
  # because the read grant caps sensitivity at normal.
  ROWS=$(as_service -c "$(printf "$READ" "'Tuesday'")")
  echo "$ROWS" | grep -q "$A1" || fail "normal row not returned"
  if echo "$ROWS" | grep -q "$A2"; then fail "internal row leaked past a normal-only read grant"; fi
  pass "sensitivity cap enforced per row"

  # No query enumerates by filters.
  ROWS=$(as_service -c "$(printf "$READ" "null")")
  echo "$ROWS" | grep -q "$A1" || fail "enumeration without a query failed"
  pass "filter-only enumeration works"

  # A stop-word-only query is treated as no query rather than matching nothing.
  ROWS=$(as_service -c "$(printf "$READ" "'the of'")")
  echo "$ROWS" | grep -q "$A1" || fail "stop-word query should not hide rows"
  pass "stop-word query degrades to enumeration"

  # A binding without a read grant sees nothing, and a bad credential is rejected.
  ROWS=$(as_service -c "select count(*) from memory.read_authenticated_context('other-$CRED','mcp.other$T', null, null, null, null, null, null, null, null, null, null, 10)")
  [ "$ROWS" = "0" ] || fail "binding without read grant returned rows"
  if as_service -c "select count(*) from memory.read_authenticated_context('wrong-$CRED','mcp.claude$T', null, null, null, null, null, null, null, null, null, null, 10)" >/dev/null 2>&1; then fail "bad credential accepted"; fi
  pass "no read grant means no rows; bad credential rejected"

  # Bitemporal: supersede A1 with a successor backdated to 2026-08-15.
  A3=$(as_service -c "select memory.record_authenticated_assertion('$CRED','mcp.claude$T','$RECEIPT_NORMAL','The owner prefers Thursday morning calls.','2026-08-15', null, null, 'internal', 'active', 'assertion', 'preference', 'personal', 'slow', null, 'verify-idem-3$T', 'verify-trace-3')")
  as_admin -c "update memory.assertions set effective_from = '2026-08-15T00:00:00Z' where assertion_id = '$A3'" >/dev/null
  as_admin -c "update memory.assertions set effective_from = '2026-08-01T00:00:00Z', recorded_at = '2026-08-05T00:00:00Z' where assertion_id = '$A1'" >/dev/null
  # memory.supersede_assertion needs a binding session context, which only the
  # gateway transaction sets; the harness records the same two rows directly.
  as_admin -c "insert into memory.assertion_supersessions (tenant_id, superseded_assertion_id, successor_assertion_id, reason) select tenant_id, '$A1', '$A3', 'verify supersession' from memory.assertions where assertion_id = '$A1'" \
    -c "update memory.assertions set status = 'superseded', effective_to = now() where assertion_id = '$A1'" >/dev/null

  NOW_ROWS=$(as_service -c "$(printf "$READ" "'calls'")")
  echo "$NOW_ROWS" | grep -q "$A3" || fail "successor missing from current read"
  if echo "$NOW_ROWS" | grep -q "$A1"; then fail "superseded row still current"; fi
  pass "current read shows the successor only"

  EARLY=$(as_service -c "select assertion_id from memory.read_authenticated_context('$CRED','mcp.claude$T','calls','2026-08-10T00:00:00Z', null, null, null, null, null, null, null, null, 10)")
  echo "$EARLY" | grep -q "$A1" || fail "as_of before the successor should return the original"
  if echo "$EARLY" | grep -q "$A3"; then fail "successor visible before its effective_from"; fi
  pass "as_of before the successor returns the original"

  SNAPSHOT=$(as_service -c "select assertion_id from memory.read_authenticated_context('$CRED','mcp.claude$T','calls','2026-08-20T00:00:00Z', '2026-08-20T00:00:00Z', null, null, null, null, null, null, null, 10)")
  echo "$SNAPSHOT" | grep -q "$A1" || fail "known_at snapshot should still show the original before the supersession was recorded"
  if echo "$SNAPSHOT" | grep -q "$A3"; then fail "known_at snapshot shows a successor recorded later"; fi
  pass "known_at snapshot hides the later correction"

  # Unknown house is an error, not a silent widening.
  if as_service -c "select count(*) from memory.read_authenticated_context('$CRED','mcp.claude$T', null, null, null, 'no-such-house', null, null, null, null, null, null, 10)" >/dev/null 2>&1; then fail "unknown house accepted"; fi
  pass "unknown house rejected"

  AUDIT=$(as_admin -c "select count(*) from memory.audit_events where action = 'memory.read_context'")
  [ "$AUDIT" -ge 5 ] || fail "read audit events missing"
  pass "reads are audited ($AUDIT events)"

  # ── Write path: memory.record_authenticated_memory ──────────────────────
  local DIGEST_W HOUSE_COUNT WANT WRITE CREDS W1 A_W1 W1R CAPPED DIGEST_C CAPPED_OK W2 RESOLVED W3 A_W3 STATUS W3R BACKDATED W4 CLOSE GAP LATER W5 STATUS4 TZ_A TZ_B DIGEST_S S1 S2 S3 RCLASS WAUDIT slug
  DIGEST_W=$(as_admin -c "select encode(extensions.digest('write-source$T','sha256'),'hex')")
  WANT=0; for slug in $HOUSES; do WANT=$((WANT + 1)); done
  HOUSE_COUNT=$(as_admin -c "select count(*) from memory.houses house join memory.tenants tenant on tenant.tenant_id = house.tenant_id where tenant.slug = '$TENANT_SLUG' and house.slug in ($(printf "'%s'," $HOUSES | sed 's/,$//'))")
  [ "$HOUSE_COUNT" = "$WANT" ] || fail "expected houses $HOUSES, found $HOUSE_COUNT of $WANT"
  as_admin -c "insert into memory.entities (tenant_id, canonical_name, entity_kind) select tenant_id, '$ENTITY', 'client' from memory.tenants where slug = '$TENANT_SLUG' on conflict do nothing" >/dev/null

  WRITE="select assertion_id, receipt_id, created from memory.record_authenticated_memory(%s, 'manual', 'verify://write-source$T', now(), decode('$DIGEST_W','hex'), null, %s, null, null, %s, '2026-09-01', '2026-09-01T00:00:00Z', null, %s, null, null, null, %s, 'active', 'assertion', 'preference', 'personal', 'slow', %s, null, %s, 'verify-write-trace', %s, %s, null)"
  CREDS="'$CRED','mcp.claude$T'"

  W1=$(as_service -c "$(printf "$WRITE" "$CREDS" null "'The owner prefers Tuesday calls (2026-09-01).'" null "'internal'" "'normal'" "'verify-write-0001$T'" null null)")
  A_W1=${W1%%|*}; [ "${W1##*|}" = "t" ] || fail "first write not created"
  pass "write recorded through record_authenticated_memory"

  W1R=$(as_service -c "$(printf "$WRITE" "$CREDS" null "'The owner prefers Tuesday calls (2026-09-01).'" null "'internal'" "'normal'" "'verify-write-0001$T'" null null)")
  [ "${W1R%%|*}" = "$A_W1" ] && [ "${W1R##*|}" = "f" ] || fail "replay was not idempotent"
  pass "replay returns the same assertion without creating"

  if as_service -c "$(printf "$WRITE" "$CREDS" null "'A different fact under the same key.'" null "'internal'" "'normal'" "'verify-write-0001$T'" null null)" >/dev/null 2>&1; then fail "changed replay accepted"; fi
  pass "replay with changed content rejected"

  # The binding's write grant allows internal, but the source receipt for
  # 'verify://write-source' was created at normal: a second fact from that source
  # may still be internal. A separate binding with a normal-capped write grant
  # must be refused an internal write.
  CAPPED=$(as_admin -c "select memory.provision_binding('capped-agent$T', 'capped-agent$T', 'mcp.capped$T', extensions.crypt('capped-$CRED', extensions.gen_salt('bf')), 'capped')")
  as_admin -c "select memory.grant_capability('$CAPPED', 'write', '$OWNER', null, null, null, null, 'normal', 'verify capped write')" >/dev/null
  DIGEST_C=$(as_admin -c "select encode(extensions.digest('capped-source$T','sha256'),'hex')")
  if as_service -c "select assertion_id from memory.record_authenticated_memory('capped-$CRED','mcp.capped$T', 'manual', 'verify://capped-source$T', now(), decode('$DIGEST_C','hex'), null, null, null, null, 'Internal margin note.', '2026-09-01', '2026-09-01T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'state', 'revenue', 'slow', 'internal', null, 'verify-capped-0001$T', 'verify-capped-trace', null, null, null)" >/dev/null 2>&1; then fail "scope-capped write accepted an internal fact"; fi
  CAPPED_OK=$(as_service -c "select created from memory.record_authenticated_memory('capped-$CRED','mcp.capped$T', 'manual', 'verify://capped-source$T', now(), decode('$DIGEST_C','hex'), null, null, null, null, 'Public note.', '2026-09-01', '2026-09-01T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'state', 'delivery', 'slow', 'normal', null, 'verify-capped-0002$T', 'verify-capped-trace', null, null, null)")
  [ "$CAPPED_OK" = "t" ] || fail "scope-capped binding could not write within its cap"
  pass "write above the binding's sensitivity cap rejected; within cap accepted"

  if as_service -c "$(printf "$WRITE" "'wrong-$CRED','mcp.claude$T'" null "'x'" null "'internal'" "'normal'" "'verify-write-bad$T'" null null)" >/dev/null 2>&1; then fail "bad credential accepted a write"; fi
  pass "bad credential rejected on write"

  if as_service -c "$(printf "$WRITE" "$CREDS" "'no-such-house'" "'Client fact.'" null "'client'" "'normal'" "'verify-write-nohouse$T'" null null)" >/dev/null 2>&1; then fail "unknown house accepted"; fi
  if as_service -c "$(printf "$WRITE" "$CREDS" null "'Client fact without a house.'" null "'client'" "'normal'" "'verify-write-clientnohouse$T'" null null)" >/dev/null 2>&1; then fail "client fact without a house accepted"; fi
  pass "unknown house and houseless client fact rejected"

  W2=$(as_service -c "select assertion_id, created from memory.record_authenticated_memory($CREDS, 'manual', 'verify://client-entity$T', now(), decode('$DIGEST_W','hex'), 'https://example.test/client', '$HOUSE_PRIMARY', 'client-scope', null, '$ENTITY agreed to a Q4 retainer on 2026-09-01.', '2026-09-01', '2026-09-01T00:00:00Z', null, '$ENTITY', 'client', null, null, 'client', 'active', 'assertion', 'commitment', 'revenue', 'deal_clock', 'normal', 'https://example.test/card', 'verify-write-client-0001$T', 'verify-write-trace', null, null, null)")
  [ "${W2##*|}" = "t" ] || fail "house and entity resolution write failed"
  RESOLVED=$(as_admin -c "select house.slug || '/' || entity.canonical_name || '/' || assertion.attestation || '/' || assertion.authority_rank from memory.assertions assertion join memory.houses house on house.house_id = assertion.house_id join memory.entities entity on entity.entity_id = assertion.entity_id where assertion.assertion_id = '${W2%%|*}'")
  [ "$RESOLVED" = "$HOUSE_PRIMARY/$ENTITY/reported/2" ] || fail "resolved scope or gateway-assigned authority wrong: $RESOLVED"
  pass "house and entity resolve by name; gateway assigns reported / rank 2"

  if as_service -c "$(printf "$WRITE" "$CREDS" null "'The owner prefers Thursday calls (2026-09-02).'" null "'internal'" "'normal'" "'verify-write-0002$T'" "'$A_W1'" null)" >/dev/null 2>&1; then fail "supersession without a reason accepted"; fi
  W3=$(as_service -c "select assertion_id, superseded_assertion_id from memory.record_authenticated_memory($CREDS, 'manual', 'verify://write-source$T', now(), decode('$DIGEST_W','hex'), null, null, null, null, 'The owner prefers Thursday calls (2026-09-02).', '2026-09-02', '2026-09-02T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'preference', 'personal', 'slow', 'normal', null, 'verify-write-0002$T', 'verify-write-trace', '$A_W1', 'The owner changed the preferred day', null)")
  [ "${W3##*|}" = "$A_W1" ] || fail "supersession id not echoed"
  A_W3=${W3%%|*}
  STATUS=$(as_admin -c "select status from memory.assertions where assertion_id = '$A_W1'")
  [ "$STATUS" = "superseded" ] || fail "prior assertion not superseded"
  W3R=$(as_service -c "select created from memory.record_authenticated_memory($CREDS, 'manual', 'verify://write-source$T', now(), decode('$DIGEST_W','hex'), null, null, null, null, 'The owner prefers Thursday calls (2026-09-02).', '2026-09-02', '2026-09-02T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'preference', 'personal', 'slow', 'normal', null, 'verify-write-0002$T', 'verify-write-trace', '$A_W1', 'The owner changed the preferred day', null)")
  [ "$W3R" = "f" ] || fail "supersession replay was not idempotent"
  pass "supersession through the gateway; reason required; replay idempotent"

  BACKDATED=$(as_service -c "$(printf "$WRITE" "$CREDS" null "'Backdated successor.'" null "'internal'" "'normal'" "'verify-write-0003$T'" "'$A_W3'" "'too early'")" 2>&1 || true)
  echo "$BACKDATED" | grep -q "cannot become effective before" || fail "backdated successor accepted: $BACKDATED"
  pass "backdated successor rejected"

  # Future-dated successor: the prior stays effective until the successor takes effect.
  W4=$(as_service -c "select assertion_id from memory.record_authenticated_memory($CREDS, 'manual', 'verify://write-source$T', now(), decode('$DIGEST_W','hex'), null, null, null, null, 'The owner prefers Friday calls from 2027-01-01.', '2026-09-02', '2027-01-01T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'preference', 'personal', 'slow', 'normal', null, 'verify-write-0004$T', 'verify-write-trace', '$A_W3', 'scheduled change', null)")
  CLOSE=$(as_admin -c "select to_char(effective_to at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from memory.assertions where assertion_id = '$A_W3'")
  [ "$CLOSE" = "2027-01-01T00:00:00Z" ] || fail "prior was not closed at the successor's effective_from: $CLOSE"
  GAP=$(as_service -c "select assertion_id from memory.read_authenticated_context('$CRED','mcp.claude$T','calls', null, null, null, null, null, null, null, null, null, 10)")
  echo "$GAP" | grep -q "$A_W3" || fail "prior missing from the current read before the successor takes effect"
  if echo "$GAP" | grep -q "$W4"; then fail "future-dated successor visible before its effective_from"; fi
  LATER=$(as_service -c "select assertion_id from memory.read_authenticated_context('$CRED','mcp.claude$T','calls', '2027-02-01T00:00:00Z', null, null, null, null, null, null, null, null, 10)")
  echo "$LATER" | grep -q "$W4" || fail "future-dated successor missing after its effective_from"
  if echo "$LATER" | grep -q "$A_W3"; then fail "prior still current after the successor took effect"; fi
  pass "future-dated successor: no gap, prior stays current until the change"

  # Correcting a not-yet-effective assertion must not trip the interval check.
  W5=$(as_service -c "select assertion_id from memory.record_authenticated_memory($CREDS, 'manual', 'verify://write-source$T', now(), decode('$DIGEST_W','hex'), null, null, null, null, 'The owner prefers Saturday calls from 2027-01-01 instead.', '2026-09-02', '2027-01-01T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'preference', 'personal', 'slow', 'normal', null, 'verify-write-0005$T', 'verify-write-trace', '$W4', 'corrected before it took effect', null)")
  # The chain history_checks walks: A_W1 -> A_W3 -> W4 -> W5, each with its reason.
  HISTORY_CHAIN="$A_W1 $A_W3 $W4 $W5"
  [ -n "$W5" ] || fail "correcting a future-dated assertion failed"
  STATUS4=$(as_admin -c "select status || '/' || coalesce(effective_to::text, 'open') from memory.assertions where assertion_id = '$W4'")
  [ "${STATUS4%%/*}" = "superseded" ] || fail "future-dated prior not marked superseded: $STATUS4"
  LATER=$(as_service -c "select assertion_id from memory.read_authenticated_context('$CRED','mcp.claude$T','calls', '2027-02-01T00:00:00Z', null, null, null, null, null, null, null, null, 10)")
  echo "$LATER" | grep -q "$W5" || fail "replacement of the future-dated assertion missing"
  if echo "$LATER" | grep -q "$W4"; then fail "superseded future-dated assertion still visible"; fi
  pass "a not-yet-effective assertion can be corrected"

  # Idempotency must not depend on the connection's time zone.
  TZ_A=$(as_service -c "set timezone = 'America/Los_Angeles'; select created from memory.record_authenticated_memory($CREDS, 'manual', 'verify://write-source$T', now(), decode('$DIGEST_W','hex'), null, null, null, null, 'Time zone independent fact.', '2026-09-01', '2026-09-01T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'state', 'systems', 'static', 'normal', null, 'verify-write-tz$T', 'verify-write-trace', null, null, null)" | tail -1)
  TZ_B=$(as_service -c "set timezone = 'Asia/Tokyo'; select created from memory.record_authenticated_memory($CREDS, 'manual', 'verify://write-source$T', now(), decode('$DIGEST_W','hex'), null, null, null, null, 'Time zone independent fact.', '2026-09-01', '2026-09-01T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'state', 'systems', 'static', 'normal', null, 'verify-write-tz$T', 'verify-write-trace', null, null, null)" | tail -1)
  [ "$TZ_A" = "t" ] && [ "$TZ_B" = "f" ] || fail "replay across time zones was not idempotent ($TZ_A/$TZ_B)"
  pass "idempotency is independent of the session time zone"

  # One source may yield facts for different houses; the receipt escalates but never downgrades sensitivity.
  DIGEST_S=$(as_admin -c "select encode(extensions.digest('shared-source$T','sha256'),'hex')")
  S1=$(as_service -c "select created from memory.record_authenticated_memory($CREDS, '$MEETING_KIND', 'verify://shared-meeting$T', now(), decode('$DIGEST_S','hex'), null, '$HOUSE_PRIMARY', null, null, '$ENTITY wants a Q4 kickoff (2026-09-01).', '2026-09-01', '2026-09-01T00:00:00Z', null, '$ENTITY', 'client', null, null, 'client', 'active', 'assertion', 'commitment', 'delivery', 'deal_clock', 'normal', null, 'verify-shared-0001$T', 'verify-write-trace', null, null, null)")
  S2=$(as_service -c "select created from memory.record_authenticated_memory($CREDS, '$MEETING_KIND', 'verify://shared-meeting$T', now(), decode('$DIGEST_S','hex'), null, null, null, null, 'The owner wants Fridays kept free (2026-09-01).', '2026-09-01', '2026-09-01T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'preference', 'personal', 'slow', 'internal', null, 'verify-shared-0002$T', 'verify-write-trace', null, null, null)")
  S3=$(as_service -c "select created from memory.record_authenticated_memory($CREDS, '$MEETING_KIND', 'verify://shared-meeting$T', now(), decode('$DIGEST_S','hex'), null, '$HOUSE_SECOND', null, null, 'The second house needs the deck by Friday (2026-09-01).', '2026-09-01', '2026-09-01T00:00:00Z', null, null, null, null, null, 'internal', 'active', 'assertion', 'commitment', 'delivery', 'deal_clock', 'normal', null, 'verify-shared-0003$T', 'verify-write-trace', null, null, null)")
  [ "$S1$S2$S3" = "ttt" ] || fail "facts from one source into different scopes were refused ($S1$S2$S3)"
  RCLASS=$(as_admin -c "select content_classification from memory.source_receipts where external_ref = 'verify://shared-meeting$T'")
  [ "$RCLASS" = "internal" ] || fail "receipt classification did not escalate to internal"
  pass "one source feeds several scopes; receipt sensitivity escalates only"

  ROWS=$(as_service -c "$(printf "$READ" "'calls'")")
  echo "$ROWS" | grep -q "$A_W3" || fail "gateway-written successor missing from read"
  if echo "$ROWS" | grep -q "$A_W1"; then fail "gateway-superseded assertion still current"; fi
  pass "read reflects the gateway write and supersession"

  # The hybrid read (0005) applies the same owner scope; with no embedding it
  # is a keyword read.
  ROWS=$(as_service -c "select assertion_id from memory.read_authenticated_hybrid_context('$CRED','mcp.claude$T','calls', null, null, null, null, null, null, null, null, null, null, null, null, 10)")
  echo "$ROWS" | grep -q "$A_W3" || fail "hybrid read missing the current successor"
  if echo "$ROWS" | grep -q "$A_W1"; then fail "hybrid read returned a superseded assertion"; fi
  pass "hybrid read returns owner facts under the same rules"

  WAUDIT=$(as_admin -c "select count(*) from memory.audit_events where action = 'memory.write_assertion'")
  [ "$WAUDIT" -ge 12 ] || fail "write audit events missing ($WAUDIT)"
  pass "writes are audited ($WAUDIT events)"
}

# memory.read_authenticated_catalog (0010): the names a binding may read,
# scoped by its read grants. Reads the same fixture as core_checks and needs
# core_checks to have run (it reuses its full-read credential).
catalog_checks() {
  local T="${TAG:-}" CAT HOUSE_A HOUSE_B CAPPED_C ENTITY_C NONE OWNER_NAME AUDIT slug
  local IN_SECOND="Catalog Client$T" IN_PRIMARY="Catalog Studio$T"
  as_admin -c "
    with tenant as (select tenant_id from memory.tenants where slug = '$TENANT_SLUG'),
    made as (
      insert into memory.entities (tenant_id, canonical_name, entity_kind)
      select tenant_id, name, 'client' from tenant, (values ('$IN_SECOND'), ('$IN_PRIMARY')) names(name)
      returning tenant_id, entity_id, canonical_name)
    insert into memory.entity_house_assignments (tenant_id, entity_id, house_id, effective_from, recorded_by)
    select made.tenant_id, made.entity_id, house.house_id, now() - interval '1 day', '$OWNER'
    from made join memory.houses house on house.tenant_id = made.tenant_id
     and house.slug = case made.canonical_name when '$IN_SECOND' then '$HOUSE_SECOND' else '$HOUSE_PRIMARY' end" >/dev/null

  CAPPED_C=$(as_admin -c "select memory.provision_binding('catalog-capped$T', 'catalog-capped$T', 'mcp.catcap$T', extensions.crypt('catcap-$CRED', extensions.gen_salt('bf')), 'catalog')")
  as_admin -c "select memory.grant_capability('$CAPPED_C', 'read', '$OWNER', house_id, null, null, null, 'internal', 'one house') from memory.houses where slug = '$HOUSE_SECOND'" >/dev/null
  ENTITY_C=$(as_admin -c "select memory.provision_binding('catalog-entity$T', 'catalog-entity$T', 'mcp.catent$T', extensions.crypt('catent-$CRED', extensions.gen_salt('bf')), 'catalog')")
  as_admin -c "select memory.grant_capability('$ENTITY_C', 'read', '$OWNER', null, entity_id, null, null, 'normal', 'one entity') from memory.entities where canonical_name = '$IN_PRIMARY'" >/dev/null

  # houses / entities / owner, as the service login sees them.
  CAT() {
    as_service -c "select (select coalesce(string_agg(h ->> 'slug', ' ' order by h ->> 'slug'), '') from jsonb_array_elements(c -> 'houses') h)
                   || '|' || (select coalesce(string_agg(e ->> 'canonical_name', ',' order by e ->> 'canonical_name'), '') from jsonb_array_elements(c -> 'entities') e)
                   || '|' || (c -> 'owner' ->> 'principal_id') || '|' || coalesce(c -> 'owner' ->> 'display_name', '')
                   from memory.read_authenticated_catalog('$1', '$2') c"
  }
  OWNER_NAME=$(as_admin -c "select display_name from memory.principals where principal_id = '$OWNER'")

  local FULL; FULL=$(CAT "$CRED" "mcp.claude$T")
  for slug in $HOUSES; do
    echo " ${FULL%%|*} " | grep -q " $slug " || fail "catalog for a full read grant misses house $slug: $FULL"
  done
  echo "$FULL" | grep -q "$IN_SECOND" && echo "$FULL" | grep -q "$IN_PRIMARY" || fail "catalog for a full read grant misses entities: $FULL"
  [ "${FULL#*|*|}" = "$OWNER|$OWNER_NAME" ] || fail "catalog owner is not $OWNER|$OWNER_NAME: ${FULL#*|*|}"
  pass "catalog: a full read grant sees every house and entity, and the owner's name"

  NONE=$(CAT "catcap-$CRED" "mcp.catcap$T")
  [ "${NONE%%|*}" = "$HOUSE_SECOND" ] || fail "a binding capped to $HOUSE_SECOND sees houses: ${NONE%%|*}"
  NONE=${NONE#*|}
  echo ",${NONE%%|*}," | grep -q ",$IN_SECOND," || fail "a binding capped to $HOUSE_SECOND misses $IN_SECOND: ${NONE%%|*}"
  if echo ",${NONE%%|*}," | grep -q ",$IN_PRIMARY,"; then fail "a binding capped to $HOUSE_SECOND sees $IN_PRIMARY"; fi
  # Every entity it sees is placed in that house, and lists no other.
  [ "$(as_service -c "select count(*) from jsonb_array_elements(memory.read_authenticated_catalog('catcap-$CRED', 'mcp.catcap$T') -> 'entities') e
                      where e -> 'house_slugs' <> jsonb_build_array('$HOUSE_SECOND')")" = "0" ] \
    || fail "a binding capped to $HOUSE_SECOND sees an entity placed elsewhere, or a house it cannot read"
  pass "catalog: a binding capped to $HOUSE_SECOND never sees $HOUSE_PRIMARY or its entities"

  NONE=$(CAT "catent-$CRED" "mcp.catent$T")
  [ "${NONE%|*|*}" = "$HOUSE_PRIMARY|$IN_PRIMARY" ] || fail "an entity-capped binding sees: $NONE"
  pass "catalog: an entity-capped binding sees that entity and the house it is placed in"

  NONE=$(CAT "other-$CRED" "mcp.other$T")
  [ "$NONE" = "||$OWNER|$OWNER_NAME" ] || fail "a binding without a read grant sees names: $NONE"
  if as_service -c "select memory.read_authenticated_catalog('wrong-$CRED', 'mcp.claude$T')" >/dev/null 2>&1; then fail "catalog accepted a bad credential"; fi
  pass "catalog: no read grant means no names; a bad credential is rejected"

  AUDIT=$(as_admin -c "select count(*) from memory.audit_events where action = 'memory.read_catalog'")
  [ "$AUDIT" -ge 4 ] || fail "catalog reads are not audited ($AUDIT)"
  pass "catalog reads are audited ($AUDIT events)"
}

# memory.read_authenticated_history (0011): one fact's supersession chain with
# its reasons, through the gateway. Needs core_checks to have run (it reuses
# its credentials and the chain it built: HISTORY_CHAIN).
history_checks() {
  local T="${TAG:-}" A1 A3 A4 A5 ROWS N AUDIT OUT start
  read -r A1 A3 A4 A5 <<<"$HISTORY_CHAIN"
  [ -n "$A5" ] || fail "history_checks needs core_checks first"
  for start in "$A1" "$A3" "$A5"; do
    ROWS=$(as_service -c "select assertion_id || '|' || coalesce(superseded_by::text, '-') || '|' || coalesce(supersede_reason, '-') || '|' || is_current::text
                          from memory.read_authenticated_history('$CRED', 'mcp.claude$T', '$start', null, 50)")
    [ "$(echo "$ROWS" | wc -l | tr -d ' ')" = "4" ] || fail "history from $start does not return the 4-fact chain: $ROWS"
    echo "$ROWS" | grep -qx "$A1|$A3|The owner changed the preferred day|false" || fail "history misses the first supersession and its reason: $ROWS"
    echo "$ROWS" | grep -qx "$A3|$A4|scheduled change|false" || fail "history misses the second supersession and its reason: $ROWS"
    echo "$ROWS" | grep -qx "$A5|-|-|true" || fail "history misses the current fact: $ROWS"
  done
  # Oldest first.
  [ "$(as_service -c "select string_agg(assertion_id::text, ' ') from memory.read_authenticated_history('$CRED', 'mcp.claude$T', '$A3', null, 50)")" = "$A1 $A3 $A4 $A5" ] \
    || fail "history is not ordered oldest first"
  pass "history: a supersession chain comes back whole from any fact in it, oldest first, with each reason"

  N=$(as_service -c "select count(*) from memory.read_authenticated_history('other-$CRED', 'mcp.other$T', '$A3', null, 50)")
  [ "$N" = "0" ] || fail "a binding without a read grant sees history ($N rows)"
  N=$(as_service -c "select count(*) from memory.read_authenticated_history('catcap-$CRED', 'mcp.catcap$T', '$A3', null, 50)")
  [ "$N" = "0" ] || [ "$(as_admin -c "select house.slug from memory.assertions a join memory.houses house on house.house_id = a.house_id where a.assertion_id = '$A3'")" = "$HOUSE_SECOND" ] \
    || fail "a binding capped to $HOUSE_SECOND sees history of a fact elsewhere ($N rows)"
  if as_service -c "select * from memory.read_authenticated_history('wrong-$CRED', 'mcp.claude$T', '$A3', null, 50)" >/dev/null 2>&1; then fail "history accepted a bad credential"; fi
  OUT=$(as_service -c "select * from memory.read_authenticated_history('$CRED', 'mcp.claude$T', null, null, 50)" 2>&1 || true)
  echo "$OUT" | grep -q "needs an assertion id or a canonical ref" || fail "history without a starting point was not refused: $OUT"
  pass "history: scoped by read grants; a bad credential or no starting point is refused"

  AUDIT=$(as_admin -c "select count(*) from memory.audit_events where action = 'memory.read_history'")
  [ "$AUDIT" -ge 5 ] || fail "history reads are not audited ($AUDIT)"
  pass "history reads are audited ($AUDIT events)"
}
