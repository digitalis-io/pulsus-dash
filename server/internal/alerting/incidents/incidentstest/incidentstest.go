//go:build itest

// Package incidentstest holds the incident grouper's itest helpers (#678): a fenced writer, a
// settable clock, and rules and outbox events written as the evaluator would (superuser SQL).
package incidentstest

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// PassBudget is the real time a grouper pass gets in a test that expects it to visit every
// organisation: at the default 300 ms slow visits leave the last ones to the next pass (#784).
const PassBudget = 3 * time.Minute

// Writer is a fenced writer for one fence (incidents.Writer).
type Writer struct {
	DB *store.Db
	F  core.Fence
}

// Fence returns the writer's fence.
func (w *Writer) Fence() core.Fence { return w.F }

// Write runs fn in a transaction fenced by the writer's fence.
func (w *Writer) Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error {
	return w.DB.FencedTx(ctx, org, w.F, fn)
}

// Lease takes the alerting lease for a new holder (superuser SQL: a takeover) and returns its
// fence.
func Lease(t testing.TB, superURL string) core.Fence {
	t.Helper()
	holder := uuid.New()
	tok := storetest.QueryString(t, superURL, `UPDATE job_leases SET holder = $1, fencing = fencing + 1, acquired_at = now(), renewed_at = now(),
		expires_at = now() + interval '1 hour' WHERE job_key = $2 RETURNING fencing::text`, holder, core.JobAlertingLeader)
	n, err := strconv.ParseInt(tok, 10, 64)
	if err != nil {
		t.Fatalf("lease: %q", tok)
	}
	return core.Fence{JobKey: core.JobAlertingLeader, Holder: holder, Token: n}
}

// Clock is a settable clock.
type Clock struct {
	mu sync.Mutex
	t  time.Time
}

// NewClock is a clock at t.
func NewClock(t time.Time) *Clock { return &Clock{t: t} }

// Now returns the clock's time.
func (c *Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

// Set sets the clock.
func (c *Clock) Set(t time.Time) {
	c.mu.Lock()
	c.t = t
	c.mu.Unlock()
}

// Rule inserts a rule of org with a head version of the given severity and returns its id.
func Rule(t testing.TB, superURL string, org core.OrgID, uid, severity string) uuid.UUID {
	t.Helper()
	spec, _ := json.Marshal(map[string]any{"title": "Rule " + uid, "severity": severity})
	id := uuid.New()
	storetest.Exec(t, superURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", uuid.UUID(org))
	storetest.Exec(t, superURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, gen_random_uuid(), $4, 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`,
		uuid.UUID(org), id, uid, "Rule "+uid)
	storetest.Exec(t, superURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
		VALUES ($1, $2, 1, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui')`, uuid.UUID(org), id, string(spec))
	return id
}

// Hash is the labels hash of series n.
func Hash(n byte) []byte { return []byte{0, 0, 0, 0, 0, 0, 0, n} }

// Event is one outbox event as the evaluator writes it.
type Event struct {
	Rule     uuid.UUID
	Series   byte
	To       string
	At       time.Time
	Entity   string // the entity_id label; "" none
	Severity string // "" SEV2
	Actor    bool   // an ack's body (actor set)
	Body     string // a raw body instead of the built one
	Kind     string // "" transition
}

// Emit inserts e into org's outbox and returns its id.
func Emit(t testing.TB, superURL string, org core.OrgID, e Event) int64 {
	t.Helper()
	sev := e.Severity
	if sev == "" {
		sev = "SEV2"
	}
	labels := map[string]string{"series": "s" + strconv.Itoa(int(e.Series))}
	if e.Entity != "" {
		labels["entity_id"] = e.Entity
	}
	body := map[string]any{"v": 1, "rule": "r", "ruleId": e.Rule.String(), "version": 1, "placeholder": false, "labels": labels,
		"from": "normal", "to": e.To, "flags": []string{}, "data": "ok", "t": e.At.UTC().Format("2006-01-02T15:04:05.000Z"),
		"value": 1, "severity": sev, "notify": true}
	if e.Actor {
		body["actor"] = map[string]string{"kind": "local", "id": uuid.NewString()}
		body["ack"] = true
	}
	b, _ := json.Marshal(body)
	raw := string(b)
	if e.Body != "" {
		raw = e.Body
	}
	kind := e.Kind
	if kind == "" {
		kind = "transition"
	}
	idem := make([]byte, 32)
	_, _ = rand.Read(idem)
	id := storetest.QueryString(t, superURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
		VALUES ($1, $2, $3, $4, $5, 1, convert_from($6::bytea, 'UTF8')::text::jsonb, $7) RETURNING id::text`,
		uuid.UUID(org), e.Rule, Hash(e.Series), kind, idem, []byte(raw), e.At)
	n, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		t.Fatalf("emit: %q", id)
	}
	return n
}

// Instance writes the live state of rule's series n (superuser SQL): state since since, with the
// episode times active_at and fired_at set to since, and the entity_id label when entity is set.
func Instance(t testing.TB, superURL string, org core.OrgID, rule uuid.UUID, n byte, state, entity string, since time.Time) {
	t.Helper()
	labels := map[string]string{"series": "s" + strconv.Itoa(int(n))}
	if entity != "" {
		labels["entity_id"] = entity
	}
	lb, _ := json.Marshal(labels)
	storetest.Exec(t, superURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		active_at, fired_at, fencing, eval_state, history_since)
		VALUES ($1, $2, $3, $4::text::jsonb, $4::text::jsonb, $5, $6, $6, $6, 1, '{}', $6)
		ON CONFLICT (org_id, rule_id, labels_hash) DO UPDATE SET state = excluded.state, state_since = excluded.state_since,
		active_at = excluded.active_at, fired_at = excluded.fired_at`, uuid.UUID(org), rule, Hash(n), string(lb), state, since)
}

// Transition inserts the alert_transitions row of rule's series n moving to to at at (superuser
// SQL): kind "state", or "flag" with flag set; the transition the evaluator writes beside its event.
func Transition(t testing.TB, superURL string, org core.OrgID, rule uuid.UUID, n byte, to string, at time.Time, flag bool) {
	t.Helper()
	kind := "state"
	if flag {
		kind = "flag"
	}
	storetest.Exec(t, superURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
		to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
		VALUES ($1, 13, $2, gen_random_uuid(), $3, 1, $4, $5, 'normal', $6, $2, 0, 0, 'SEV2', gen_random_uuid(), '{}', 1, 'ok')`,
		uuid.UUID(org), at, rule, Hash(n), kind, to)
}

// Ended writes rule's series n as ended (superuser SQL): state (normal, nodata, …) since since, no
// active episode (active_at null), as the evaluator leaves an instance whose episode ended.
func Ended(t testing.TB, superURL string, org core.OrgID, rule uuid.UUID, n byte, state string, since time.Time) {
	t.Helper()
	storetest.Exec(t, superURL, `UPDATE alert_instances SET state = $4, state_since = $5, active_at = NULL WHERE org_id = $1 AND rule_id = $2
		AND labels_hash = $3`, uuid.UUID(org), rule, Hash(n), state, since)
}

// Alert is one storyboard alert: its entity and its onset.
type Alert struct {
	Entity string
	At     time.Time
}

// StoryboardAlerts is the INC-2041 storyboard's 14 alerts (SCN-006, AI-039) in onset order: psp-api
// ×3 at 12:19:40, payments ×1 at 12:19:42 and ×3 from 12:21:05, checkout ×4 from 12:21:30 and
// gateway ×3 from 12:22:10 (one second apart), on 2026-12-01 UTC. Its graph is the chain
// gateway–checkout–payments–psp-api.
func StoryboardAlerts() []Alert {
	day := func(h, m, s int) time.Time { return time.Date(2026, 12, 1, h, m, s, 0, time.UTC) }
	var out []Alert
	add := func(entity string, n int, from time.Time, step time.Duration) {
		for i := range n {
			out = append(out, Alert{entity, from.Add(time.Duration(i) * step)})
		}
	}
	add("psp-api", 3, day(12, 19, 40), 0)
	add("payments", 1, day(12, 19, 42), 0)
	add("payments", 3, day(12, 21, 5), time.Second)
	add("checkout", 4, day(12, 21, 30), time.Second)
	add("gateway", 3, day(12, 22, 10), time.Second)
	return out
}
