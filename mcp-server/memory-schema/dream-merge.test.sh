#!/usr/bin/env bash
# Contract test for 0007_dream_merge.sql: a duplicate proposal merges through
# memory.apply_dream_merge, only after review unless the instance allows
# unreviewed merges, never across a read boundary, and every merge can be
# undone with memory.revert_dream_merge.
#
# Runs against any bootstrapped database that has 0001-0011 applied, as the
# schema owner (RUN_SQL, as in derived-layer.test.sh). The fixture comes from
# TENANT_SLUG, OWNER, HOUSE_SLUG, OTHER_HOUSE_SLUG and TAG.
#
#   AUTO_MERGE=off     the instance default. Expects dream_auto_merge false;
#                      checks that an open proposal is refused, that an
#                      approved one merges, then turns the setting on, checks
#                      the unreviewed path, and turns it off again.
#   AUTO_MERGE=on      a store whose setting is already true (an upgraded
#                      store): an open proposal merges directly, an approved
#                      one too. The setting is left as it was.
#   AUTO_MERGE=legacy  a store from the earlier files carrying the earlier
#                      copy of the migration, with no instance settings at all:
#                      behaves as "on".
#
# KEEP_MERGE_FILE, when set, ends with one merge left applied and writes its
# proposal id there, so upgrade.test.sh can revert it after the upgrade.
set -euo pipefail

RUN_SQL="${RUN_SQL:-psql -U memory_admin -d portable_memory -v ON_ERROR_STOP=1 -qtA}"
OWNER="${OWNER:-alex}"
HOUSE_SLUG="${HOUSE_SLUG:-client-a}"
OTHER_HOUSE_SLUG="${OTHER_HOUSE_SLUG:-acme-studio}"
AUTO_MERGE="${AUTO_MERGE:-off}"
TAG="${TAG:-}"
T="$TAG"
DREAM="merge-dream-credential-0123456789abcdef$T"
REVIEW="merge-review-credential-0123456789abcdef$T"
WRITER="merge-writer-credential-0123456789abcdef$T"
D="'$DREAM','mcp.mdream$T'"
R="'$REVIEW','mcp.mreview$T'"
W="'$WRITER','mcp.mwriter$T'"

sql() { $RUN_SQL -c "$1"; }
try() { $RUN_SQL -c "$1" 2>&1; }
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok   $*"; }

case "$AUTO_MERGE" in off|on|legacy) ;; *) fail "AUTO_MERGE must be off, on or legacy" ;; esac
if [ "$AUTO_MERGE" != "legacy" ]; then
  [ "$(sql "select dream_auto_merge from memory.instance_settings")" = "$([ "$AUTO_MERGE" = on ] && echo t || echo f)" ] \
    || fail "dream_auto_merge is not $AUTO_MERGE"
  pass "dream_auto_merge is $AUTO_MERGE"
fi

# --- fixtures ---------------------------------------------------------------
sql "
do \$\$
declare dream uuid; review uuid; writer uuid;
begin
  dream := memory.provision_binding('merge-dream${T}', 'merge-dream${T}', 'mcp.mdream${T}',
    extensions.crypt('${DREAM}', extensions.gen_salt('bf')), 'merge-test');
  perform memory.grant_capability(dream, 'propose', '${OWNER}', null, null, null, null, 'internal', 'test');
  perform memory.grant_capability(dream, 'write',   '${OWNER}', null, null, null, null, 'internal', 'test');
  perform memory.grant_capability(dream, 'read',    '${OWNER}', null, null, null, null, 'internal', 'test');

  review := memory.provision_binding('merge-review${T}', 'merge-review${T}', 'mcp.mreview${T}',
    extensions.crypt('${REVIEW}', extensions.gen_salt('bf')), 'merge-test');
  perform memory.grant_capability(review, 'admin', '${OWNER}', null, null, null, null, 'internal', 'test');

  writer := memory.provision_binding('merge-writer${T}', 'merge-writer${T}', 'mcp.mwriter${T}',
    extensions.crypt('${WRITER}', extensions.gen_salt('bf')), 'merge-test');
  perform memory.grant_capability(writer, 'write', '${OWNER}', null, null, null, null, 'internal', 'test');
  perform memory.grant_capability(writer, 'read',  '${OWNER}', null, null, null, null, 'internal', 'test');
end \$\$;" >/dev/null

# Four copies of one fact. The survivor is the latest to take effect; the
# fourth sits in another house, so it is a different fact for a reader.
atom() {
  sql "select assertion_id from memory.record_authenticated_memory($W, 'manual', 'merge$T/$1', now(),
    extensions.digest('merge$T/$1','sha256'), null, '$2', null, null,
    'Site walks for the courtyard project happen on Tuesday mornings ($1$T).', '2026-09-01', '$3', null,
    null, null, null, null, 'internal', 'active', 'assertion', 'state', 'delivery', 'slow', 'internal',
    null, 'merge-key$T-$1', 'merge-trace', null, null, null)"
}
A=$(atom a "$HOUSE_SLUG" 2026-09-01T00:00:00Z)
B=$(atom b "$HOUSE_SLUG" 2026-09-02T00:00:00Z)
S=$(atom s "$HOUSE_SLUG" 2026-09-03T00:00:00Z)
X=$(atom x "$OTHER_HOUSE_SLUG" 2026-09-01T00:00:00Z)
[ -n "$A" ] && [ -n "$B" ] && [ -n "$S" ] && [ -n "$X" ] || fail "could not seed atoms"
pass "fixtures: dream (propose), review (admin), writer, and four copies of one fact"

RUN=$(sql "select memory.open_dream_run($D, 'merge/test/1', null, now(), extensions.digest('mrun$T','sha256'))")
propose() { # $1 input key, $2 redundant ids as a SQL list of uuids
  sql "select proposal_id from memory.record_dream_proposal($D, '$RUN', 'duplicate',
    array['$S'::uuid, $2], extensions.digest('$1$T','sha256'), 'Same words, same scope.',
    jsonb_build_object('survivor', '$S', 'redundant', jsonb_build_array($(echo "$2" | sed "s/::uuid//g")),
                       'reason', 'identical text in one scope'))"
}
merge() { sql "select merged::text || ':' || coalesce(skipped_reason, '') from memory.apply_dream_merge($1, '$2', 'merged by the contract test')"; }
status_of() { sql "select status from memory.assertions where assertion_id = '$1'"; }
confirmations() { sql "select confirmations from memory.assertions where assertion_id = '$S'"; }

# --- payloads ---------------------------------------------------------------
out=$(try "select * from memory.record_dream_proposal($D, '$RUN', 'duplicate', array['$S'::uuid], extensions.digest('bad1$T','sha256'), 'r', jsonb_build_object('survivor','$S','redundant',jsonb_build_array('$A')))" || true)
echo "$out" | grep -q "states why" || fail "a duplicate without a reason was accepted: $out"
out=$(try "select * from memory.record_dream_proposal($D, '$RUN', 'duplicate', array['$S'::uuid], extensions.digest('bad2$T','sha256'), 'r', jsonb_build_object('survivor','$S','redundant',jsonb_build_array('$S'),'reason','x'))" || true)
echo "$out" | grep -q "both the survivor and redundant" || fail "a survivor listed as redundant was accepted: $out"
out=$(try "select * from memory.record_dream_proposal($D, '$RUN', 'conflict', array['$S'::uuid], extensions.digest('bad3$T','sha256'), 'r', '{}'::jsonb)" || true)
echo "$out" | grep -q "summary" || fail "a conflict without a summary was accepted: $out"
pass "advisory payloads are validated when proposed"

# --- the first merge: by review, or directly where merges are autonomous -----
P1=$(propose p1 "'$A'::uuid")
out=$(try "select * from memory.apply_dream_merge($W, '$P1', null)" || true)
echo "$out" | grep -qE "has not been reviewed|propose capability" || fail "a binding without propose merged an open proposal: $out"
if [ "$AUTO_MERGE" = "off" ]; then
  out=$(try "select * from memory.apply_dream_merge($D, '$P1', null)" || true)
  echo "$out" | grep -q "has not been reviewed" || fail "an unreviewed merge was applied with dream_auto_merge off: $out"
  [ "$(status_of "$A")" = "active" ] || fail "a refused merge changed the store"
  pass "with dream_auto_merge off, an open duplicate proposal is refused"
  [ "$(sql "select memory.review_dream_proposal($R, '$P1', 'approved', '$OWNER', 'same fact')")" = "approved" ] \
    || fail "reviewer could not approve"
fi
[ "$(merge "$D" "$P1")" = "true:" ] || fail "the first merge did not apply"
[ "$(status_of "$A")" = "superseded" ] || fail "the redundant copy is still active"
[ "$(confirmations)" = "2" ] || fail "the survivor did not absorb the copy's confirmation"
[ "$(sql "select status from memory.dream_proposals where proposal_id = '$P1'")" = "applied" ] || fail "proposal not marked applied"
[ "$(sql "select count(*) from memory.assertion_supersessions where superseded_assertion_id = '$A' and successor_assertion_id = '$S'")" = "1" ] \
  || fail "no supersession recorded for the merge"
if [ "$AUTO_MERGE" = "off" ]; then
  pass "an approved duplicate proposal merges: copy superseded, survivor confirmed, proposal applied"
else
  [ "$(sql "select reviewed_by from memory.dream_proposals where proposal_id = '$P1'")" = "merge-dream$T" ] \
    || fail "an unreviewed merge was not recorded as reviewed by the merging binding"
  pass "unreviewed merges are allowed here: an open proposal merges and is recorded against the dream binding"
fi
[ "$(merge "$D" "$P1" 2>&1 || true)" != "true:" ] || fail "an applied proposal merged twice"

# --- a merge never crosses a read boundary ------------------------------------
P2=$(propose p2 "'$X'::uuid")
if [ "$AUTO_MERGE" = "off" ]; then sql "select memory.review_dream_proposal($R, '$P2', 'approved', '$OWNER', null)" >/dev/null; fi
[ "$(merge "$D" "$P2")" = "false:scope or classification differs from the survivor" ] || fail "a copy in another house was merged"
[ "$(status_of "$X")" = "active" ] || fail "the copy in another house was retired"
[ "$(sql "select status from memory.dream_proposals where proposal_id = '$P2'")" = "rejected" ] || fail "a proposal with nothing to merge was left open"
pass "a copy filed in another house is never merged; the proposal closes as rejected"

# --- the second merge: the other route ------------------------------------------
if [ "$AUTO_MERGE" = "off" ]; then
  sql "update memory.instance_settings set dream_auto_merge = true" >/dev/null
fi
P3=$(propose p3 "'$B'::uuid")
if [ "$AUTO_MERGE" != "off" ]; then
  [ "$(sql "select memory.review_dream_proposal($R, '$P3', 'approved', '$OWNER', 'reviewed anyway')")" = "approved" ] || fail "reviewer could not approve"
fi
[ "$(merge "$D" "$P3")" = "true:" ] || fail "the second merge did not apply"
[ "$(confirmations)" = "3" ] || fail "the survivor did not absorb the second copy"
if [ "$AUTO_MERGE" = "off" ]; then
  pass "with dream_auto_merge on, a propose binding merges an open proposal directly"
else
  pass "an approved proposal merges too"
fi

# --- the whole-store walk -----------------------------------------------------
LISTED=$(sql "select assertion_id from memory.list_current_assertions($D, null, 1000)")
echo "$LISTED" | grep -q "$S" || fail "list_current_assertions misses the survivor"
if echo "$LISTED" | grep -qE "$A|$B"; then fail "list_current_assertions returns retired copies"; fi
out=$(try "select count(*) from memory.list_current_assertions($W, null, 10)" || true)
echo "$out" | grep -q "propose capability" || fail "a binding without propose walked the whole store: $out"
pass "list_current_assertions walks current facts, for propose bindings only"

# --- undo -----------------------------------------------------------------------
out=$(try "select * from memory.revert_dream_merge($D, '$P3', 'wrong')" || true)
echo "$out" | grep -q "admin capability" || fail "a non-admin binding reverted a merge: $out"
out=$(try "select * from memory.revert_dream_merge($R, '$P1', 'wrong')" || true)
echo "$out" | grep -q "later merge" || fail "an older merge was reverted while a newer one stood: $out"
[ "$(sql "select restored from memory.revert_dream_merge($R, '$P3', 'test undo')")" = "t" ] || fail "revert of the newer merge failed"
[ "$(sql "select restored from memory.revert_dream_merge($R, '$P1', 'test undo')")" = "t" ] || fail "revert of the older merge failed"
[ "$(status_of "$A")/$(status_of "$B")" = "active/active" ] || fail "reverted copies are not active again"
[ "$(confirmations)" = "1" ] || fail "the survivor kept confirmations it absorbed"
[ "$(sql "select count(*) from memory.assertion_events where event_kind = 'restored' and assertion_id in ('$A', '$B')")" = "2" ] \
  || fail "no restored events recorded"
[ "$(sql "select status from memory.dream_proposals where proposal_id = '$P1'")" = "rejected" ] || fail "a reverted proposal is not closed"
pass "merges are undone newest first by an admin binding; copies come back exactly"

if [ "$AUTO_MERGE" = "off" ]; then
  sql "update memory.instance_settings set dream_auto_merge = false" >/dev/null
fi

if [ -n "${KEEP_MERGE_FILE:-}" ]; then
  P4=$(propose p4 "'$A'::uuid, '$B'::uuid")
  if [ "$AUTO_MERGE" = "off" ]; then sql "select memory.review_dream_proposal($R, '$P4', 'approved', '$OWNER', null)" >/dev/null; fi
  [ "$(merge "$D" "$P4" | sort -u)" = "true:" ] || fail "the kept merge did not apply"
  echo "$P4" > "$KEEP_MERGE_FILE"
  pass "one merge left applied for a later revert"
fi

echo
echo "all dream-merge checks passed"
