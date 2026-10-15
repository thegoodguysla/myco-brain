#!/usr/bin/env bash
# Contract test for 0006_derived_layer.sql — the reviewed path 0004 refuses to
# take. Checks the three properties the migration exists to guarantee:
# a dossier applies without review, a pattern does not, and the payload that
# was reviewed is the payload that lands.
#
# Runs against any bootstrapped database that already has 0001-0006 applied,
# as the schema owner. Point RUN_SQL at a psql invocation:
#
#   RUN_SQL='psql -U memory_admin -d derived_verify -v ON_ERROR_STOP=1 -qtA' ./derived-layer.test.sh
#   RUN_SQL='ssh db-host docker exec -i memory-db psql -U derived_admin -d derived_verify -v ON_ERROR_STOP=1 -qtA' ./derived-layer.test.sh
set -euo pipefail

# The fixture names the bootstrapped business; TAG keeps credentials, runtimes,
# refs and keys unique so the contract can run more than once on one database.
RUN_SQL="${RUN_SQL:-psql -U memory_admin -d portable_memory -v ON_ERROR_STOP=1 -qtA}"
TENANT_SLUG="${TENANT_SLUG:-acme-studio}"
OWNER="${OWNER:-alex}"
HOUSE_SLUG="${HOUSE_SLUG:-client-a}"
ENTITY="${ENTITY:-Northwind Labs}"
# Source kind for the seeded atoms; it must exist in the store under test.
MEETING_KIND="${MEETING_KIND:-meeting_transcript}"
TAG="${TAG:-}"
T="$TAG"
ENTITY_REF="$(echo "$ENTITY" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]\{1,\}/-/g; s/^-//; s/-$//')$T"
DREAM_CRED="dream-credential-0123456789abcdef$T"
REVIEW_CRED="review-credential-0123456789abcdef$T"
WRITER_CRED="writer-credential-0123456789abcdef$T"

sql() { $RUN_SQL -c "$1"; }
try() { $RUN_SQL -c "$1" 2>&1; }
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok   $*"; }

# --- fixtures ---------------------------------------------------------------
sql "
do \$\$
declare dream uuid; review uuid; writer uuid; tenant uuid; ent uuid; house uuid;
begin
  select tenant_id into tenant from memory.tenants where slug = '${TENANT_SLUG}';
  select house_id into house from memory.houses where tenant_id = tenant and slug = '${HOUSE_SLUG}';

  dream := memory.provision_binding('dream${T}', 'dream${T}', 'mcp.dream${T}',
    extensions.crypt('${DREAM_CRED}', extensions.gen_salt('bf')), 'dream-test');
  perform memory.grant_capability(dream, 'propose', '${OWNER}', null, null, null, null, 'internal', 'test');
  perform memory.grant_capability(dream, 'write',   '${OWNER}', null, null, null, null, 'internal', 'test');

  review := memory.provision_binding('review${T}', 'review${T}', 'mcp.review${T}',
    extensions.crypt('${REVIEW_CRED}', extensions.gen_salt('bf')), 'review-test');
  perform memory.grant_capability(review, 'admin', '${OWNER}', null, null, null, null, 'internal', 'test');

  writer := memory.provision_binding('writer${T}', 'writer${T}', 'mcp.writer${T}',
    extensions.crypt('${WRITER_CRED}', extensions.gen_salt('bf')), 'writer-test');
  perform memory.grant_capability(writer, 'write', '${OWNER}', null, null, null, null, 'internal', 'test');
  perform memory.grant_capability(writer, 'read',  '${OWNER}', null, null, null, null, 'internal', 'test');

  insert into memory.entities (tenant_id, canonical_name, entity_kind)
  values (tenant, '${ENTITY}', 'organization')
  on conflict do nothing;
  select entity_id into ent from memory.entities
   where tenant_id = tenant and canonical_name = '${ENTITY}' and entity_kind = 'organization';
  insert into memory.entity_house_assignments (tenant_id, entity_id, house_id, effective_from, recorded_by)
  values (tenant, ent, house, now() - interval '1 day', '${OWNER}')
  on conflict do nothing;
end \$\$;" >/dev/null
pass "fixtures: dream (propose+write), review (admin), writer (write) and one entity"

# --- 0004 still refuses derived types --------------------------------------
out=$(try "select * from memory.record_authenticated_memory(
  '${WRITER_CRED}','mcp.writer${T}','manual','refuse/1${T}',now(),
  extensions.digest('x','sha256'),'t','${HOUSE_SLUG}',null,null,
  'A dossier smuggled through the atom path.',current_date,now(),null,
  '${ENTITY}','organization',null,null,'client','active','dossier','state',
  'relationship','slow','internal',null,'refuse-key-1${T}','refuse-trace-1',null,null,null)" || true)
echo "$out" | grep -q "dedicated reviewed path" || fail "0004 accepted a dossier through the atom path"
pass "the atom write path still refuses fact_type dossier"

# --- atoms to derive from ---------------------------------------------------
atoms=$(sql "
select string_agg(assertion_id::text, ',')
from (
  select (memory.record_authenticated_memory(
    '${WRITER_CRED}','mcp.writer${T}','${MEETING_KIND:-meeting_transcript}','atom${T}/'||n,now(),
    extensions.digest('atom${T}'||n,'sha256'),'meeting','${HOUSE_SLUG}',null,null,
    '${ENTITY} atom number '||n||' recorded for the derived-layer test.',
    current_date,now(),null,'${ENTITY}','organization',null,null,'client','active',
    'assertion','state','delivery','slow','internal',null,'atom-key${T}-'||n,'atom-trace-'||n,
    null,null,null)).assertion_id as assertion_id
  from generate_series(1,3) n
) rows;")
[ -n "$atoms" ] || fail "could not seed atoms"
pass "three atoms seeded"

# --- run + dossier proposal -------------------------------------------------
run=$(sql "select memory.open_dream_run('${DREAM_CRED}','mcp.dream${T}','dossier/test/1',null,now(),extensions.digest('run1${T}','sha256'))")
[ -n "$run" ] || fail "open_dream_run returned nothing"
pass "dream run opened"

propose_dossier() {
  sql "select created from memory.record_dream_proposal(
    '${DREAM_CRED}','mcp.dream${T}','$run','dossier',
    array[$(echo "$atoms" | sed "s/[^,]*/'&'::uuid/g")],
    extensions.digest('$1${T}','sha256'),
    'Regenerated from 3 current atoms.',
    jsonb_build_object(
      'content', '$2',
      'canonical_ref','dossier/${ENTITY_REF}','event_date',current_date::text,
      'house_slug','${HOUSE_SLUG}','entity_name','${ENTITY}',
      'entity_kind','organization','relation','client','domain','relationship'))"
}
[ "$(propose_dossier inputs-v1 "${ENTITY}, revision one: three atoms on file.")" = "t" ] \
  || fail "first dossier proposal was not created"
pass "dossier proposed"

[ "$(propose_dossier inputs-v1 "${ENTITY}, revision one: three atoms on file.")" = "f" ] \
  || fail "identical inputs created a second proposal"
pass "identical inputs return the existing proposal instead of a duplicate"

p1=$(sql "select proposal_id from memory.list_dream_proposals('${DREAM_CRED}','mcp.dream${T}','open','dossier',10) limit 1")

# --- a proposing binding cannot review -------------------------------------
out=$(try "select memory.review_dream_proposal('${DREAM_CRED}','mcp.dream${T}','$p1','approved','${OWNER}',null)" || true)
echo "$out" | grep -q "admin capability" || fail "the proposing binding was allowed to review"
pass "a proposing binding cannot approve its own proposal"

# --- a dossier applies without review ---------------------------------------
a1=$(sql "select assertion_id from memory.apply_dream_proposal('${DREAM_CRED}','mcp.dream${T}','$p1')")
[ -n "$a1" ] || fail "dossier did not apply"
row=$(sql "select fact_type||'|'||derived||'|'||attestation||'|'||authority_rank||'|'||status
           from memory.assertions where assertion_id = '$a1'")
[ "$row" = "dossier|true|derived|1|active" ] || fail "dossier landed as: $row"
pass "a dossier applies without review, derived, authority_rank 1"

[ "$(sql "select assertion_id from memory.apply_dream_proposal('${DREAM_CRED}','mcp.dream${T}','$p1')")" = "$a1" ] \
  || fail "re-applying produced a different assertion"
[ "$(sql "select count(*) from memory.assertions where canonical_ref='dossier/${ENTITY_REF}'")" = "1" ] \
  || fail "re-applying wrote a second row"
pass "applying twice is idempotent"

# --- regeneration supersedes the previous revision --------------------------
run2=$(sql "select memory.open_dream_run('${DREAM_CRED}','mcp.dream${T}','dossier/test/1',null,now(),extensions.digest('run2${T}','sha256'))")
run=$run2
propose_dossier inputs-v2 "${ENTITY}, revision two: the picture moved." >/dev/null
p2=$(sql "select proposal_id from memory.list_dream_proposals('${DREAM_CRED}','mcp.dream${T}','open','dossier',10) limit 1")
[ "$p2" != "$p1" ] || fail "changed inputs reused the old proposal"
a2=$(sql "select assertion_id from memory.apply_dream_proposal('${DREAM_CRED}','mcp.dream${T}','$p2')")
[ "$(sql "select status from memory.assertions where assertion_id='$a1'")" = "superseded" ] \
  || fail "the previous dossier was left active"
[ "$(sql "select count(*) from memory.assertions where canonical_ref='dossier/${ENTITY_REF}' and status='active'")" = "1" ] \
  || fail "more than one live dossier for one entity"
[ "$(sql "select count(*) from memory.assertion_supersessions where successor_assertion_id='$a2'")" = "1" ] \
  || fail "no supersession row recorded"
pass "a regenerated dossier supersedes its previous revision, one live at a time"

# --- a pattern waits for a human -------------------------------------------
run3=$(sql "select memory.open_dream_run('${DREAM_CRED}','mcp.dream${T}','pattern/test/1',null,now(),extensions.digest('run3${T}','sha256'))")
sql "select created from memory.record_dream_proposal(
  '${DREAM_CRED}','mcp.dream${T}','$run3','pattern',
  array[$(echo "$atoms" | sed "s/[^,]*/'&'::uuid/g")],
  extensions.digest('pattern-v1${T}','sha256'),
  'Seen across two engagements.',
  jsonb_build_object('content','Scope grows after the first deliverable ships.',
    'canonical_ref','pattern/scope-growth${T}','event_date',current_date::text,
    'house_slug','${HOUSE_SLUG}','entity_name','${ENTITY}',
    'entity_kind','organization','relation','client','domain','positioning'))" >/dev/null
p3=$(sql "select proposal_id from memory.list_dream_proposals('${DREAM_CRED}','mcp.dream${T}','open','pattern',10) limit 1")
out=$(try "select * from memory.apply_dream_proposal('${DREAM_CRED}','mcp.dream${T}','$p3')" || true)
echo "$out" | grep -q "only after it is approved" || fail "an unapproved pattern was applied: $out"
pass "an unapproved pattern cannot be applied"

[ "$(sql "select memory.review_dream_proposal('${REVIEW_CRED}','mcp.review${T}','$p3','rejected','${OWNER}','not enough evidence')")" = "rejected" ] \
  || fail "reviewer could not reject"
out=$(try "select * from memory.apply_dream_proposal('${DREAM_CRED}','mcp.dream${T}','$p3')" || true)
echo "$out" | grep -q "only after it is approved" || fail "a rejected pattern was applied"
pass "a rejected pattern stays out of the store"

run4=$(sql "select memory.open_dream_run('${DREAM_CRED}','mcp.dream${T}','pattern/test/1',null,now(),extensions.digest('run4${T}','sha256'))")
sql "select created from memory.record_dream_proposal(
  '${DREAM_CRED}','mcp.dream${T}','$run4','pattern',
  array[$(echo "$atoms" | sed "s/[^,]*/'&'::uuid/g")],
  extensions.digest('pattern-v2${T}','sha256'),
  'Seen across three engagements now.',
  jsonb_build_object('content','Scope grows after the first deliverable ships, twice out of three.',
    'canonical_ref','pattern/scope-growth${T}','event_date',current_date::text,
    'house_slug','${HOUSE_SLUG}','entity_name','${ENTITY}',
    'entity_kind','organization','relation','client','domain','positioning'))" >/dev/null
p4=$(sql "select proposal_id from memory.list_dream_proposals('${DREAM_CRED}','mcp.dream${T}','open','pattern',10) limit 1")
sql "select memory.review_dream_proposal('${REVIEW_CRED}','mcp.review${T}','$p4','approved','${OWNER}','holds up')" >/dev/null
a4=$(sql "select assertion_id from memory.apply_dream_proposal('${DREAM_CRED}','mcp.dream${T}','$p4')")
[ "$(sql "select content from memory.assertions where assertion_id='$a4'")" \
  = "Scope grows after the first deliverable ships, twice out of three." ] \
  || fail "the applied content is not the reviewed content"
pass "an approved pattern applies, and what was reviewed is what was written"

# --- pricing outcome --------------------------------------------------------
first=$(echo "$atoms" | cut -d, -f1)
[ "$(sql "select memory.record_pricing_outcome('${WRITER_CRED}','mcp.writer${T}','$first','USD',4000,10000,'won','said yes on the call')")" = "t" ] \
  || fail "pricing outcome not recorded"
[ "$(sql "select first_to_final_ratio from memory.pricing_outcomes where assertion_id='$first'")" = "2.50000" ] \
  || fail "ratio not computed"
pass "a pricing outcome records and computes its first-to-final ratio"

echo
echo "all derived-layer checks passed"
