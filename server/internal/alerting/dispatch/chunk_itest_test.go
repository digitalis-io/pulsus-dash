//go:build itest

package dispatch

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The chunked switch (#635 §4.4, D8): over cutChunkKeys open keys a switch is a durable cut in
// fenced chunks, resumable, equal to an atomic switch at its first chunk.

// chunkTree is the routed version the seeds are placed under (cp-d, by shard); movedTree moves
// the keys labelled m="1" and every alert of rule A (alertname) to cp-b.
const (
	chunkTree = `{"groupBy":["shard"],"groupWait":"10s","groupInterval":"1m","repeatInterval":"1h","routes":[]}`
	movedTree = `{"groupBy":["shard"],"groupWait":"10s","groupInterval":"1m","repeatInterval":"1h","routes":[` +
		`{"name":"moved","matchers":[{"name":"m","op":"=","value":"1"}],"receiver":"cp-b"},` +
		`{"name":"a","matchers":[{"name":"alertname","op":"=","value":"A"}],"receiver":"cp-b"}]}`
)

// ruleID inserts a rule of org with a chosen id (its alert keys sort by it).
func (e *henv) ruleID(t *testing.T, org core.OrgID, id uuid.UUID, uid, title string) uuid.UUID {
	t.Helper()
	spec, _ := json.Marshal(map[string]any{"title": title, "severity": ""})
	storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", uuid.UUID(org))
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, gen_random_uuid(), $4, 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`, uuid.UUID(org), id, uid, title)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
		VALUES ($1, $2, 1, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui')`, uuid.UUID(org), id, string(spec))
	return id
}

// seedOpen places n open episodes of rule under the routed chunkTree (100 per shard group), as of
// origin; the first moved of them are labelled m="1".
func (e *henv) seedOpen(t *testing.T, org core.OrgID, rule uuid.UUID, n, moved, shardBase int, origin time.Time) {
	t.Helper()
	root := mustCompileTree(t, e, org).Root().ID
	var gHashes, aGroups, aKeys [][]byte
	var gKeyStr, gLabelStr, aLabelStr []string
	for s := 0; s*100 < n; s++ {
		labels := map[string]string{"shard": strconv.Itoa(shardBase + s)}
		key := policy.GroupKey(policy.DefaultRef, labels)
		h := policy.GroupHash(key)
		lb, _ := json.Marshal(labels)
		gHashes, gKeyStr, gLabelStr = append(gHashes, h[:]), append(gKeyStr, key), append(gLabelStr, string(lb))
		for i := s * 100; i < n && i < (s+1)*100; i++ {
			k := make([]byte, 24)
			copy(k, rule[:])
			binary.BigEndian.PutUint64(k[16:], uint64(i)) //nolint:gosec // small
			al := map[string]string{"shard": strconv.Itoa(shardBase + s), "n": strconv.Itoa(i)}
			if i < moved {
				al["m"] = "1"
			}
			ab, _ := json.Marshal(al)
			aGroups, aKeys, aLabelStr = append(aGroups, h[:]), append(aKeys, k), append(aLabelStr, string(ab))
		}
	}
	e.markWriter()
	e.super.String(`WITH gi AS (INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing,
		receiver_ref, group_labels, decided)
		SELECT $1, u.h, $2, u.k, $6::timestamptz + interval '1 hour', $6, 0, '@default', u.l::jsonb, true
		FROM unnest($3::bytea[], $4::text[], $5::text[]) AS u(h, k, l) ON CONFLICT DO NOTHING RETURNING 1)
		SELECT count(*)::text FROM gi`, uuid.UUID(org), root, gHashes, gKeyStr, gLabelStr, origin)
	e.super.String(`WITH ai AS (INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, event_id,
		origin, route_ids)
		SELECT $1, u.h, u.k, $7, 'firing', $2, u.l::jsonb, 1, $7, ARRAY[$3]
		FROM unnest($4::bytea[], $5::bytea[], $6::text[]) AS u(h, k, l) RETURNING 1)
		SELECT count(*)::text FROM ai`, uuid.UUID(org), rule, root, aGroups, aKeys, aLabelStr, origin)
}

// placement is the organisation's open copies and groups, normalised for comparison: each copy's
// group key, alert key and route ids, each group's key, deadline, reference and decided flag.
func (e *henv) placement(t *testing.T, org core.OrgID) string {
	t.Helper()
	return e.q(`SELECT (SELECT string_agg(g.group_key || '/' || encode(a.alert_key, 'hex') || '/' || coalesce(array_to_string(a.route_ids, ','), '-'), ';'
			ORDER BY a.alert_key, g.group_key) FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
			WHERE a.org_id = $1 AND a.ends_at IS NULL) || '#' ||
		(SELECT string_agg(g.group_key || '/' || g.next_flush_at::text || '/' || coalesce(g.receiver_ref, '-') || '/' || g.decided::text, ';' ORDER BY g.group_key)
			FROM notify_groups g WHERE g.org_id = $1)`, org)
}

// chunkOrg is an organisation with cp-d (default) and cp-b, routed at chunkTree, with rule R's n
// open keys (moved of them labelled m="1") and the rules A and Z (ids sorting last), 10 keys each.
type chunkOrg struct {
	org     core.OrgID
	r, a, z uuid.UUID
}

func (e *henv) chunkOrg(t *testing.T, d *Dispatcher, w writer, slug string, n, moved int, origin time.Time) chunkOrg {
	t.Helper()
	org := e.orgP
	if slug != "" {
		org, _ = core.NewOrgID()
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), slug)
	}
	e.cp(t, org, "cp-d", true)
	e.cp(t, org, "cp-b", false)
	co := chunkOrg{org: org,
		r: e.ruleID(t, org, uuid.MustParse("10000000-0000-4000-8000-000000000000"), "r", "R"),
		a: e.ruleID(t, org, uuid.MustParse("f0000000-0000-4000-8000-000000000000"), "a", "Q"),
		z: e.ruleID(t, org, uuid.MustParse("f1000000-0000-4000-8000-000000000000"), "z", "Z")}
	e.route(t, d, w, org, chunkTree)
	e.seedOpen(t, org, co.r, n, moved, 0, origin)
	e.seedOpen(t, org, co.a, 10, 0, 900, origin)
	e.seedOpen(t, org, co.z, 10, 0, 950, origin)
	return co
}

// movedFirsts counts, per moved fingerprint, its firing appearances at cp-b in first jobs.
func movedFirsts(js []sentJob) map[string]int {
	out := map[string]int{}
	for _, j := range to(js, "cp-b") {
		for _, f := range j.N.Firing {
			if j.N.Reason == "first" {
				out[f]++
			}
		}
	}
	return out
}

// TestChunkedSwitch (D8): 5 001 open keys and an edit moving 1 000 to cp-b: three chunks, no job
// while the cut runs, each moved alert paged once at cp-b, the rows those of an atomic switch.
func TestChunkedSwitch(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			t0 := e.clock.Now()
			origin := t0.Add(-time.Minute)
			// The atomic switch, in its own organisation.
			da, _ := e.dispatcher(t, tt)
			da.cutChunk = 1 << 30
			wa := e.leader(t)
			atomic := e.chunkOrg(t, da, wa, "atomic", 4981, 1000, origin)
			e.put(t, atomic.org, movedTree)
			e.passAt(t, da, wa, t0.Add(time.Second))
			if e.routedVersion(atomic.org) != 2 {
				t.Fatal("the atomic switch did not commit")
			}
			// The chunked switch.
			d, reg := e.dispatcher(t, tt)
			w := e.leader(t)
			co := e.chunkOrg(t, d, w, "chunked", 4981, 1000, origin)
			e.put(t, co.org, movedTree)
			var mu sync.Mutex
			var midJobs []int
			d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookChunkCommitted {
					mu.Lock()
					midJobs = append(midJobs, e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1", co.org))
					mu.Unlock()
				}
				return nil
			})
			e.passAt(t, d, w, t0.Add(time.Second))
			if e.routedVersion(co.org) != 2 {
				t.Fatal("the chunked switch did not complete in the pass")
			}
			if n := counter(t, reg, "dash_alerting_policy_cutover_chunks_total"); n != 3 {
				t.Errorf("%v chunks, want 3 (5 001 keys)", n)
			}
			for i, n := range midJobs {
				if n != 0 {
					t.Errorf("chunk %d: %d jobs while the cut ran, want none", i+1, n)
				}
			}
			if got, want := e.placement(t, co.org), e.placement(t, atomic.org); got != want {
				t.Errorf("the chunked switch's rows differ from the atomic switch's")
			}
			e.passTimes(t, d, w, t0, 12*time.Second, 2*time.Minute)
			firsts := movedFirsts(e.sent(t, co.org))
			if len(firsts) != 1000 {
				t.Errorf("%d moved alerts paged at cp-b, want 1 000", len(firsts))
			}
			for f, n := range firsts {
				if n != 1 {
					t.Errorf("%s paged %d times at cp-b, want once", f, n)
				}
			}
		})
	}
}

// TestChunkedSwitchRuleEdits (plan review #4): after the first chunk, rule A (whose alertname
// routes it to cp-b) is renamed and rule Z deleted; a takeover completes the cut: the rows are an
// atomic switch's with the heads of the first chunk.
func TestChunkedSwitchRuleEdits(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			t0 := e.clock.Now()
			origin := t0.Add(-time.Minute)
			da, _ := e.dispatcher(t, tt)
			da.cutChunk = 1 << 30
			wa := e.leader(t)
			atomic := e.chunkOrg(t, da, wa, "atomic", 4981, 0, origin)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET title = 'A' WHERE id = $1", atomic.a)
			e.put(t, atomic.org, movedTree)
			e.passAt(t, da, wa, t0.Add(time.Second))

			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			co := e.chunkOrg(t, d, w, "chunked", 4981, 0, origin)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET title = 'A' WHERE id = $1", co.a)
			e.put(t, co.org, movedTree)
			d.withHook(func(_ context.Context, p hookPoint, reason string) error {
				if p == hookChunkCommitted && reason == "1" {
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET title = 'Renamed' WHERE id = $1", co.a)
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", co.z, t0)
					return errCrash // the leader stops after its first chunk
				}
				return nil
			})
			e.passAt(t, d, w, t0.Add(time.Second))
			if e.routedVersion(co.org) == 2 {
				t.Fatal("the cut completed in the first pass")
			}
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, t0.Add(2*time.Second))
			if e.routedVersion(co.org) != 2 {
				t.Fatal("the takeover did not complete the cut")
			}
			if got, want := e.placement(t, co.org), e.placement(t, atomic.org); got != want {
				t.Errorf("the cut's rows differ from the atomic switch at its first chunk")
			}
		})
	}
}

// TestChunkedSwitchFailover (itest:alert-ha-failover, ENT-029): the leader dies after the first
// chunk, or inside the last chunk before its commit; the next leader resumes with the same B,
// E_B, target and rule heads, and each moved alert is paged once at cp-b.
func TestChunkedSwitchFailover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, killAt := range []string{"after-1", "in-3"} {
			t.Run(c.Name+"/"+killAt, func(t *testing.T) {
				e := newEnv(t, c)
				t0 := e.clock.Now()
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				co := e.chunkOrg(t, d, w, "", 4981, 1000, t0.Add(-time.Minute))
				e.put(t, co.org, movedTree)
				d.withHook(func(_ context.Context, p hookPoint, reason string) error {
					if (killAt == "after-1" && p == hookChunkCommitted && reason == "1") || (killAt == "in-3" && p == hookChunkBeforeCommit && reason == "3") {
						return errCrash
					}
					return nil
				})
				e.passAt(t, d, w, t0.Add(time.Second))
				state := func() string {
					return e.q(`SELECT coalesce(cut_target::text, '-') || '/' || coalesce(cut_b::text, '-') || '/' || coalesce(cut_eb::text, '-') || '/' ||
						(SELECT count(*) FROM cut_plan h WHERE h.org_id = $1)::text FROM dispatch_state WHERE org_id = $1`, co.org)
				}
				cut := state()
				if e.routedVersion(co.org) == 2 || cut[0] == '-' {
					t.Fatalf("killed %s: routed %d, cut %s", killAt, e.routedVersion(co.org), cut)
				}
				b := e.q("SELECT cut_b::text FROM dispatch_state WHERE org_id = $1", co.org)
				d2, _ := e.dispatcher(t, tt)
				w2 := e.leader(t)
				d2.withHook(func(_ context.Context, p hookPoint, _ string) error {
					if p == hookChunkBeforeCommit {
						if got := state(); got != cut {
							t.Errorf("the takeover's cut %s, want the stored %s", got, cut)
						}
					}
					return nil
				})
				e.passAt(t, d2, w2, t0.Add(5*time.Second))
				if e.routedVersion(co.org) != 2 {
					t.Fatal("the takeover did not complete the cut")
				}
				if got := e.q("SELECT switched_at::text FROM dispatch_state WHERE org_id = $1", co.org); got != b {
					t.Errorf("switched at %s, want the stored B %s", got, b)
				}
				if n := e.n(t, "SELECT count(*) FROM cut_plan WHERE org_id = $1", co.org); n != 0 {
					t.Errorf("%d plan rows left after the cut", n)
				}
				d2.withHook(nil)
				e.passTimes(t, d2, w2, t0, 16*time.Second, 2*time.Minute)
				firsts := movedFirsts(e.sent(t, co.org))
				if len(firsts) != 1000 {
					t.Errorf("%d moved alerts paged at cp-b, want 1 000", len(firsts))
				}
				for f, n := range firsts {
					if n != 1 {
						t.Errorf("%s paged %d times at cp-b, want once", f, n)
					}
				}
			})
		}
	}
}

// TestChunkedCutoverBench (bench:policy-cutover, D8): the chunked switch of 20 000 and of 100 000
// open keys, half of them moved: each fenced transaction of the cut (its recording, the partial-plan
// cleanup, each plan batch and each chunk) at most 1 s, the whole cut at most 20 s; the plan's
// read-only snapshot is reported apart.
// Runs only with DASH_BENCH=1.
func TestChunkedCutoverBench(t *testing.T) {
	if os.Getenv("DASH_BENCH") != "1" {
		t.Skip("bench:policy-cutover runs with DASH_BENCH=1")
	}
	for _, c := range storetest.Clusters(t) {
		for _, n := range []int{20000, 100000} {
			t.Run(c.Name+"/"+strconv.Itoa(n), func(t *testing.T) {
				e := newEnv(t, c)
				t0 := e.clock.Now()
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				co := e.chunkOrg(t, d, w, "", n, n/2, t0.Add(-time.Minute))
				e.put(t, co.org, movedTree)
				// Every fenced transaction of the cut is timed against the 1 s budget, each from the
				// previous step: the cut's recording (from just before it), the partial-plan cleanup
				// (with the cut's in-memory state), each plan batch and each chunk. The plan's
				// snapshot read (repeatable read, read-only, no lock held) is reported apart.
				var mu sync.Mutex
				last := time.Now()
				var slowest, slowBatch, snapshot, recorded, cleaned time.Duration
				chunks, batches := 0, 0
				d.withHook(func(_ context.Context, p hookPoint, reason string) error {
					mu.Lock()
					defer mu.Unlock()
					took := time.Since(last)
					switch {
					case p == hookPlanStep && reason == "begin":
					case p == hookPlanStep && reason == "snapshot":
						snapshot = took
					case p == hookPlanStep && reason == "recorded":
						recorded, slowest = took, max(slowest, took)
					case p == hookPlanStep && reason == "cleaned":
						cleaned, slowest = took, max(slowest, took)
					case p == hookPlanStep:
						slowBatch, slowest = max(slowBatch, took), max(slowest, took)
						batches++
					case p == hookChunkCommitted:
						slowest = max(slowest, took)
						chunks++
					default:
						return nil
					}
					last = time.Now()
					return nil
				})
				start := time.Now()
				for e.routedVersion(co.org) != 2 && time.Since(start) < time.Minute {
					last = time.Now()
					e.passAt(t, d, w, t0.Add(time.Second))
				}
				took := time.Since(start)
				t.Logf("bench:policy-cutover: %d keys, recording %v, cleanup %v, plan snapshot %v in %d batches (slowest %v), %d chunks, "+
					"slowest fenced transaction %v (budget 1 s), the cut %v (budget 20 s)", n, recorded, cleaned, snapshot, batches, slowBatch, chunks, slowest, took)
				if slowest > time.Second || took > 20*time.Second {
					t.Errorf("over budget: slowest fenced transaction %v, the cut %v", slowest, took)
				}
			})
		}
	}
}

// incTree routes the alerts of rules Q and Z to cp-b by incident; the rest stays at cp-d by shard.
const incTree = `{"groupBy":["shard"],"groupWait":"10s","groupInterval":"1m","repeatInterval":"1h","routes":[` +
	`{"name":"inc","matchers":[{"name":"alertname","op":"=~","value":"Q|Z"}],"receiver":"cp-b","groupBy":["@incident"]}]}`

// incidentID is the incident the incident tests share across their organisations (its key is in
// the group keys compared).
var incidentID = uuid.MustParse("0a000000-0000-4000-8000-000000000001")

// seedIncident inserts the open incident incidentID of org with no member.
func (e *henv) seedIncident(t *testing.T, org core.OrgID, at time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
		VALUES ($1, $2, 1, 'Incident', 'SEV2', 'open', $3, $3, $3)`, uuid.UUID(org), incidentID, at)
}

// joinIncident makes rule's series i (a seedOpen key) a member of incidentID from joined.
func (e *henv) joinIncident(t *testing.T, org core.OrgID, rule uuid.UUID, i int, joined time.Time) {
	t.Helper()
	lh := make([]byte, 8)
	binary.BigEndian.PutUint64(lh, uint64(i)) //nolint:gosec // small
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, joined_at, last_enter_at, active)
		VALUES ($1, $2, $3, $4, $5, $5, true)`, uuid.UUID(org), incidentID, rule, lh, joined)
}

// incidentPlacement is the organisation's placement with its incident routes and rule fallbacks.
func (e *henv) incidentPlacement(t *testing.T, org core.OrgID) string {
	t.Helper()
	return e.placement(t, org) + "#" + e.q(`SELECT coalesce((SELECT string_agg(incident_id::text || '/' || ref || '/' || group_key, ';' ORDER BY ref)
			FROM incident_routes WHERE org_id = $1), '') || '#' ||
		coalesce((SELECT string_agg(rule_id::text || encode(labels_hash, 'hex') || '/' || ref || '/' || group_key, ';' ORDER BY rule_id, labels_hash)
			FROM incident_route_fallbacks WHERE org_id = $1), '')`, org)
}

// TestChunkedSwitchGrouperAdvance (#635 A1-3): the grouper adds a key of a later chunk to the
// incident after the first chunk; a takeover completes the cut: the placement, the incident routes
// and the rule fallbacks are the atomic switch's (planned before the advance).
func TestChunkedSwitchGrouperAdvance(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			t0 := e.clock.Now()
			origin := t0.Add(-time.Minute)
			da, _ := e.dispatcher(t, tt)
			da.cutChunk = 1 << 30
			wa := e.leader(t)
			atomic := e.chunkOrg(t, da, wa, "atomic", 4981, 0, origin)
			e.seedIncident(t, atomic.org, origin.Add(-time.Hour))
			e.joinIncident(t, atomic.org, atomic.z, 0, origin.Add(-time.Hour))
			e.put(t, atomic.org, incTree)
			e.passAt(t, da, wa, t0.Add(time.Second))
			if e.routedVersion(atomic.org) != 2 {
				t.Fatal("the atomic switch did not commit")
			}

			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			co := e.chunkOrg(t, d, w, "chunked", 4981, 0, origin)
			e.seedIncident(t, co.org, origin.Add(-time.Hour))
			e.joinIncident(t, co.org, co.z, 0, origin.Add(-time.Hour))
			e.put(t, co.org, incTree)
			d.withHook(func(_ context.Context, p hookPoint, reason string) error {
				if p == hookChunkCommitted && reason == "1" {
					e.joinIncident(t, co.org, co.z, 1, origin.Add(-time.Hour)) // the grouper advances
					return errCrash
				}
				return nil
			})
			e.passAt(t, d, w, t0.Add(time.Second))
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, t0.Add(2*time.Second))
			if e.routedVersion(co.org) != 2 {
				t.Fatal("the takeover did not complete the cut")
			}
			if got, want := e.incidentPlacement(t, co.org), e.incidentPlacement(t, atomic.org); got != want {
				t.Errorf("the cut's placement differs from the atomic switch planned before the grouper advanced")
			}
		})
	}
}

// TestChunkedSwitchIncidentFallback (#635 A1-3): a member of the incident placed in its rule's
// fallback group at cp-b before the grouper stamped it makes that group the incident's route at
// cp-b in the plan; a leader killed after the first chunk is taken over: incident_routes (I, cp-b)
// holds that @rule= key, and the rows are the atomic switch's.
func TestChunkedSwitchIncidentFallback(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			t0 := e.clock.Now()
			origin := t0.Add(-time.Minute)
			setup := func(o chunkOrg) {
				e.seedIncident(t, o.org, origin.Add(-time.Hour))
				// Q's series 0 was placed at cp-b in its rule's fallback group before the grouper
				// stamped it into the incident: its recorded fallback decides the incident's route.
				e.joinIncident(t, o.org, o.a, 0, origin.Add(-time.Hour))
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_route_fallbacks (org_id, rule_id, labels_hash, starts_at, ref, group_key, created_at)
					VALUES ($1, $2, '\x0000000000000000', $3, 'cp-b', $4, $3)`, uuid.UUID(o.org), o.a, origin, policy.RuleKey("cp-b", o.a))
				e.joinIncident(t, o.org, o.z, 0, origin.Add(-time.Hour))
				e.put(t, o.org, incTree)
			}
			da, _ := e.dispatcher(t, tt)
			da.cutChunk = 1 << 30
			wa := e.leader(t)
			atomic := e.chunkOrg(t, da, wa, "atomic", 4981, 0, origin)
			setup(atomic)
			e.passAt(t, da, wa, t0.Add(time.Second))

			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			co := e.chunkOrg(t, d, w, "chunked", 4981, 0, origin)
			setup(co)
			d.withHook(func(_ context.Context, p hookPoint, reason string) error {
				if p == hookChunkCommitted && reason == "1" {
					return errCrash
				}
				return nil
			})
			e.passAt(t, d, w, t0.Add(time.Second))
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, t0.Add(2*time.Second))
			if e.routedVersion(co.org) != 2 {
				t.Fatal("the takeover did not complete the cut")
			}
			want := policy.RuleKey("cp-b", co.a)
			if got := e.q("SELECT coalesce((SELECT group_key FROM incident_routes WHERE org_id = $1 AND incident_id = $2 AND ref = 'cp-b'), '-')",
				co.org, incidentID); got != want {
				t.Errorf("incident_routes (I, cp-b) = %s, want the member's fallback %s", got, want)
			}
			if got, want := e.incidentPlacement(t, co.org), e.incidentPlacement(t, atomic.org); got != want {
				t.Errorf("the cut's placement differs from the atomic switch")
			}
		})
	}
}
