#!/usr/bin/env bash
# The old-binary gate (plan #215 §5, plan #198 Part 1 §3.4, T05 §7.1): builds the previous release
# (the merge-base of HEAD with OLD_BINARY_REF, default origin/main) in a git worktree under
# build/old-binary/, removed on every exit, and runs every Test*OldBinary test with DASH_OLD_BINARY
# set to it, DASH_OLD_SPEC_VERSION to its board spec version, DASH_OLD_FIXTURE to its own fixture
# of that version (the first, by name, of api/fixtures/board-spec/v<P>-*.json in its tree) and
# DASH_OLD_SCHEMA to its highest migration number (plan #222), and DASH_OLD_RULE_SPEC_VERSION to its
# alert rule spec version (#888). The
# tests never skip for a missing binary here: a missing or failing binary fails them. A test may
# skip when the previous release does not apply to it (itest:board-tags-old-binary needs one before
# board spec 4). This script passes only when the run exits 0, no test fails, at least one test
# passes, TestBoardSpecOldBinary passes whenever the previous release's spec version is older
# than this one's, TestAnnotationsOldBinary passes whenever the previous release predates
# migration 5 and this one has it, TestRuleSpecOldBinary passes whenever its rule spec version is 1 and
# this one's is not (the data interval, #888), and TestTemplatesOldBinary passes whenever the previous release
# predates migration 15 (notification templates, #573) and this one has it, and TestNotifyKindsOldBinary
# whenever it predates migration 16 (the jobs' integration kind, #574) and this one has it, and
# TestDispatchGuardOldLeaderOldBinary, TestOldReleaseDeleteInUseOldBinary, TestRetentionGuardOldBinary, TestHeldPayloadOldBinary pass whenever it predates migration 17 (notification policies, #575) and this one has it, and
# TestHistoryOldBinary whenever it predates migration 18 (the alert history tables, #576) and this one has it, and
# TestPipelineOldBinary and TestPipelineMaxAlertsOldBinary whenever it predates migration 19 (the pipeline watchdog, #577) and this one has it, and
# TestHeartbeatOldBinaryRoll, TestHeartbeatOldWorker and TestContactOldBinaryPut whenever it predates migration 21 (the heartbeat, #645) and this one has it, and
# TestFeedOldBinary whenever it predates migration 23 (the alert feed, #640) and this one has it, and
# TestRetentionOldBinary whenever it predates migration 25 (the retention classes, #641) and this one has it, and
# TestRuleLinksOldBinary whenever it predates migration 27 (the link rows' checked head, #579) and this one has it, and
# TestRuleEpochOldBinary whenever it predates migration 28 (the rule evaluation epoch, #682) and this one has it, and
# TestStateAtOldBinary whenever it predates migration 30 (the state-at history, #666) and this one has it, and
# TestEvalHealth90OldBinary whenever both have migration 25 (eval_health 90 days offered, #667: the
# previous release's status query must count every class), and
# TestIncidentsOldBinary whenever it predates migration 29 (the incident tables, #678) and this one has it, and
# TestIncidentRoutingOldBinary and TestIncidentRoutingUpgradeOldBinary whenever it predates migration 33 (incident routing, #694) and this one has it, and
# TestIncidentAPIOldBinary and TestKeepsHumanResolveOldBinary whenever it predates migration 34 (the incident API and its resolve guard, #695) and this one has it, and
# TestIncidentOriginsOldBinary whenever it predates migration 35 (incident origins and merges, #693) and this one has it, and
# TestStage1ClearOldBinary whenever it predates migration 36 (stage-1 run records and the clear, #706) and this one has it, and
# TestOwnerMixedVersion and TestGateHeldDigestOldResume whenever it predates migration 37 (owner-of-origin routing's gated rows, #703)
# and this one has it, and
# TestInhibitSourcesUpgradeOldBinary, TestChunkedSwitchOldLeaderOldBinary and TestSourcesGuardOldLeaderOldBinary whenever it predates migration 39 (routing part B:
# inhibition sources and the chunked cut, #635) and this one has it, and
# TestOldVersionsOldBinary whenever it predates migration 44 (the delete that looks only at policy versions that can still send, #771) and this one has it, and
# TestFoldersOldBinary whenever it predates migration 46 (board folders, #877) and this one has it, and
# TestPersonalOldBinary whenever its schema is 46 and this one has migration 47 (the areas of the boards, #879), and
# TestUsersOldBinary and TestSignInSwitchOldBinary whenever its schema is 47 and this one has migration 48 (users and sessions, #60), and
# TestImportsOldBinary whenever its schema is 48 and this one has migration 49 (the import records, #888), and
# TestSignInOldBinary whenever its schema is 49 and this one has migration 50 (sign-in turned on, #60), and
# TestTokensOldBinary whenever its schema is 50 and this one has migration 51 (access tokens, #60), and
# TestAuditCopyOldBinary and TestAuditCopyBehindOldBinary whenever its schema is 59 and this one has migration 60 (the copy of the audit log, ENT-019). A required local gate for every change to the board schema or spec (hosted CI is
# not a gate).
#
# Usage: server/scripts/itest-old-binary.sh   (make itest-old-binary; needs DASH_ITEST_PG_URLS)
#        server/scripts/itest-old-binary.sh --self-test   (the selector and pass patterns only)
# Exit: 0 the gate passed, 1 otherwise.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)

# RUN_PATTERN selects every Test*OldBinary test (any valid Go identifier between Test and
# OldBinary, digits and _ included), the heartbeat's three named ones (#645) and owner routing's two
# (#703); PASS_PATTERN is a top-level PASS line of one of them.
# The selector assumes ASCII Test*OldBinary names (the repository's test names are ASCII).
RUN_PATTERN='^(Test[A-Za-z0-9_]*OldBinary|TestHeartbeatOldBinaryRoll|TestHeartbeatOldWorker|TestContactOldBinaryPut|TestOwnerMixedVersion|TestGateHeldDigestOldResume)$'
PASS_PATTERN='^--- PASS: (Test[A-Za-z0-9_]*OldBinary|TestHeartbeatOldBinaryRoll|TestHeartbeatOldWorker|TestContactOldBinaryPut|TestOwnerMixedVersion|TestGateHeldDigestOldResume) \('

# self_test checks both patterns: Go's -run selection over a fixture package of test names (in
# build/, removed on exit), and the PASS lines over sample go test output.
self_test() {
  SELFTEST_DIR="$ROOT/build/old-binary-selftest"
  local dir="$SELFTEST_DIR"
  rm -rf "$dir"
  mkdir -p "$dir"
  trap 'rm -rf "$SELFTEST_DIR"' EXIT
  printf 'module selftest\n\ngo 1.21\n' >"$dir/go.mod"
  {
    echo 'package selftest'
    echo 'import "testing"'
    for n in TestBoardSpecOldBinary TestBoardV5OldBinary Test_tags2OldBinary TestOldBinary \
      TestOldBinaryX TestBoardOldBinaryLater TestOther; do
      echo "func $n(t *testing.T) {}"
    done
  } >"$dir/x_test.go"
  local got want
  got=$(go -C "$dir" test -list "$RUN_PATTERN" . | grep '^Test' | LC_ALL=C sort | tr '\n' ' ')
  want='TestBoardSpecOldBinary TestBoardV5OldBinary TestOldBinary Test_tags2OldBinary '
  if [ "$got" != "$want" ]; then
    echo "itest-old-binary self-test: FAIL (-run selects '$got', want '$want')"
    exit 1
  fi
  local line
  for line in '--- PASS: TestBoardV5OldBinary (0.10s)' '--- PASS: Test_tags2OldBinary (1.00s)'; do
    grep -qE -- "$PASS_PATTERN" <<<"$line" || { echo "itest-old-binary self-test: FAIL (no PASS match: $line)"; exit 1; }
  done
  for line in '--- PASS: TestBoardOldBinaryLater (0.10s)' '    --- PASS: TestBoardV5OldBinary/pg16 (0.10s)' \
    '--- SKIP: TestBoardV5OldBinary (0.00s)'; do
    if grep -qE -- "$PASS_PATTERN" <<<"$line"; then echo "itest-old-binary self-test: FAIL (PASS match: $line)"; exit 1; fi
  done
  echo "itest-old-binary self-test: PASS"
}
if [ "${1:-}" = "--self-test" ]; then
  self_test
  exit 0
fi
: "${DASH_ITEST_PG_URLS:?DASH_ITEST_PG_URLS is not set}"
BASE_REF=${OLD_BINARY_REF:-origin/main}
REF=$(git -C "$ROOT" merge-base HEAD "$BASE_REF")
DIR="$ROOT/build/old-binary"
SRC="$DIR/src-$$"
cleanup() {
  git -C "$ROOT" worktree remove --force "$SRC" >/dev/null 2>&1 || true
  git -C "$ROOT" worktree prune
}
trap cleanup EXIT
mkdir -p "$DIR"
git -C "$ROOT" worktree add --quiet --detach "$SRC" "$REF"
echo "itest-old-binary: building the previous release at $(git -C "$ROOT" rev-parse --short "$REF")"
CGO_ENABLED=0 go -C "$SRC/server" build -trimpath -o "$DIR/pulsus-dash" ./cmd/pulsus-dash

# spec_of prints the board spec version of a source tree (spec.BoardSchemaVersion).
spec_of() {
  grep -oE 'BoardSchemaVersion int64 = [0-9]+' "$1/server/internal/spec/board.go" | grep -oE '[0-9]+$' || true
}
OLD_SPEC=$(spec_of "$SRC")
CUR_SPEC=$(spec_of "$ROOT")
if [ -z "$OLD_SPEC" ] || [ -z "$CUR_SPEC" ]; then
  echo "itest-old-binary: FAIL (no BoardSchemaVersion: previous '$OLD_SPEC', current '$CUR_SPEC')"
  exit 1
fi
# rule_spec_of prints the alert rule spec version of a source tree (rulespec.SchemaVersion).
rule_spec_of() {
  grep -oE 'const SchemaVersion int64 = [0-9]+' "$1/server/internal/alerting/spec/types.go" | grep -oE '[0-9]+$' || true
}
OLD_RULE_SPEC=$(rule_spec_of "$SRC")
CUR_RULE_SPEC=$(rule_spec_of "$ROOT")
if [ -z "$OLD_RULE_SPEC" ] || [ -z "$CUR_RULE_SPEC" ]; then
  echo "itest-old-binary: FAIL (no rule SchemaVersion: previous '$OLD_RULE_SPEC', current '$CUR_RULE_SPEC')"
  exit 1
fi
# schema_of prints the highest migration number of a source tree (server/migrations/NNNNN_*.sql).
schema_of() {
  find "$1/server/migrations" -maxdepth 1 -name '[0-9]*_*.sql' -printf '%f\n' | sed -E 's/^0*([0-9]+)_.*/\1/' | LC_ALL=C sort -n | tail -n 1
}
OLD_SCHEMA=$(schema_of "$SRC")
CUR_SCHEMA=$(schema_of "$ROOT")
if [ -z "$OLD_SCHEMA" ] || [ -z "$CUR_SCHEMA" ]; then
  echo "itest-old-binary: FAIL (no migrations: previous '$OLD_SCHEMA', current '$CUR_SCHEMA')"
  exit 1
fi
OLD_FIXTURE=$(find "$SRC/api/fixtures/board-spec" -maxdepth 1 -name "v${OLD_SPEC}-*.json" | LC_ALL=C sort | head -n 1)
echo "itest-old-binary: previous board spec $OLD_SPEC (fixture ${OLD_FIXTURE#"$SRC"/}), current $CUR_SPEC"
echo "itest-old-binary: previous rule spec $OLD_RULE_SPEC, current $CUR_RULE_SPEC"
echo "itest-old-binary: previous schema $OLD_SCHEMA, current $CUR_SCHEMA"

LOG="$DIR/test.log"
rc=0
DASH_OLD_BINARY="$DIR/pulsus-dash" DASH_OLD_SPEC_VERSION="$OLD_SPEC" DASH_OLD_FIXTURE="$OLD_FIXTURE" DASH_OLD_SCHEMA="$OLD_SCHEMA" \
  DASH_OLD_RULE_SPEC_VERSION="$OLD_RULE_SPEC" \
  CGO_ENABLED=1 go -C "$ROOT/server" test -race -tags itest -count=1 -v -timeout 60m \
  -run "$RUN_PATTERN" ./cmd/pulsus-dash >"$LOG" 2>&1 || rc=$?
cat "$LOG"
fail() {
  echo "itest-old-binary: FAIL ($1)"
  exit 1
}
[ "$rc" -eq 0 ] || fail "exit $rc"
! grep -q -- '^--- FAIL' "$LOG" || fail "a test failed"
grep -qE -- "$PASS_PATTERN" "$LOG" || fail "no old-binary test passed"
if [ "$OLD_SPEC" -lt "$CUR_SPEC" ] && ! grep -qE -- '^--- PASS: TestBoardSpecOldBinary \(' "$LOG"; then
  fail "TestBoardSpecOldBinary did not pass for board spec $OLD_SPEC < $CUR_SPEC"
fi
if [ "$OLD_RULE_SPEC" -eq 1 ] && [ "$CUR_RULE_SPEC" -gt 1 ] && ! grep -qE -- '^--- PASS: TestRuleSpecOldBinary \(' "$LOG"; then
  fail "TestRuleSpecOldBinary did not pass for rule spec $OLD_RULE_SPEC < $CUR_RULE_SPEC"
fi
if [ "$OLD_SCHEMA" -lt 5 ] && [ "$CUR_SCHEMA" -ge 5 ] && ! grep -qE -- '^--- PASS: TestAnnotationsOldBinary \(' "$LOG"; then
  fail "TestAnnotationsOldBinary did not pass for schema $OLD_SCHEMA < 5 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 15 ] && [ "$CUR_SCHEMA" -ge 15 ] && ! grep -qE -- '^--- PASS: TestTemplatesOldBinary \(' "$LOG"; then
  fail "TestTemplatesOldBinary did not pass for schema $OLD_SCHEMA < 15 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 16 ] && [ "$CUR_SCHEMA" -ge 16 ] && ! grep -qE -- '^--- PASS: TestNotifyKindsOldBinary \(' "$LOG"; then
  fail "TestNotifyKindsOldBinary did not pass for schema $OLD_SCHEMA < 16 <= $CUR_SCHEMA"
fi
for t in TestDispatchGuardOldLeaderOldBinary TestOldReleaseDeleteInUseOldBinary TestRetentionGuardOldBinary TestHeldPayloadOldBinary; do
  if [ "$OLD_SCHEMA" -lt 17 ] && [ "$CUR_SCHEMA" -ge 17 ] && ! grep -qE -- "^--- PASS: $t \\(" "$LOG"; then
    fail "$t did not pass for schema $OLD_SCHEMA < 17 <= $CUR_SCHEMA"
  fi
done
if [ "$OLD_SCHEMA" -lt 18 ] && [ "$CUR_SCHEMA" -ge 18 ] && ! grep -qE -- '^--- PASS: TestHistoryOldBinary \(' "$LOG"; then
  fail "TestHistoryOldBinary did not pass for schema $OLD_SCHEMA < 18 <= $CUR_SCHEMA"
fi
for t in TestPipelineOldBinary TestPipelineMaxAlertsOldBinary; do
  if [ "$OLD_SCHEMA" -lt 19 ] && [ "$CUR_SCHEMA" -ge 19 ] && ! grep -qE -- "^--- PASS: $t \\(" "$LOG"; then
    fail "$t did not pass for schema $OLD_SCHEMA < 19 <= $CUR_SCHEMA"
  fi
done
for t in TestHeartbeatOldBinaryRoll TestHeartbeatOldWorker TestContactOldBinaryPut; do
  if [ "$OLD_SCHEMA" -lt 21 ] && [ "$CUR_SCHEMA" -ge 21 ] && ! grep -qE -- "^--- PASS: $t \\(" "$LOG"; then
    fail "$t did not pass for schema $OLD_SCHEMA < 21 <= $CUR_SCHEMA"
  fi
done
if [ "$OLD_SCHEMA" -lt 23 ] && [ "$CUR_SCHEMA" -ge 23 ] && ! grep -qE -- '^--- PASS: TestFeedOldBinary \(' "$LOG"; then
  fail "TestFeedOldBinary did not pass for schema $OLD_SCHEMA < 23 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 25 ] && [ "$CUR_SCHEMA" -ge 25 ] && ! grep -qE -- '^--- PASS: TestRetentionOldBinary \(' "$LOG"; then
  fail "TestRetentionOldBinary did not pass for schema $OLD_SCHEMA < 25 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 27 ] && [ "$CUR_SCHEMA" -ge 27 ] && ! grep -qE -- '^--- PASS: TestRuleLinksOldBinary \(' "$LOG"; then
  fail "TestRuleLinksOldBinary did not pass for schema $OLD_SCHEMA < 27 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 28 ] && [ "$CUR_SCHEMA" -ge 28 ] && ! grep -qE -- '^--- PASS: TestRuleEpochOldBinary \(' "$LOG"; then
  fail "TestRuleEpochOldBinary did not pass for schema $OLD_SCHEMA < 28 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 30 ] && [ "$CUR_SCHEMA" -ge 30 ] && ! grep -qE -- '^--- PASS: TestStateAtOldBinary \(' "$LOG"; then
  fail "TestStateAtOldBinary did not pass for schema $OLD_SCHEMA < 30 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -ge 25 ] && [ "$CUR_SCHEMA" -ge 25 ] && ! grep -qE -- '^--- PASS: TestEvalHealth90OldBinary \(' "$LOG"; then
  fail "TestEvalHealth90OldBinary did not pass for schemas $OLD_SCHEMA and $CUR_SCHEMA >= 25"
fi
if [ "$OLD_SCHEMA" -lt 29 ] && [ "$CUR_SCHEMA" -ge 29 ] && ! grep -qE -- '^--- PASS: TestIncidentsOldBinary \(' "$LOG"; then
  fail "TestIncidentsOldBinary did not pass for schema $OLD_SCHEMA < 29 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 33 ] && [ "$CUR_SCHEMA" -ge 33 ] && ! grep -qE -- '^--- PASS: TestIncidentRoutingOldBinary \(' "$LOG"; then
  fail "TestIncidentRoutingOldBinary did not pass for schema $OLD_SCHEMA < 33 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 33 ] && [ "$CUR_SCHEMA" -ge 33 ] && ! grep -qE -- '^--- PASS: TestIncidentRoutingUpgradeOldBinary \(' "$LOG"; then
  fail "TestIncidentRoutingUpgradeOldBinary did not pass for schema $OLD_SCHEMA < 33 <= $CUR_SCHEMA"
fi
for t in TestIncidentAPIOldBinary TestKeepsHumanResolveOldBinary; do
  if [ "$OLD_SCHEMA" -lt 34 ] && [ "$CUR_SCHEMA" -ge 34 ] && ! grep -qE -- "^--- PASS: $t \\(" "$LOG"; then
    fail "$t did not pass for schema $OLD_SCHEMA < 34 <= $CUR_SCHEMA"
  fi
done
if [ "$OLD_SCHEMA" -lt 35 ] && [ "$CUR_SCHEMA" -ge 35 ] && ! grep -qE -- '^--- PASS: TestIncidentOriginsOldBinary \(' "$LOG"; then
  fail "TestIncidentOriginsOldBinary did not pass for schema $OLD_SCHEMA < 35 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 36 ] && [ "$CUR_SCHEMA" -ge 36 ] && ! grep -qE -- '^--- PASS: TestStage1ClearOldBinary \(' "$LOG"; then
  fail "TestStage1ClearOldBinary did not pass for schema $OLD_SCHEMA < 36 <= $CUR_SCHEMA"
fi
for t in TestOwnerMixedVersion TestGateHeldDigestOldResume; do
  if [ "$OLD_SCHEMA" -lt 37 ] && [ "$CUR_SCHEMA" -ge 37 ] && ! grep -qE -- "^--- PASS: $t \\(" "$LOG"; then
    fail "$t did not pass for schema $OLD_SCHEMA < 37 <= $CUR_SCHEMA"
  fi
done
for t in TestInhibitSourcesUpgradeOldBinary TestChunkedSwitchOldLeaderOldBinary TestSourcesGuardOldLeaderOldBinary; do
  if [ "$OLD_SCHEMA" -lt 39 ] && [ "$CUR_SCHEMA" -ge 39 ] && ! grep -qE -- "^--- PASS: $t \\(" "$LOG"; then
    fail "$t did not pass for schema $OLD_SCHEMA < 39 <= $CUR_SCHEMA"
  fi
done
if [ "$OLD_SCHEMA" -lt 44 ] && [ "$CUR_SCHEMA" -ge 44 ] && ! grep -qE -- '^--- PASS: TestOldVersionsOldBinary \(' "$LOG"; then
  fail "TestOldVersionsOldBinary did not pass for schema $OLD_SCHEMA < 44 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -lt 46 ] && [ "$CUR_SCHEMA" -ge 46 ] && ! grep -qE -- '^--- PASS: TestFoldersOldBinary \(' "$LOG"; then
  fail "TestFoldersOldBinary did not pass for schema $OLD_SCHEMA < 46 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -eq 46 ] && [ "$CUR_SCHEMA" -ge 47 ] && ! grep -qE -- '^--- PASS: TestPersonalOldBinary \(' "$LOG"; then
  fail "TestPersonalOldBinary did not pass for schema $OLD_SCHEMA < 47 <= $CUR_SCHEMA"
fi
for t in TestUsersOldBinary TestSignInSwitchOldBinary; do
  if [ "$OLD_SCHEMA" -eq 47 ] && [ "$CUR_SCHEMA" -ge 48 ] && ! grep -qE -- "^--- PASS: $t \\(" "$LOG"; then
    fail "$t did not pass for schema $OLD_SCHEMA < 48 <= $CUR_SCHEMA"
  fi
done
if [ "$OLD_SCHEMA" -eq 48 ] && [ "$CUR_SCHEMA" -ge 49 ] && ! grep -qE -- '^--- PASS: TestImportsOldBinary \(' "$LOG"; then
  fail "TestImportsOldBinary did not pass for schema $OLD_SCHEMA < 49 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -eq 49 ] && [ "$CUR_SCHEMA" -ge 50 ] && ! grep -qE -- '^--- PASS: TestSignInOldBinary \(' "$LOG"; then
  fail "TestSignInOldBinary did not pass for schema $OLD_SCHEMA < 50 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -eq 50 ] && [ "$CUR_SCHEMA" -ge 51 ] && ! grep -qE -- '^--- PASS: TestTokensOldBinary \(' "$LOG"; then
  fail "TestTokensOldBinary did not pass for schema $OLD_SCHEMA < 51 <= $CUR_SCHEMA"
fi
if [ "$OLD_SCHEMA" -eq 59 ] && [ "$CUR_SCHEMA" -ge 60 ]; then
  for t in TestAuditCopyOldBinary TestAuditCopyBehindOldBinary; do
    grep -qE -- "^--- PASS: $t \(" "$LOG" || fail "$t did not pass for schema $OLD_SCHEMA < 60 <= $CUR_SCHEMA"
  done
fi
echo "itest-old-binary: PASS"
