#!/usr/bin/env bash
# ci:go-lint depguard self-test (T05-002): each fixture uses a package outside the directory its
# depguard or forbidigo rule allows, so the lint must fail with that rule's message (T11-023,
# T06-001, T06-005, plan #62 §4.9; the language-module isolation of T06-028, plan #116 §3.6; arrow-go only in internal/arrowwire, plan #68 B1; no goroutine dumps in internal/secrets and internal/notify, plans #571 §4.7 and #572 §3.3; the template sandbox, #573 §3.1; the push link codec a leaf, #630; the Web Push crypto a leaf, #662). The lint runs on a copy of server/ in a temporary directory;
# the checkout is never written.
#
# Usage: check-depguard-fixture.sh   (from any directory inside the repository)
# Exit: 0 every fixture fails as expected, 1 otherwise.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
before=$(git -C "$ROOT" status --porcelain)

# check NAME FIXTURE RULE DESC [PACKAGE]: the fixture is copied into internal/PACKAGE (default core).
check() {
  local name=$1 fixture=$2 rule=$3 desc=$4 pkg=${5:-core} out
  T=$(mktemp -d)
  trap 'rm -rf "$T"' EXIT
  cp -a "$ROOT/server" "$T/server"
  cp "$ROOT/server/testdata/depguard/$fixture" "$T/server/internal/$pkg/zz_fixture.go"
  if out=$(cd "$T/server" && golangci-lint run "./internal/$pkg/..." 2>&1); then
    echo "depguard fixture $name passed; rule $rule is not enforced"
    exit 1
  fi
  if ! grep -qF -- "$desc" <<<"$out"; then
    echo "$out"
    echo "depguard fixture $name failed without \"$desc\""
    exit 1
  fi
  echo "depguard fixture $name fails as expected"
  rm -rf "$T"
  trap - EXIT
}

check pgx pgx_outside_store.go.txt store-only "pgx is used only in internal/store (T11-023, ADR-0015)"
check chi chi_outside_gateway.go.txt gateway-only "the router is used only in internal/gateway (T06-001)"
check httpclient http_client_outside_pulsusdb.go.txt pulsusdb-only "pulsusdb-only: outbound HTTP is made only in internal/pulsusdb and the allowed packages (T06-005)"
check promparser promql_parser_outside_prom.go.txt promql-parser "the upstream PromQL parser is used only in internal/pulsusdb/prom (ADR-0021)"
check jsondecoder json_outside_updec.go.txt pulsusdb-decoder "pulsusdb-decoder: every upstream body decoder yields strings only through redact; encoding/json does not (§4.9)" pulsusdb
check promInLogs prom_in_logs.go.txt logs-isolation "a language module imports no other language module (T06-028, ADR-0018 §3)" pulsusdb/logs
check logsInProm logs_in_prom.go.txt prom-isolation "a language module imports no other language module (T06-028, ADR-0018 §3)" pulsusdb/prom
check logsInCore logs_in_core.go.txt modules-from-callers "only the language modules' callers import a language module: internal/gateway, the alert query source and the rule spec today (T06-028, ADR-0018 §3, §4)" pulsusdb
check arrow arrow_outside_arrowwire.go.txt arrow-only "arrow-go is used only in internal/arrowwire (ADR-0015, plan #68 B1)"
check promInStore prom_in_store.go.txt modules-from-callers "only the language modules' callers import a language module: internal/gateway, the alert query source and the rule spec today (T06-028, ADR-0018 §3, §4)" store
check stackInSecrets stack_in_secrets.go.txt secrets-stack "secrets-stack: no debug.Stack in a secret-using path; use secrets.Frames() (T18-030)" secrets
check stackInNotify stack_in_notify.go.txt secrets-stack "secrets-stack: no debug.Stack in a secret-using path; use secrets.Frames() (T18-030)" notify
check osInGotmpl os_in_gotmpl.go.txt gotmpl-sandbox "gotmpl-sandbox: the template executor reads no file, process or environment (#573, T16-019)" gotmpl
check coreInPushlink core_in_pushlink.go.txt pushlink-leaf "pushlink-leaf: the push link codec imports only the standard library (#630)" notify/pushlink
check coreInWebpush core_in_webpush.go.txt webpush-leaf "webpush-leaf: the Web Push crypto imports only the standard library (#662)" notify/webpush

if [ "$(git -C "$ROOT" status --porcelain)" != "$before" ]; then
  echo "the depguard self-test changed the checkout"
  exit 1
fi
