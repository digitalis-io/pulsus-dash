//go:build itest

package dispatch

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestPolicyCutoverBench (bench:policy-cutover, report-only, budget 1 s): the switch of an
// organisation with 20 000 open episodes in 200 groups to a version that moves about half of them
// to another receiver. Runs only with DASH_BENCH=1.
func TestPolicyCutoverBench(t *testing.T) {
	if os.Getenv("DASH_BENCH") != "1" {
		t.Skip("bench:policy-cutover runs with DASH_BENCH=1")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			e.cp(t, e.org, "cp-b", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["shard"],"routes":[]}`)
			root := mustCompileTree(t, e, e.org).Root().ID
			var gHashes, gKeys, gLabels, aGroups, aKeys, aLabels []string
			for s := range 200 {
				labels := map[string]string{"shard": strconv.Itoa(s)}
				key := policy.GroupKey(policy.DefaultRef, labels)
				h := policy.GroupHash(key)
				lb, _ := json.Marshal(labels)
				gHashes, gKeys, gLabels = append(gHashes, string(h[:])), append(gKeys, key), append(gLabels, string(lb))
				for n := range 100 {
					k := make([]byte, 24)
					copy(k, r[:])
					binary.BigEndian.PutUint64(k[16:], uint64(s*100+n)) //nolint:gosec // small
					al, _ := json.Marshal(map[string]string{"shard": strconv.Itoa(s), "n": strconv.Itoa(n)})
					aGroups, aKeys, aLabels = append(aGroups, string(h[:])), append(aKeys, string(k)), append(aLabels, string(al))
				}
			}
			bs := func(xs []string) [][]byte {
				out := make([][]byte, len(xs))
				for i, x := range xs {
					out[i] = []byte(x)
				}
				return out
			}
			e.super.String("SELECT set_config('pulsus.dispatcher', '2', false)")
			e.super.String(`WITH gi AS (INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing,
				receiver_ref, group_labels, decided)
				SELECT $1, u.h, $2, u.k, now() + interval '1 hour', now(), 0, '@default', u.l::jsonb, true
				FROM unnest($3::bytea[], $4::text[], $5::text[]) AS u(h, k, l) RETURNING 1)
				SELECT count(*)::text FROM gi`, uuid.UUID(e.org), root, bs(gHashes), gKeys, gLabels)
			e.super.String(`WITH ai AS (INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, event_id,
				origin, route_ids)
				SELECT $1, u.h, u.k, now(), 'firing', $2, u.l::jsonb, 1, now(), ARRAY[$3]
				FROM unnest($4::bytea[], $5::bytea[], $6::text[]) AS u(h, k, l) RETURNING 1)
				SELECT count(*)::text FROM ai`, uuid.UUID(e.org), r, root, bs(aGroups), bs(aKeys), aLabels)
			e.put(t, e.org, `{"groupBy":["shard"],"routes":[{"name":"b","matchers":[{"name":"n","op":"=~","value":"[0-4].*"}],"receiver":"cp-b"}]}`)
			e.clock.Set(t0.Add(time.Minute))
			start := time.Now()
			e.pass(t, d, w)
			took := time.Since(start)
			if e.routedVersion(e.org) != 2 {
				t.Errorf("the switch did not commit in the pass")
			}
			t.Logf("bench:policy-cutover: the pass that switched 20 000 open episodes took %v (budget 1 s, report-only); routed version %d, groups %d",
				took, e.routedVersion(e.org), e.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1", e.org))
		})
	}
}
