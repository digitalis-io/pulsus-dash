#!/usr/bin/env bash
# Starts an e2e BFF (plan #59 §3.7): tools/e2e/serve.sh MODE PORT [COMMAND...], MODE = stub, http, probe (the
# probe build of e2e:shim-fuzz, plan #68 C2a1) or release (the unflagged release build of the engine
# suite's default legs, plan #256) or signin (#60: http with sign-in on) or switch (#60: http
# with sign-in off, for a spec that turns it on and off with COMMAND, which runs instead of serve). Needs make e2e-build (probe: make e2e-build-probe, release:
# make e2e-build-release),
# and E2E_PG_APP_URL / E2E_PG_OWNER_URL pointing at a database with the
# roles of server/deploy/postgres-roles.sql (docs/development/build-and-ci.md#end-to-end-tests).
# The KEK is build/e2e-kek.key (made on first start).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

mode=${1:?usage: tools/e2e/serve.sh MODE PORT}
port=${2:?usage: tools/e2e/serve.sh MODE PORT}
bin=build/e2e-$mode/pulsus-dash
if [ "$mode" = signin ]; then
  # Sign-in on (#60): the http build on a database of its own, since the switch is the database's.
  bin=build/e2e-http/pulsus-dash
  export E2E_PG_APP_URL=${E2E_PG_SIGNIN_APP_URL:?the sign-in e2e needs a second database}
  export E2E_PG_OWNER_URL=${E2E_PG_SIGNIN_OWNER_URL:?the sign-in e2e needs a second database}
  export PULSUS_DASH_SERVER_TRUSTED_PROXIES=
fi
if [ "$mode" = switch ]; then
  bin=build/e2e-http/pulsus-dash
  export E2E_PG_APP_URL=${E2E_PG_SWITCH_APP_URL:?the switch e2e needs a third database}
  export E2E_PG_OWNER_URL=${E2E_PG_SWITCH_OWNER_URL:?the switch e2e needs a third database}
  export PULSUS_DASH_SERVER_TRUSTED_PROXIES=
fi

if [ ! -x "$bin" ]; then
  echo "run make e2e-build first" >&2
  exit 1
fi
if [ -z "${E2E_PG_APP_URL:-}" ] || [ -z "${E2E_PG_OWNER_URL:-}" ]; then
  echo "E2E_PG_APP_URL and E2E_PG_OWNER_URL must be set (docs/development/build-and-ci.md#end-to-end-tests)" >&2
  exit 1
fi

export PULSUS_DASH_POSTGRES_APP_URL_REF=env:E2E_PG_APP_URL
export PULSUS_DASH_POSTGRES_OWNER_URL_REF=env:E2E_PG_OWNER_URL
# The e2e PulsusDB fake (tools/e2e/fake.sh 4190), so the data source reads Connected.
export PULSUS_DASH_DATASOURCE_URL=http://localhost:4190
export PULSUS_DASH_DATASOURCE_SLUG=demo
export PULSUS_DASH_SERVER_LISTEN=localhost:$port
# Only the servers for sign-in have it; e2esignin and the switch spec turn it.
export PULSUS_DASH_BOOTSTRAP_SIGN_IN=false
# No admin listener: the e2e BFFs run side by side, and each would bind its default port 9090 (#631).
export PULSUS_DASH_SERVER_ADMIN_LISTEN=
export PULSUS_DASH_LOG_FORMAT=text
# Alerting delivery off (#617): nothing is sent, except by the stub and http servers (below). The secret
# store has a KEK (#709: the contact points' secrets and the notification preview), created on first
# use under build/ and kept, so a kept database's secrets still open; a database kept across a
# removed key fails to open them.
export PULSUS_DASH_ALERTING_DELIVERY_ENABLED=false
kek=build/e2e-kek.key
if [ ! -s "$kek" ]; then
  mkdir -p build
  (umask 077 && openssl rand -base64 32 >"$kek")
fi
chmod 600 "$kek"
export PULSUS_DASH_KEK_PROVIDER=file
export PULSUS_DASH_KEK_KEY_REF="file:$(pwd)/$kek"

if [ $# -gt 2 ]; then
  exec "$bin" "${@:3}"
fi

# migrate is idempotent; two servers starting together serialise on its advisory lock.
migrated=$("$bin" migrate)
printf '%s\n' "$migrated"
if [ "$mode" = http ] || [ "$mode" = stub ]; then
  # Alerts and contact point tests are really sent (#763, #764), and only to the fake's hooks on this
  # host: the allowlist refuses every other receiver, and the exception opens the IPv4 loopback to the
  # organisation migrate names. Both servers of one database have it: either may lead, and only a
  # leader with delivery on dispatches and takes a saved policy into use. 10.77.66.55 is listed and
  # not excepted, so the address rule refuses it before any dial: the blocked address of
  # e2e:contact-point-send (#767).
  org=$(sed -n 's/^organisation id //p' <<<"$migrated")
  export PULSUS_DASH_ALERTING_DELIVERY_ENABLED=true
  export PULSUS_DASH_SERVER_PUBLIC_URL=http://localhost:$port
  export PULSUS_DASH_EGRESS_MODE=allowlist
  export PULSUS_DASH_EGRESS_ALLOW_HOSTS=127.0.0.1,10.77.66.55
  export PULSUS_DASH_EGRESS_ALLOW_HTTP=true
  export PULSUS_DASH_EGRESS_EXCEPTIONS=$org=127.0.0.0/8
fi
if [ "$mode" = signin ] || [ "$mode" = switch ]; then
  # The people of client/e2e/signIn.ts: only throwaway databases have them.
  E2E_PG_SIGNIN_OWNER_URL=$E2E_PG_OWNER_URL build/e2e-fake/e2esignin off
  have=$("$bin" users list)
  while read -r mail role password name; do
    grep -qF "$mail" <<<"$have" ||
      printf '%s\n' "$password" | "$bin" users add --email "$mail" --name "$name" --role "$role" --password-stdin
  done <<'EOF'
ada@example.org admin quiet-river-stone-42 Ada Okafor
ben@example.org editor amber-field-lamp-73 Ben Falk
vic@example.org viewer cedar-moon-kettle-58 Vic Marsh
EOF
  [ "$mode" = switch ] || build/e2e-fake/e2esignin on
fi
exec "$bin" serve
