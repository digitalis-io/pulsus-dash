//go:build itest

package history_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/zeebo/xxh3"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The state-at harness (#666 §5): the evaluator on the env's clock over a scripted source, the
// rule, version and deletion times set by the superuser, and the replay coverage seeded before a
// run (the coverage row, hourly alert_replay_hours and rule_eval_stats rows).

const stateAtRoute = "/api/dash/v1/alerting/state-at"

// dayD is the clock's yesterday, 00:00 UTC.
func dayD() time.Time {
	y, m, d := time.Now().UTC().Date()
	return time.Date(y, m, d-1, 0, 0, 0, 0, time.UTC)
}

// tickOf is rule id's tick on its grid (interval iv) at or before t.
func tickOf(id uuid.UUID, iv time.Duration, t time.Time) time.Time {
	ivms := iv.Milliseconds()
	off := time.Duration(xxh3.Hash(id[:])%uint64(ivms)) * time.Millisecond //nolint:gosec // ivms > 0
	m := t.Add(-off).UnixMilli()
	q := m / ivms
	if m < 0 && m%ivms != 0 {
		q--
	}
	return time.UnixMilli(q * ivms).Add(off).UTC()
}

// stepAt sets the clock to at and waits until each rule's newest tick at or before at (interval
// iv) is evaluated.
func (e *henv) stepAt(t *testing.T, at time.Time, iv time.Duration, ids ...uuid.UUID) {
	t.Helper()
	e.clock.Set(at)
	for _, id := range ids {
		want := tickOf(id, iv, at)
		end := time.Now().Add(30 * time.Second)
		for {
			got := e.super.String("SELECT coalesce((extract(epoch FROM last_eval_at) * 1000)::bigint::text, '0') FROM alert_rules WHERE id = $1", id)
			if n, _ := strconv.ParseInt(got, 10, 64); n >= want.UnixMilli() {
				break
			}
			if time.Now().After(end) {
				t.Fatalf("rule %v: tick %v not evaluated within 30 s (last %s)", id, want, got)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// ruleSpec is a threshold rule on query A above 0 with its interval, rule labels and severity; the
// absent series of a non-empty answer go Normal (noData ok).
func ruleSpec(title, interval, severity, team string, labels map[string]string) rulespec.Rule {
	s := spec(title)
	ok := "ok"
	s.Interval, s.Severity, s.Labels, s.NoData = interval, severity, labels, &ok
	if team != "" {
		s.OwnerTeam = team
	}
	return s
}

// setCreated sets a rule's version 1 time (its creation) and the time of every other version
// that exists to at.
func (e *henv) setCreated(t *testing.T, id uuid.UUID, at time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rule_versions SET created_at = $2 WHERE rule_id = $1", id, at)
}

// editRule saves s as the rule's next version, dates it at, and waits until the evaluator's cache
// has it (its full refresh runs every second).
func (e *henv) editRule(t *testing.T, id uuid.UUID, uid string, s rulespec.Rule, at time.Time) {
	t.Helper()
	etag, _ := strconv.ParseInt(e.super.String("SELECT etag::text FROM alert_rules WHERE id = $1", id), 10, 64)
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.rules.SaveRule(itestCtx(t), e.rc(), uid, etag, b); err != nil {
		t.Fatalf("save rule: %v", err)
	}
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_rule_versions SET created_at = $2 WHERE rule_id = $1
		AND version = (SELECT head_version FROM alert_rules WHERE id = $1)`, id, at)
	time.Sleep(2500 * time.Millisecond)
}

// deleteAt soft-deletes a rule through the rule service and dates the deletion at.
func (e *henv) deleteAt(t *testing.T, id uuid.UUID, uid string, at time.Time) {
	t.Helper()
	e.deleteRule(t, uid)
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", id, at)
}

// seedCoverage seeds the replay coverage of [from, to): the organisation's coverage start (kept if
// earlier) and one alert_replay_hours row per hour, and one rule_eval_stats row per rule and hour.
func (e *henv) seedCoverage(t *testing.T, from, to time.Time, rules ...uuid.UUID) {
	t.Helper()
	from, to = from.UTC().Truncate(time.Hour), to.UTC()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_replay_coverage (org_id, since) VALUES ($1, $2)
		ON CONFLICT (org_id) DO UPDATE SET since = least(alert_replay_coverage.since, EXCLUDED.since)`, uuid.UUID(e.org), from)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_replay_hours (org_id, hour)
		SELECT $1, h FROM generate_series($2::timestamptz, $3::timestamptz - interval '1 microsecond', interval '1 hour') h ON CONFLICT DO NOTHING`,
		uuid.UUID(e.org), from, to)
	for _, r := range rules {
		e.seedStats(t, r, from, to)
	}
}

// seedStats writes one evaluated rule_eval_stats row of rule per hour of [from, to).
func (e *henv) seedStats(t *testing.T, rule uuid.UUID, from, to time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, missed_ranges, dur_sum_ms, dur_max_ms)
		SELECT $1, coalesce((SELECT p.rclass FROM retention_policies p WHERE p.org_id = $1 AND p.domain = 'eval_health'), 30), h, $2, 1, 0, 0, 0, '[]', 1, 1
		FROM generate_series($3::timestamptz, $4::timestamptz - interval '1 microsecond', interval '1 hour') h
		ON CONFLICT DO NOTHING`, uuid.UUID(e.org), rule, from.UTC().Truncate(time.Hour), to)
}

// ackAt acks (or unacks) rule's instance whose host label is host through the service, then dates
// the ack at: its human transition and, for an ack, the instance's acked_at.
func (e *henv) ackAt(t *testing.T, uid, host string, ack bool, at time.Time) {
	t.Helper()
	inst := e.hostInstance(t, uid, host)
	if _, err := e.svc.SetAck(itestCtx(t), e.rc(), uid, inst, ack); err != nil {
		t.Fatalf("ack %s/%s %v: %v", uid, host, ack, err)
	}
	e.dateAck(t, uid, host, ack, at)
}

// dateAck moves the newest human transition of rule uid's instance host to at and, for an ack,
// the instance's acked_at.
func (e *henv) dateAck(t *testing.T, uid, host string, ack bool, at time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_transitions SET at = $3 WHERE (at, id) = (SELECT x.at, x.id FROM alert_transitions x
		JOIN alert_rules r ON r.id = x.rule_id WHERE r.uid = $1 AND x.labels->>'host' = $2 AND x.actor_kind IS NOT NULL ORDER BY x.at DESC LIMIT 1)`,
		uid, host, at)
	if ack {
		storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_instances i SET acked_at = $3 FROM alert_rules r
			WHERE r.id = i.rule_id AND r.uid = $1 AND i.labels->>'host' = $2`, uid, host, at)
	}
}

// hostInstance is the opaque id of rule uid's instance whose host label is host (every state).
func (e *henv) hostInstance(t *testing.T, uid, host string) string {
	t.Helper()
	r := get(t, e.h, instancesRoute+"?state="+strings.Join(core.InstanceStates, ",")+"&rule="+uid)
	for _, it := range r.items() {
		if l, _ := it["labels"].(map[string]any); l["host"] == host {
			return it["instance"].(string)
		}
	}
	t.Fatalf("no instance %s of %s in %s", host, uid, r.raw)
	return ""
}

// stateAt answers GET /alerting/state-at at at with the rule uids.
func (e *henv) stateAt(t *testing.T, at time.Time, uids ...string) resp {
	t.Helper()
	q := "?t=" + ms(at)
	for _, u := range uids {
		q += "&rule=" + u
	}
	return get(t, e.h, stateAtRoute+q)
}

// rows is a 200's rows; it fails the test on another status.
func (r resp) rows(t *testing.T) []map[string]any {
	t.Helper()
	if r.status != http.StatusOK {
		t.Fatalf("state-at: %d %s", r.status, r.raw)
	}
	xs, ok := r.body["rows"].([]any)
	if !ok {
		t.Fatalf("state-at body %s has no rows", r.raw)
	}
	out := make([]map[string]any, 0, len(xs))
	for _, x := range xs {
		m, _ := x.(map[string]any)
		out = append(out, m)
	}
	return out
}

// incomplete is a 422 incomplete's reason ("" for any other answer).
func (r resp) incomplete() string {
	if r.status != http.StatusUnprocessableEntity {
		return ""
	}
	e, _ := r.body["error"].(map[string]any)
	if fs, ok := e["fields"].([]any); !ok || len(fs) != 1 || fs[0].(map[string]any)["message_key"] != "alerts.stateAt.incomplete" {
		return ""
	}
	return r.reason()
}

// hostRow is the row of rows whose host label is host (nil when absent).
func hostRow(rows []map[string]any, uid, host string) map[string]any {
	for _, r := range rows {
		if l, _ := r["labels"].(map[string]any); l["host"] == host && r["rule"] == uid {
			return r
		}
	}
	return nil
}

func msOf(v any) time.Time {
	f, _ := v.(float64)
	return time.UnixMilli(int64(f)).UTC()
}

// script is a scripted source: per rule, the value of each host at a tick (absent hosts are not in
// the answer; fail answers an error).
type script struct {
	mu  sync.Mutex
	fns map[uuid.UUID]func(at time.Time) (map[string]float64, bool)
}

func (s *script) set(rule uuid.UUID, fn func(at time.Time) (map[string]float64, bool)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fns == nil {
		s.fns = map[uuid.UUID]func(time.Time) (map[string]float64, bool){}
	}
	s.fns[rule] = fn
}

func (s *script) source() *evaltest.FakeSource {
	return &evaltest.FakeSource{Fn: func(r *eval.Rule, at time.Time) (eval.Answer, error) {
		s.mu.Lock()
		fn := s.fns[r.ID]
		s.mu.Unlock()
		if fn == nil {
			return eval.Answer{}, nil
		}
		vals, fail := fn(at)
		if fail {
			return eval.Answer{}, fmt.Errorf("scripted failure")
		}
		hosts := make([]string, 0, len(vals))
		for h := range vals {
			hosts = append(hosts, h)
		}
		slices.Sort(hosts)
		var out eval.Answer
		for _, h := range hosts {
			out.Series = append(out.Series, eval.Series{Labels: []keyhash.Label{{Name: "host", Value: h}}, Value: vals[h]})
		}
		return out, nil
	}}
}

// teamFilter is a RuleReadFilter of a caller on team: the rules whose owner team (as asked) is it.
func teamFilter(team string) core.RuleReadFilter {
	return func(_ context.Context, _ *core.RequestCtx, rules []core.RuleAuthzRef) ([]uuid.UUID, error) {
		var out []uuid.UUID
		for _, r := range rules {
			if r.OwnerTeam == team {
				out = append(out, r.ID)
			}
		}
		return out, nil
	}
}

// insertCarry writes one carry row of rule's instance (superuser).
func (e *henv) insertCarry(t *testing.T, rule uuid.UUID, hash [8]byte, at time.Time, state string, since time.Time, labels map[string]string) {
	t.Helper()
	lb, _ := json.Marshal(labels)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transition_carries (org_id, rclass, at, id, rule_id, rule_version, labels_hash, reason, state,
		state_since, flags, data_status, severity, labels, tenant_binding_id, fencing)
		SELECT org_id, 13, $2, gen_random_uuid(), id, head_version, $3, 'interval', $4, $5, 0, 'ok', 'SEV2', $6::jsonb,
		  (SELECT b.id FROM tenant_bindings b LIMIT 1), 1 FROM alert_rules WHERE id = $1`, rule, at, hash[:], state, since, string(lb))
}

// insertNewRows writes n evaluator state rows of rule's instance hash (as this release writes them,
// state_since set) from at, one a minute.
func (e *henv) insertNewRows(t *testing.T, rule uuid.UUID, hash [8]byte, at time.Time, n int, to string, labels map[string]string) {
	t.Helper()
	lb, _ := json.Marshal(labels)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
		from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status, state_since, fired_at)
		SELECT r.org_id, 13, $2::timestamptz + g * interval '1 minute', gen_random_uuid(), r.id, r.head_version, $3, 'flag', $5, $5,
		  $2::timestamptz + g * interval '1 minute', 0, 0, 'SEV2', (SELECT b.id FROM tenant_bindings b LIMIT 1), $6::jsonb, 1, 'ok',
		  $2::timestamptz, $2::timestamptz
		FROM alert_rules r, generate_series(0, $4::int - 1) g WHERE r.id = $1`, rule, at, hash[:], n, to, string(lb))
}
