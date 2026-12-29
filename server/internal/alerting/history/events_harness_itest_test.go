//go:build itest

package history_test

import (
	"encoding/json"
	"math/rand/v2"
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

const eventsRoute = "/api/dash/v1/alerting/events"

var activeStates = []string{core.StateFiring, core.StateNoData, core.StateError}

func active(s string) bool { return slices.Contains(activeStates, s) }

// histRow is one row of an instance's history as the evaluator or an ack writes it.
type histRow struct {
	Rule      uuid.UUID         `json:"rule_id"`
	Hash      string            `json:"hash"` // hex
	At        time.Time         `json:"at"`
	ID        uuid.UUID         `json:"id"`
	Version   int64             `json:"version"`
	Kind      string            `json:"kind"`
	From      string            `json:"from_state"`
	To        string            `json:"to_state"`
	FromSince time.Time         `json:"from_since"`
	Before    int               `json:"flags_before"`
	After     int               `json:"flags_after"`
	Human     bool              `json:"human"`
	Severity  string            `json:"severity"`
	Value     float64           `json:"value"`
	Labels    map[string]string `json:"labels"`
}

// history builds one instance's rows as the evaluator chains them: from_since is the time of the
// evaluator's row before, and the start of the state on an ack.
type histBuilder struct {
	rule   uuid.UUID
	hash   [8]byte
	labels map[string]string
	sev    string
	rows   []histRow
	state  string
	since  time.Time
	last   time.Time
	flags  int
}

func newHist(rule uuid.UUID, hash [8]byte, labels map[string]string, at time.Time) *histBuilder {
	return &histBuilder{rule: rule, hash: hash, labels: labels, sev: "SEV2", state: core.StateNormal, since: at, last: at}
}

func (b *histBuilder) row(at time.Time, kind, to string, fromSince time.Time, after int, human bool) {
	b.rows = append(b.rows, histRow{Rule: b.rule, Hash: hexOf(b.hash), At: at, ID: uuid.New(), Version: 1, Kind: kind, From: b.state, To: to,
		FromSince: fromSince, Before: b.flags, After: after, Human: human, Severity: b.sev, Value: 1.5, Labels: b.labels})
}

// to writes a state change at at: it clears the ack bit.
func (b *histBuilder) to(at time.Time, state string) *histBuilder {
	b.row(at, "state", state, b.last, b.flags&^1, false)
	b.state, b.since, b.last, b.flags = state, at, at, b.flags&^1
	return b
}

// flag writes an evaluator flag row.
func (b *histBuilder) flag(at time.Time, flags int) *histBuilder {
	flags |= b.flags & 1
	b.row(at, "flag", b.state, b.last, flags, false)
	b.last, b.flags = at, flags
	return b
}

// ack writes a human row: from_since is the run's start, and the evaluator's chain does not move.
func (b *histBuilder) ack(at time.Time, on bool) *histBuilder {
	after := b.flags &^ 1
	if on {
		after |= 1
	}
	b.row(at, "flag", b.state, b.since, after, true)
	b.flags = after
	return b
}

func hexOf(h [8]byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, 16)
	for _, x := range h {
		out = append(out, digits[x>>4], digits[x&15])
	}
	return string(out)
}

// write stores the histories' rows and, for each, the instance's row as it is now.
func (e *henv) write(t *testing.T, hs ...*histBuilder) {
	t.Helper()
	var rows []histRow
	type inst struct {
		Rule   uuid.UUID         `json:"rule_id"`
		Hash   string            `json:"hash"`
		State  string            `json:"state"`
		Since  time.Time         `json:"since"`
		Last   time.Time         `json:"last"`
		Flags  int               `json:"flags"`
		Labels map[string]string `json:"labels"`
		Acked  *time.Time        `json:"acked"`
	}
	var is []inst
	for _, h := range hs {
		rows = append(rows, h.rows...)
		i := inst{Rule: h.rule, Hash: hexOf(h.hash), State: h.state, Since: h.since, Last: h.last, Flags: h.flags, Labels: h.labels}
		if h.flags&1 != 0 {
			for _, r := range h.rows {
				if r.Human && r.After&1 != 0 {
					at := r.At
					i.Acked = &at
				}
			}
		}
		is = append(is, i)
	}
	for chunk := range slices.Chunk(rows, 5000) {
		b, _ := json.Marshal(chunk)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
			to_state, from_since, flags_before, flags_after, value, threshold, severity, tenant_binding_id, actor_kind, actor_id, labels, fencing, data_status)
			SELECT s.bootstrap_org_id, 13, x.at, x.id, x.rule_id, x.version, decode(x.hash, 'hex'), x.kind, x.from_state, x.to_state, x.from_since,
			  x.flags_before, x.flags_after, x.value, 1, x.severity, (SELECT id FROM tenant_bindings LIMIT 1),
			  CASE WHEN x.human THEN 'local' END, CASE WHEN x.human THEN $2::uuid END, x.labels, 1, 'ok'
			FROM install_state s, jsonb_to_recordset($1::jsonb) AS x(rule_id uuid, hash text, at timestamptz, id uuid, version bigint, kind text,
			  from_state text, to_state text, from_since timestamptz, flags_before smallint, flags_after smallint, human boolean, severity text,
			  value float8, labels jsonb)`, string(b), core.LocalPrincipalID)
	}
	b, _ := json.Marshal(is)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, last_eval_at,
		flags, acked_by, acked_at, episode, acked_episode, fencing, eval_state, history_since)
		SELECT s.bootstrap_org_id, x.rule_id, decode(x.hash, 'hex'), x.labels, x.labels, x.state, x.since, x.last, x.flags,
		  CASE WHEN x.acked IS NOT NULL THEN $2::uuid END, x.acked, 1, CASE WHEN x.acked IS NOT NULL THEN 1 END, 1, '{}', x.last
		FROM install_state s, jsonb_to_recordset($1::jsonb) AS x(rule_id uuid, hash text, state text, since timestamptz, last timestamptz,
		  flags smallint, labels jsonb, acked timestamptz)`, string(b), core.LocalPrincipalID)
}

// setDeleted deletes a rule at at; restored, when set, brings it back then (paused, as an import does).
func (e *henv) setDeleted(t *testing.T, rule uuid.UUID, at time.Time, restored *time.Time) {
	t.Helper()
	if restored == nil {
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", rule, at)
		return
	}
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_deletions (org_id, rule_id, deleted_at, restored_at)
		SELECT org_id, id, $2, $3 FROM alert_rules WHERE id = $1`, rule, at, *restored)
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", rule)
}

// evalHours records evaluated hours from since to the clock, without those of gaps, and marks every
// rule evaluated now.
func (e *henv) evalHours(t *testing.T, since time.Time, gaps ...time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_replay_coverage (org_id, since) SELECT bootstrap_org_id, date_trunc('hour', $1::timestamptz, 'UTC')
		FROM install_state`, since)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_replay_hours (org_id, hour) SELECT bootstrap_org_id, h FROM install_state,
		generate_series(date_trunc('hour', $1::timestamptz, 'UTC'), $2::timestamptz, interval '1 hour') AS h WHERE h <> ALL($3::timestamptz[])`,
		since, e.clock.Now(), append([]time.Time{}, gaps...))
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET last_eval_at = $1", e.clock.Now())
}

// eventsQ is the list's path for a range (to zero: absent) and more parameters.
func eventsQ(from, to time.Time, more ...string) string {
	q := url.Values{"from": {ms(from)}}
	if !to.IsZero() {
		q.Set("to", ms(to))
	}
	for i := 0; i+1 < len(more); i += 2 {
		q.Add(more[i], more[i+1])
	}
	return eventsRoute + "?" + q.Encode()
}

// eventPages follows a list to its end and returns its items, its first page and its last.
func eventPages(t *testing.T, h http.Handler, path string) (items []map[string]any, first, last resp) {
	t.Helper()
	p := path
	for i := 0; ; i++ {
		r := get(t, h, p)
		if r.status != http.StatusOK {
			t.Fatalf("page %d of %s: %d %s", i, path, r.status, r.raw)
		}
		if i == 0 {
			first = r
		}
		items, last = append(items, r.items()...), r
		if r.next() == "" {
			return items, first, last
		}
		if i > 20000 { // more than any test has events: they are read one to a page too
			t.Fatal("no last page")
		}
		p = path + "&cursor=" + r.next()
	}
}

func eventMs(m map[string]any, k string) int64 {
	v, ok := m[k].(float64)
	if !ok {
		return -1
	}
	return int64(v)
}

// randomHist is a random walk over the instance states from start to end, with flag rows and acks.
// used keeps every time unique, so that the order of the list is one.
func randomHist(r *rand.Rand, b *histBuilder, start, end time.Time, used map[int64]bool) {
	at := start
	next := func() (time.Time, bool) {
		gap := time.Duration(1+r.IntN(90)) * time.Minute
		if r.IntN(4) == 0 {
			gap = time.Duration(1+r.IntN(60*24)) * time.Hour
		}
		at = at.Add(gap)
		for used[at.UnixMilli()] {
			at = at.Add(time.Millisecond)
		}
		used[at.UnixMilli()] = true
		return at, at.Before(end)
	}
	states := []string{core.StateFiring, core.StateFiring, core.StateFiring, core.StatePending, core.StateNormal, core.StateResolved, core.StateNoData,
		core.StateError, core.StatePaused}
	for {
		when, ok := next()
		if !ok {
			return
		}
		switch x := r.IntN(10); {
		case x < 2:
			b.flag(when, (b.flags&^14)|[]int{0, 2, 4, 8}[r.IntN(4)])
		case x < 4 && active(b.state):
			b.ack(when, r.IntN(3) > 0)
		default:
			s := states[r.IntN(len(states))]
			if s != b.state {
				b.to(when, s)
			}
		}
	}
}
