//go:build itest

package history_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The state-at reads over seeded rows (#666 §5): authorisation at t, the row cap over the
// authorised rules only, redaction and tenancy.

// evalRow is an evaluator transitions row the tests write directly: since nil is the previous
// release's shape (no state_since, fired_at, resolved_at).
type evalRow struct {
	rule     uuid.UUID
	hash     [8]byte
	at       time.Time
	kind     string
	from, to string
	since    *time.Time
	fired    *time.Time
	labels   map[string]string
}

func (e *henv) insertEvalRow(t *testing.T, r evalRow) {
	t.Helper()
	lb, _ := json.Marshal(r.labels)
	if r.kind == "" {
		r.kind = "state"
	}
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
		from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status, state_since, fired_at, active_at)
		SELECT org_id, 13, $2, gen_random_uuid(), id, head_version, $3, $4, $5, $6, $2, 0, 0, 'SEV2', (SELECT b.id FROM tenant_bindings b WHERE b.org_id = r.org_id LIMIT 1),
		  $7::jsonb, 1, 'ok', $8, $9, $9 FROM alert_rules r WHERE id = $1`, r.rule, r.at, r.hash[:], r.kind, r.from, r.to, string(lb), r.since, r.fired)
}

// firingRow writes a normal → firing row of rule's instance hash at at, as this release writes it.
func (e *henv) firingRow(t *testing.T, rule uuid.UUID, hash [8]byte, at time.Time, labels map[string]string) {
	t.Helper()
	e.insertEvalRow(t, evalRow{rule: rule, hash: hash, at: at, from: "normal", to: "firing", since: &at, fired: &at, labels: labels})
}

// serviceRows calls the service directly with check and encodes every page.
func (e *henv) serviceRows(t *testing.T, at time.Time, check core.RuleReadFilter, uids ...string) ([]map[string]any, error) {
	t.Helper()
	res, err := e.svc.StateAt(itestCtx(t), e.rc(), core.StateAtQuery{T: at, Rules: uids, ReadCheck: check})
	if err != nil {
		return nil, err
	}
	var out []map[string]any
	for _, p := range res.Pages {
		rows, err := p.Encode(itestCtx(t), 4)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			var m map[string]any
			if err := json.Unmarshal(r, &m); err != nil {
				t.Fatal(err)
			}
			out = append(out, m)
		}
	}
	return out, nil
}

// TestStateAtOwnership (r1 #1, T16-036): authorisation asks about each rule as its head was at t.
// R6 is owned by team x until a version at 12:20 moves it to y; its instance fires all day. A caller
// on x sees it at 12:10 and not at 12:30; a caller on y the reverse.
func TestStateAtOwnership(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			d := dayD()
			e.clock.Set(d.Add(13 * time.Hour))
			id, uid := e.createRule(t, ruleSpec("R6", "1m", "SEV2", "x", nil))
			e.setCreated(t, id, d.Add(-4*24*time.Hour))
			e.seedCoverage(t, d.Add(-4*24*time.Hour), d.Add(13*time.Hour), id)
			e.firingRow(t, id, lh(6), d.Add(time.Hour), map[string]string{"host": "r6"})
			e.editRule(t, id, uid, ruleSpec("R6", "1m", "SEV2", "y", nil), d.Add(12*time.Hour+20*time.Minute))
			for _, w := range []struct {
				team    string
				at      time.Time
				visible bool
			}{{"x", d.Add(12*time.Hour + 10*time.Minute), true}, {"x", d.Add(12*time.Hour + 30*time.Minute), false},
				{"y", d.Add(12*time.Hour + 10*time.Minute), false}, {"y", d.Add(12*time.Hour + 30*time.Minute), true}} {
				rows, err := e.serviceRows(t, w.at, teamFilter(w.team))
				if err != nil {
					t.Fatalf("%s at %v: %v", w.team, w.at, err)
				}
				if (len(rows) == 1) != w.visible || len(rows) > 1 {
					t.Errorf("caller on %s at %v: %d rows, want visible %v", w.team, w.at, len(rows), w.visible)
				}
			}
			// No check reads nothing.
			if rows, err := e.serviceRows(t, d.Add(12*time.Hour+10*time.Minute), nil); err != nil || len(rows) != 0 {
				t.Errorf("without a read check: %d rows, %v; want none", len(rows), err)
			}
		})
	}
}

// TestStateAtCapAuthorised (r1 #1): the row cap counts the authorised rules' window rows only.
// With a cap of 100, an unreadable rule U with 150 window rows and a 30 h stats gap and a readable V
// with 50: every rule answers V's row (U is never read by any statement); V with 150 rows is 422
// tooBroad.
func TestStateAtCapAuthorised(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			d := dayD()
			e.clock.Set(d.Add(13 * time.Hour))
			history.SetStateAtCap(e.svc, 100)
			var mu sync.Mutex
			read := map[uuid.UUID]bool{}
			history.SetStateAtHook(e.svc, func(_ string, ids []uuid.UUID) {
				mu.Lock()
				defer mu.Unlock()
				for _, id := range ids {
					read[id] = true
				}
			})
			u, _ := e.createRule(t, ruleSpec("U", "1m", "SEV2", "u", nil))
			v, uv := e.createRule(t, ruleSpec("V", "1m", "SEV2", "v", nil))
			for _, id := range []uuid.UUID{u, v} {
				e.setCreated(t, id, d.Add(-4*24*time.Hour))
			}
			e.seedCoverage(t, d.Add(-4*24*time.Hour), d.Add(13*time.Hour), v)
			e.seedStats(t, u, d.Add(-4*24*time.Hour), d.Add(-30*time.Hour))
			e.seedStats(t, u, d, d.Add(13*time.Hour))
			e.insertNewRows(t, u, lh(1), d.Add(10*time.Hour), 150, "firing", map[string]string{"host": "u"})
			e.insertNewRows(t, v, lh(2), d.Add(10*time.Hour), 50, "firing", map[string]string{"host": "v"})
			at := d.Add(12 * time.Hour)
			rows, err := e.serviceRows(t, at, teamFilter("v"))
			if err != nil || len(rows) != 1 || rows[0]["rule"] != uv {
				t.Fatalf("every rule: %v %v, want V's row only", rows, err)
			}
			if read[u] || !read[v] {
				t.Errorf("rules read %v, want V and never U", read)
			}
			e.insertNewRows(t, v, lh(3), d.Add(10*time.Hour), 100, "firing", map[string]string{"host": "v2"})
			if _, err := e.serviceRows(t, at, teamFilter("v")); !errors.Is(err, core.ErrStateAtTooBroad) {
				t.Errorf("V with 150 rows: %v, want too broad", err)
			}
			if _, err := e.serviceRows(t, at, teamFilter("v"), uv); !errors.Is(err, core.ErrStateAtTooBroad) {
				t.Errorf("rule=V with 150 rows: %v, want too broad", err)
			}
		})
	}
}

// TestStateAtRedacted (T16-019): a protected label is masked in the rows; an unusable policy
// answers 503 redaction_policy_failed.
func TestStateAtRedacted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			d := dayD()
			e.clock.Set(d.Add(13 * time.Hour))
			e.setPolicy(t, e.tdb.SuperURL, protect("tier"))
			id, _ := e.createRule(t, ruleSpec("redacted", "1m", "SEV2", "", nil))
			e.setCreated(t, id, d.Add(-4*24*time.Hour))
			e.seedCoverage(t, d.Add(-4*24*time.Hour), d.Add(13*time.Hour), id)
			e.firingRow(t, id, lh(1), d.Add(11*time.Hour), map[string]string{"host": "h", "tier": "gold"})
			r := e.stateAt(t, d.Add(12*time.Hour))
			rows := r.rows(t)
			if strings.Contains(string(r.raw), "gold") || len(rows) != 1 {
				t.Fatalf("rows %s, want one row without the protected value", r.raw)
			}
			if l, _ := rows[0]["labels"].(map[string]any); l["tier"] != "[redacted]" || l["host"] != "h" {
				t.Errorf("labels %v, want tier masked and host kept", l)
			}
			e.setPolicy(t, e.tdb.SuperURL, `{"schemaVersion":99}`)
			if r := e.stateAt(t, d.Add(12*time.Hour)); r.status != http.StatusServiceUnavailable || r.reason() != "redaction_policy_failed" {
				t.Errorf("under an unusable policy: %d %s, want 503 redaction_policy_failed", r.status, r.raw)
			}
		})
	}
}

// TestStateAtTenancy (T11-003): another organisation's rows and coverage are invisible: without
// coverage of its own the organisation is refused beforeCoverage, and with it answers its own rows
// only.
func TestStateAtTenancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			d := dayD()
			e.clock.Set(d.Add(13 * time.Hour))
			id, uid := e.createRule(t, ruleSpec("mine", "1m", "SEV2", "", nil))
			e.setCreated(t, id, d.Add(-4*24*time.Hour))
			e.firingRow(t, id, lh(1), d.Add(11*time.Hour), map[string]string{"host": "mine"})
			// The second organisation: a rule of the same uid, its row and full coverage.
			other, folder, rule := uuid.New(), uuid.New(), uuid.New()
			for _, q := range []struct {
				sql  string
				args []any
			}{
				{"INSERT INTO orgs (id, slug, name) VALUES ($1, 'second', 'Second')", []any{other}},
				{"INSERT INTO tenant_bindings (org_id, id, slug, datasource_url) VALUES ($1, gen_random_uuid(), 'default', 'http://localhost:9')", []any{other}},
				{"INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, $2, 'root', 'root', '/')", []any{other, folder}},
				{`INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
					VALUES ($1, $2, $3, $4, gen_random_uuid(), 'other', 'threshold', 1, 1, 0)`, []any{other, rule, uid, folder}},
				{`INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source, created_at)
					VALUES ($1, $2, 1, '{"severity":"SEV1"}', 1, sha256('x'::bytea), 'local', 'api', $3)`, []any{other, rule, d.Add(-4 * 24 * time.Hour)}},
				{"INSERT INTO alert_replay_coverage (org_id, since) VALUES ($1, $2)", []any{other, d.Add(-4 * 24 * time.Hour)}},
				{`INSERT INTO alert_replay_hours (org_id, hour) SELECT $1, h FROM generate_series($2::timestamptz, $3::timestamptz, interval '1 hour') h`,
					[]any{other, d.Add(-4 * 24 * time.Hour), d.Add(12 * time.Hour)}},
			} {
				storetest.Exec(t, e.tdb.SuperURL, q.sql, q.args...)
			}
			e.firingRow(t, rule, lh(2), d.Add(11*time.Hour), map[string]string{"host": "theirs"})
			if r := e.stateAt(t, d.Add(12*time.Hour)); r.incomplete() != core.StateAtBeforeCoverage {
				t.Errorf("without coverage of its own: %d %s, want 422 beforeCoverage", r.status, r.raw)
			}
			e.seedCoverage(t, d.Add(-4*24*time.Hour), d.Add(13*time.Hour), id)
			rows := e.stateAt(t, d.Add(12*time.Hour)).rows(t)
			var hosts []string
			for _, r := range rows {
				l, _ := r["labels"].(map[string]any)
				hosts = append(hosts, l["host"].(string))
			}
			if !slices.Equal(hosts, []string{"mine"}) {
				t.Errorf("hosts %v, want only this organisation's", hosts)
			}
		})
	}
}
