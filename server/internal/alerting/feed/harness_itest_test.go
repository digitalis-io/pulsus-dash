//go:build itest

package feed

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The feed's itests (#640 §5): PostgreSQL 15 and 16 as pulsus_app, the real secret store with a
// KEK file and the redaction loader, one or two hubs (replicas, each with its own pools and LISTEN
// connection) and the history service for acks. Sessions are driven directly: Handle in, Out out.

func itestCtx(t testing.TB) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// fenv is one migrated database with the bootstrap organisation.
type fenv struct {
	tdb   *storetest.TestDB
	db    *store.Db
	org   core.OrgID
	kek   string
	sec   *secrets.Store
	hist  *history.Service
	rules *rules.Service
	super *storetest.Session
}

func newFEnv(t *testing.T, c storetest.Cluster) *fenv {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	e := &fenv{tdb: tdb, super: storetest.OpenSession(t, tdb.SuperURL)}
	e.db = e.open(t)
	st, err := e.db.InstallState(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	e.org = st.BootstrapOrg
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	e.kek = filepath.Join(t.TempDir(), "kek")
	if err := os.WriteFile(e.kek, []byte(base64.StdEncoding.EncodeToString(key)), 0o400); err != nil {
		t.Fatal(err)
	}
	e.sec = e.secrets(t, e.db)
	e.hist = e.history(e.db, e.sec)
	e.rules = rules.New(e.db, nil)
	return e
}

// open is another pool on the database (a replica's), with lease connections on the app URL.
func (e *fenv) open(t *testing.T) *store.Db {
	t.Helper()
	db, err := store.Open(itestCtx(t), e.tdb.AppURL, 16)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := db.UseLeaseURL(itestCtx(t), e.tdb.AppURL); err != nil {
		t.Fatal(err)
	}
	return db
}

func (e *fenv) secrets(t *testing.T, db *store.Db) *secrets.Store {
	t.Helper()
	p := filepath.Join(t.TempDir(), "sec.yaml")
	if err := os.WriteFile(p, []byte("kek:\n  provider: file\n  key_ref: file:"+e.kek+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(config.Sources{ConfigPath: p})
	if err != nil {
		t.Fatal(err)
	}
	cur, extra, err := cfg.KEKKeys()
	if err != nil {
		t.Fatal(err)
	}
	ring, err := secrets.NewKeyring(cur, extra)
	if err != nil {
		t.Fatal(err)
	}
	return secrets.New(db, ring, nil)
}

func (e *fenv) history(db *store.Db, sec *secrets.Store) *history.Service {
	pol, _ := redact.NewLoader(redact.LoaderOptions{})
	return history.New(db, pol, sec)
}

func (e *fenv) rc() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-feed", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

// replica is one hub on its own pools, running until the test ends.
type replica struct {
	h    *Hub
	hist *history.Service
	reg  *prometheus.Registry
	stop context.CancelFunc
	done chan struct{}
}

// replica builds a hub on its own pools; mod adjusts it before it runs.
func (e *fenv) replica(t *testing.T, mod func(h *Hub)) *replica {
	t.Helper()
	db := e.open(t)
	sec := e.secrets(t, db)
	pol, _ := redact.NewLoader(redact.LoaderOptions{})
	reg := prometheus.NewRegistry()
	h := New(Options{DB: db, Policies: pol, Secrets: sec, RuleRead: core.AllRuleIDsReadable, Logger: slog.New(slog.DiscardHandler),
		Registerer: reg, Now: time.Now})
	if mod != nil {
		mod(h)
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &replica{h: h, hist: e.history(db, sec), reg: reg, stop: cancel, done: make(chan struct{})}
	go func() { defer close(r.done); _ = h.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-r.done })
	return r
}

// counter reads a counter of the replica's registry with the given label value ("" for none).
func (r *replica) counter(name, label, value string) float64 {
	mfs, _ := r.reg.Gather()
	for _, mf := range mfs {
		if mf.GetName() != name {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetName() == label && l.GetValue() == value {
					return m.GetCounter().GetValue()
				}
			}
		}
	}
	return 0
}

// spec is a threshold rule with severity sev.
func spec(title, sev string) rulespec.Rule {
	op, v, ref := "above", 0.0, "A"
	return rulespec.Rule{Title: title, OwnerTeam: "team", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: "up"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v},
		Interval:  "1m", For: "0", Severity: sev}
}

// createRule saves s through the rule service and returns the rule's id and uid.
func (e *fenv) createRule(t *testing.T, s rulespec.Rule) (uuid.UUID, string) {
	t.Helper()
	b, _ := json.Marshal(s)
	r, err := e.rules.CreateRule(itestCtx(t), e.rc(), b)
	if err != nil {
		t.Fatalf("create rule: %v", err)
	}
	return uuid.MustParse(e.super.String("SELECT id::text FROM alert_rules WHERE uid = $1", r.UID)), r.UID
}

func lh(n uint64) [8]byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], n)
	return b
}

// insert writes instance n of rule (job label "j<n>") in state, as the superuser.
func (e *fenv) insert(t *testing.T, rule uuid.UUID, n uint64, state string, labels ...string) {
	t.Helper()
	l := map[string]string{"job": "j" + strconv.FormatUint(n, 10)}
	for i := 0; i+1 < len(labels); i += 2 {
		l[labels[i]] = labels[i+1]
	}
	b, _ := json.Marshal(l)
	h := lh(n)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		last_eval_at, last_value, fencing, eval_state, history_since)
		SELECT org_id, id, $2, $3::jsonb, $3::jsonb, $4, now(), now(), 1, 1, '{}'::jsonb, now() FROM alert_rules WHERE id = $1`,
		rule, h[:], string(b), state)
}

// setState moves instance n of rule to state (a leader's write, as the superuser).
func (e *fenv) setState(t *testing.T, rule uuid.UUID, n uint64, state string) {
	t.Helper()
	h := lh(n)
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_instances SET state = $3, state_since = now() WHERE rule_id = $1 AND labels_hash = $2", rule, h[:], state)
}

// instID is the opaque id of rule uid's instance n, read through the history service.
func (e *fenv) instID(t *testing.T, uid string, n uint64) string {
	t.Helper()
	p, err := e.hist.Instances(itestCtx(t), e.rc(), core.InstanceQuery{Rules: []string{uid}, States: core.InstanceStates, Readable: core.AllRules, Limit: 500})
	if err != nil {
		t.Fatal(err)
	}
	want := "j" + strconv.FormatUint(n, 10)
	for _, raw := range p.Items {
		var it struct {
			Instance string            `json:"instance"`
			Labels   map[string]string `json:"labels"`
		}
		_ = json.Unmarshal(raw, &it)
		if it.Labels["job"] == want {
			return it.Instance
		}
	}
	t.Fatalf("no instance %s of %s", want, uid)
	return ""
}

// ack acks (or unacks) rule uid's instance n through svc.
func (e *fenv) ack(t *testing.T, svc *history.Service, uid string, n uint64, ack bool) {
	t.Helper()
	if _, err := svc.SetAck(itestCtx(t), e.rc(), uid, e.instID(t, uid, n), ack, nil); err != nil {
		t.Fatalf("set ack %v of %s/%d: %v", ack, uid, n, err)
	}
}

// ackSeq is the organisation's last ack seq.
func (e *fenv) ackSeq() int64 {
	n, _ := strconv.ParseInt(e.super.String("SELECT coalesce((SELECT seq FROM alert_ack_seq), 0)::text"), 10, 64)
	return n
}

// logRows writes ack log rows seq from+1 .. to of rule's instance n at now() − age (acked on odd
// seqs) and moves the seq row to to, as the superuser: acks the API would have written, without
// their notices.
func (e *fenv) logRows(t *testing.T, rule uuid.UUID, n uint64, from, to int64, age time.Duration) {
	t.Helper()
	h := lh(n)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_ack_log (org_id, seq, at, rule_id, labels_hash, acked, actor_kind, actor_id)
		SELECT $1, s, now() - $5::interval, $2, $3, s % 2 = 1, 'local', '00000000-0000-0000-0000-000000000001'
		FROM generate_series($4::bigint + 1, $6::bigint) AS s`, uuid.UUID(e.org), rule, h[:], from, strconv.FormatInt(int64(age/time.Second), 10)+" seconds", to)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_ack_seq (org_id, seq) VALUES ($1, $2)
		ON CONFLICT (org_id) DO UPDATE SET seq = greatest(alert_ack_seq.seq, EXCLUDED.seq)`, uuid.UUID(e.org), to)
}

// age moves the ack log rows with seq in [lo, hi] to now() − d.
func (e *fenv) age(t *testing.T, lo, hi int64, d time.Duration) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_ack_log SET at = now() - $3::interval WHERE seq BETWEEN $1 AND $2", lo, hi,
		strconv.FormatInt(int64(d/time.Second), 10)+" seconds")
}

// prune runs the 7-day prune.
func (e *fenv) prune(t *testing.T) {
	t.Helper()
	if _, err := PruneAckLog(itestCtx(t), e.db, 7*24*time.Hour, time.Now()); err != nil {
		t.Fatalf("prune: %v", err)
	}
}

// notify sends a dash_alert_feed notice for rule's instance n.
func (e *fenv) notify(t *testing.T, rule uuid.UUID, n uint64) {
	t.Helper()
	h := lh(n)
	storetest.Exec(t, e.tdb.SuperURL, "SELECT pg_notify('dash_alert_feed', $1)", e.org.String()+":"+rule.String()+":"+hexOf(h[:]))
}

func hexOf(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, 2*len(b))
	for _, x := range b {
		out = append(out, digits[x>>4], digits[x&15])
	}
	return string(out)
}

// msg is one server message, decoded.
type msg struct {
	raw      []byte
	Type     string           `json:"type"`
	ID       string           `json:"id"`
	Seq      int64            `json:"seq"`
	Reset    bool             `json:"reset"`
	Resumed  *bool            `json:"resumed"`
	Last     bool             `json:"last"`
	Rows     []map[string]any `json:"rows"`
	Upsert   []map[string]any `json:"upsert"`
	Remove   []map[string]any `json:"remove"`
	Rule     string           `json:"rule"`
	Instance string           `json:"instance"`
	Acked    bool             `json:"acked"`
	Code     string           `json:"code"`
	// The incident frames' (#695): remove is a list of ids, counters carry myUnacked.
	IncRemove []string `json:"-"`
	MyUnacked *int     `json:"-"`
}

// incidentMsg is an incidents.* frame as sent.
type incidentMsg struct {
	Type      string           `json:"type"`
	ID        string           `json:"id"`
	Reset     bool             `json:"reset"`
	Last      bool             `json:"last"`
	Rows      []map[string]any `json:"rows"`
	Upsert    []map[string]any `json:"upsert"`
	Remove    []string         `json:"remove"`
	MyUnacked *int             `json:"myUnacked"`
}

// client reads a session's messages in order.
type client struct {
	t    *testing.T
	s    *Session
	mu   sync.Mutex
	msgs []msg
}

func (e *fenv) client(t *testing.T, r *replica) *client {
	t.Helper()
	s, err := r.h.Open(e.rc())
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(s.Close)
	return &client{t: t, s: s}
}

func (c *client) send(m string) {
	c.t.Helper()
	if err := c.s.Handle(context.Background(), []byte(m)); err != nil {
		c.t.Fatalf("handle %s: %v", m, err)
	}
}

func (c *client) subscribe(id string, uids []string, resume *int64) {
	c.t.Helper()
	f := map[string]any{}
	if uids != nil {
		f["ruleUids"] = uids
	}
	m := map[string]any{"type": "alerts.subscribe", "id": id, "filter": f}
	if resume != nil {
		m["resumeSeq"] = *resume
	}
	b, _ := json.Marshal(m)
	c.send(string(b))
}

// next waits up to d for the next message; false when none came.
func (c *client) next(d time.Duration) (msg, bool) {
	select {
	case b, ok := <-c.s.Out():
		if !ok {
			return msg{}, false
		}
		var m msg
		if bytes.HasPrefix(b, []byte(`{"type":"incidents.`)) {
			var im incidentMsg
			if err := json.Unmarshal(b, &im); err != nil {
				c.t.Fatalf("message %s: %v", b, err)
			}
			m = msg{Type: im.Type, ID: im.ID, Reset: im.Reset, Last: im.Last, Rows: im.Rows, Upsert: im.Upsert, IncRemove: im.Remove,
				MyUnacked: im.MyUnacked}
		} else if err := json.Unmarshal(b, &m); err != nil {
			c.t.Fatalf("message %s: %v", b, err)
		}
		m.raw = b
		c.mu.Lock()
		c.msgs = append(c.msgs, m)
		c.mu.Unlock()
		return m, true
	case <-time.After(d):
		return msg{}, false
	}
}

// until reads messages until ok holds for one (returned with every message read on the way),
// failing after d.
func (c *client) until(d time.Duration, what string, ok func(msg) bool) []msg {
	c.t.Helper()
	end := time.Now().Add(d)
	var got []msg
	for {
		m, has := c.next(time.Until(end))
		if !has {
			c.t.Fatalf("no %s within %v; got %s", what, d, summary(got))
		}
		got = append(got, m)
		if ok(m) {
			return got
		}
	}
}

// snapshot reads a complete snapshot of id (frames up to last) and returns every message read on
// the way, the snapshot frames and their rows.
func (c *client) snapshot(id string, d time.Duration) (all, frames []msg, rows []map[string]any) {
	c.t.Helper()
	all = c.until(d, "snapshot "+id, func(m msg) bool { return m.Type == "alerts.snapshot" && m.ID == id && m.Last })
	for _, m := range all {
		if m.Type == "alerts.snapshot" && m.ID == id {
			frames = append(frames, m)
			rows = append(rows, m.Rows...)
		}
	}
	return all, frames, rows
}

// quiet reads every message for d.
func (c *client) quiet(d time.Duration) []msg {
	var got []msg
	end := time.Now().Add(d)
	for {
		m, has := c.next(time.Until(end))
		if !has {
			return got
		}
		got = append(got, m)
	}
}

func summary(ms []msg) string {
	parts := make([]string, 0, len(ms))
	for _, m := range ms {
		s := string(m.raw)
		if len(s) > 160 {
			s = s[:160] + "…"
		}
		parts = append(parts, s)
	}
	return "[" + strings.Join(parts, " | ") + "]"
}

func flagsOf(m map[string]any) []string {
	xs, _ := m["flags"].([]any)
	out := []string{}
	for _, x := range xs {
		out = append(out, x.(string))
	}
	return out
}

func job(m map[string]any) string {
	l, _ := m["labels"].(map[string]any)
	s, _ := l["job"].(string)
	return s
}

func ptr(n int64) *int64 { return &n }

// rawSnapshot reads snapshot id's frames as raw bytes, without decoding while it streams (a
// client that never holds the server back), up to its last frame; false when it did not complete
// within d.
func (c *client) rawSnapshot(id string, d time.Duration) ([][]byte, bool) {
	prefix := []byte(`{"type":"alerts.snapshot","id":` + strconv.Quote(id))
	suffix := []byte(`"last":true}`)
	var frames [][]byte
	end := time.After(d)
	for {
		select {
		case b, ok := <-c.s.Out():
			if !ok {
				return frames, false
			}
			if !bytes.HasPrefix(b, prefix) {
				continue
			}
			frames = append(frames, b)
			if bytes.HasSuffix(b, suffix) {
				return frames, true
			}
		case <-end:
			return frames, false
		}
	}
}
