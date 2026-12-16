//go:build itest

package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// chaos:leader-kill (#591, ENT-029, T16-006, T16-037, ADR-0073 §4–§6): three replicas of the
// production serve over the real PulsusDB source; the leader is SIGKILLed 20 times. The input is a
// pure function of (rule, series, tick) (chaosValue), so every firing is derived from it and the
// tick grid alone, and each must be exactly one outbox row and one transition row. It takes about
// 10 minutes per cluster and runs with DASH_ITEST_CHAOS=1 (make chaos-alerting).

const (
	chaosRuleCount = 50
	chaosSeries    = 100
	chaosKills     = 20
	// chaosTakeover is the takeover bound: the lease TTL (6 s) + 3 s.
	chaosTakeover = 9 * time.Second
	chaosLeaseYML = "server:\n  listen: 127.0.0.1:0\nalerting:\n  lease: {ttl: 6s, renew: 1s, poll: 500ms}\n"
)

// chaosQuery is a chaos rule's query text.
var chaosQuery = regexp.MustCompile(`^up\{chaos="r(\d+)"\}$`)

// chaosPDB is the chaos PulsusDB: an instant query of a chaos rule answers its 100 series at the
// form's time with chaosValue; every other request is the default fake's (metadata, runtimeinfo).
type chaosPDB struct {
	s0   atomic.Int64 // the first grid index of the pattern; MaxInt64: every value 0
	fake *pulsusfake.Fake
}

func newChaosPDB() *chaosPDB {
	p := &chaosPDB{fake: pulsusfake.New(pulsusfake.Default(), pulsusfake.Options{})}
	p.s0.Store(math.MaxInt64)
	return p
}

func (p *chaosPDB) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost && r.URL.Path == "/api/v1/query" {
		_ = r.ParseForm()
		if m := chaosQuery.FindStringSubmatch(r.Form.Get("query")); m != nil {
			n, _ := strconv.Atoi(m[1])
			ts := r.Form.Get("time")
			at, err := strconv.ParseFloat(ts, 64)
			if err != nil {
				http.Error(w, `{"status":"error","errorType":"bad_data","error":"time"}`, http.StatusBadRequest)
				return
			}
			k := int64(math.Floor(at / chaosIv.Seconds()))
			s0 := p.s0.Load()
			var b strings.Builder
			b.WriteString(`{"status":"success","data":{"resultType":"vector","result":[`)
			for i := range chaosSeries {
				if i > 0 {
					b.WriteByte(',')
				}
				fmt.Fprintf(&b, `{"metric":{"series":"s%d"},"value":[%s,"%g"]}`, i, ts, chaosValue(n, i, k, s0))
			}
			b.WriteString("]}}")
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Pulsus-Query-Id", "chaos")
			_, _ = w.Write([]byte(b.String()))
			return
		}
	}
	p.fake.ServeHTTP(w, r)
}

// chaosRule is the body of chaos rule n.
func chaosRule(n int) []byte {
	return []byte(fmt.Sprintf(`{"spec":{"title":"chaos r%d","ownerTeam":"sre","kind":"threshold","interval":"30s","for":"0",
		"severity":"SEV3","damping":false,
		"queries":[{"ref":"A","lang":"promql","text":"up{chaos=\"r%d\"}","rate":"off"}],
		"condition":{"type":"threshold","ref":"A","op":"above","value":0.5}}}`, n, n))
}

// pgNowMs is Postgres now() in Unix ms.
func pgNowMs(t *testing.T, s *storetest.Session) int64 {
	t.Helper()
	v, _ := strconv.ParseInt(s.String("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint::text"), 10, 64)
	return v
}

// ruleMarks reads every rule's last_eval_at in Unix ms (-1 when never evaluated).
func ruleMarks(t *testing.T, s *storetest.Session) map[uuid.UUID]int64 {
	t.Helper()
	rows, err := s.Rows(`SELECT id::text, coalesce((extract(epoch FROM last_eval_at) * 1000)::bigint, -1)::text
		FROM alert_rules WHERE deleted_at IS NULL`)
	if err != nil {
		t.Fatal(err)
	}
	out := make(map[uuid.UUID]int64, len(rows))
	for _, r := range rows {
		ms, _ := strconv.ParseInt(r[1], 10, 64)
		out[uuid.MustParse(r[0])] = ms
	}
	return out
}

// waitMarks polls every 200 ms until every rule of ids has last_eval_at ≥ its grid index g's
// tick; it fails the test after limit.
func waitMarks(t *testing.T, s *storetest.Session, ids map[int]uuid.UUID, g int64, limit time.Duration, what string) {
	t.Helper()
	deadline := time.Now().Add(limit)
	for {
		marks := ruleMarks(t, s)
		behind := 0
		for _, id := range ids {
			if marks[id] < g*chaosIv.Milliseconds()+eval.OffsetOf(id, chaosIv).Milliseconds() {
				behind++
			}
		}
		if behind == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: %d rules have not evaluated grid index %d after %v", what, behind, g, limit)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// waitLogSlow waits up to d for r's msg line with every substring, reading every 200 ms (#591's
// gates poll no faster: the host's CPU belongs to the replicas).
func waitLogSlow(t *testing.T, r *replica, d time.Duration, msg string, subs ...string) {
	t.Helper()
	deadline := time.Now().Add(d)
	for r.logged(msg, subs...) == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("no %s %v log after %v", msg, subs, d)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// holderReplica returns the live replica whose alerting_leadership line names holder h; it waits
// up to 5 s for the line.
func holderReplica(t *testing.T, live []*replica, h string) int {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		for i, r := range live {
			if r.logged("alerting_leadership", `"holder":"`+h+`"`) > 0 {
				return i
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("no live replica logged leadership as %s", h)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// TestChaosLeaderKill is chaos:leader-kill (#591 §4.1, §5).
func TestChaosLeaderKill(t *testing.T) {
	chaosOnly(t)
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			runChaosLeaderKill(t, c)
		})
	}
}

func runChaosLeaderKill(t *testing.T, c storetest.Cluster) {
	// 1. The database, the lease config and the chaos PulsusDB.
	pdb := newChaosPDB()
	srv := httptest.NewServer(pdb)
	t.Cleanup(srv.Close)
	db, cfg, env := migratedDB(t, c, chaosLeaseYML)
	storetest.Exec(t, db.SuperURL, "UPDATE tenant_bindings SET datasource_url = $1", srv.URL)
	d := &leaseDB{db: db, cfg: cfg, env: env, s: storetest.OpenSession(t, db.SuperURL)}
	org := core.OrgID(uuid.MustParse(d.s.String("SELECT bootstrap_org_id::text FROM install_state")))

	// 2. A, the 50 rules through its API, then B and C.
	var all, live []*replica
	a := d.startPlain(t)
	all, live = append(all, a), append(live, a)
	waitLogSlow(t, a, 30*time.Second, "listening")
	addr := a.addr(t, "listening")
	for n := range chaosRuleCount {
		if code, _, b := doAt(t, addr, "POST", "/api/dash/v1/alerting/rules", chaosRule(n)); code != 201 {
			t.Fatalf("create chaos rule %d: %d %s", n, code, b)
		}
	}
	ids := map[int]uuid.UUID{}
	rows, err := d.s.Rows("SELECT id::text, title FROM alert_rules WHERE deleted_at IS NULL")
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		n, err := strconv.Atoi(strings.TrimPrefix(r[1], "chaos r"))
		if err != nil {
			t.Fatalf("rule title %q", r[1])
		}
		ids[n] = uuid.MustParse(r[0])
	}
	if len(ids) != chaosRuleCount {
		t.Fatalf("%d rules, want %d", len(ids), chaosRuleCount)
	}
	offs := make(map[uuid.UUID]int64, len(ids))
	for _, id := range ids {
		offs[id] = eval.OffsetOf(id, chaosIv).Milliseconds()
	}
	for range 2 {
		r := d.startPlain(t)
		all, live = append(all, r), append(live, r)
	}

	// 3. Every rule evaluated once; the pattern starts two grid indices after the newest tick.
	deadline := time.Now().Add(90 * time.Second)
	for d.s.String("SELECT count(*)::text FROM alert_rules WHERE last_eval_at IS NULL AND deleted_at IS NULL") != "0" {
		if time.Now().After(deadline) {
			t.Fatal("not every rule was evaluated within 90 s")
		}
		time.Sleep(200 * time.Millisecond)
	}
	var newest int64
	for _, ms := range ruleMarks(t, d.s) {
		newest = max(newest, ms)
	}
	s0 := newest/chaosIv.Milliseconds() + 2
	pdb.s0.Store(s0)

	// 4. Every rule has evaluated s0; f0 is the token then.
	waitMarks(t, d.s, ids, s0, 2*time.Minute, "start")
	h0, f0 := d.lease(t)
	t.Logf("s0 %d, leader %s, token %d", s0, h0, f0)

	// 5. 20 SIGKILLs of the leader, each after a hold of 2 s + (k mod 5)·5 s in its term.
	seen := time.Now()
	takeovers := make([]time.Duration, 0, chaosKills)
	for k := range chaosKills {
		time.Sleep(time.Until(seen.Add(2*time.Second + time.Duration(k%5)*5*time.Second)))
		h, _ := d.lease(t)
		i := holderReplica(t, live, h)
		killed := time.Now()
		live[i].signal(t, syscall.SIGKILL)
		live = append(live[:i], live[i+1:]...)
		r := d.startPlain(t)
		all, live = append(all, r), append(live, r)
		_, _, el := d.waitLease(t, killed, 30*time.Second, func(x string, _ int64) bool { return x != h && x != nilHolder })
		takeovers = append(takeovers, el)
		seen = time.Now()
	}
	t.Logf("takeovers %v", takeovers)

	// 6. Every rule evaluates e, then the checks that need the replicas running, then SIGTERM.
	e := max(pgNowMs(t, d.s)/chaosIv.Milliseconds()+2, s0+9)
	waitMarks(t, d.s, ids, e, 6*time.Minute, "end")
	_, fEnd := d.lease(t)
	checkChaosReplicas(t, d, all, live)
	for _, r := range live {
		r.signal(t, syscall.SIGTERM)
	}
	for _, r := range live {
		_ = r.exitCode(t, 40*time.Second)
	}

	// 7. The assertions (§5 (a)–(d)).
	for k, el := range takeovers {
		if el > chaosTakeover {
			t.Errorf("(a) takeover %d took %v, want ≤ %v", k, el, chaosTakeover)
		}
	}
	if fEnd != f0+chaosKills {
		t.Errorf("(a) final token %d, want f0 + %d = %d", fEnd, chaosKills, f0+chaosKills)
	}
	checkChaosStats(t, d.s)
	expected := map[[32]byte]chaosFiring{}
	for n, id := range ids {
		for k, f := range expectedFirings(org, id, n, chaosSeries, s0, e) {
			expected[k] = f
		}
	}
	if len(expected) < 10_000 {
		t.Errorf("(c) %d expected firings, want ≥ 10 000", len(expected))
	}
	endMs := func(rule uuid.UUID) int64 { return e*chaosIv.Milliseconds() + offs[rule] }
	checkChaosOutbox(t, db.SuperURL, expected, offs, endMs)
	checkChaosTransitions(t, db.SuperURL, expected, offs, endMs)
	t.Logf("chaos:leader-kill: %d kills, %d expected firings over grid [%d, %d], tokens %d → %d", chaosKills, len(expected), s0, e, f0, fEnd)
}

// checkChaosReplicas is §5 (e): no yield, no successor, every live replica probing PulsusDB.
func checkChaosReplicas(t *testing.T, d *leaseDB, all, live []*replica) {
	t.Helper()
	for _, r := range all {
		if n := r.logged("alerting_yield"); n != 0 {
			t.Errorf("(e) replica %d logged alerting_yield %d times", r.cmd.Process.Pid, n)
		}
	}
	if s := d.s.String("SELECT count(*)::text FROM job_leases WHERE job_key = 'alerting/leader' AND successor IS NOT NULL"); s != "0" {
		t.Errorf("(e) job_leases.successor is set")
	}
	rows, err := d.s.Rows(`SELECT instance::text, coalesce(stats->'pulsusdb'->>'okAtMs', '0'),
		(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text
		FROM members WHERE heartbeat >= clock_timestamp() - interval '15 seconds'`)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != len(live) {
		t.Errorf("(e) %d members heartbeating, want the %d live replicas", len(rows), len(live))
	}
	for _, r := range rows {
		ok, _ := strconv.ParseInt(r[1], 10, 64)
		now, _ := strconv.ParseInt(r[2], 10, 64)
		if ok < now-30_000 {
			t.Errorf("(e) member %s: pulsusdb.okAtMs %d is %d ms before now, want ≤ 30 000", r[0], ok, now-ok)
		}
	}
}

// checkChaosStats is §5 (b): no missed tick, no error, at most 20 late ticks per rule.
func checkChaosStats(t *testing.T, s *storetest.Session) {
	t.Helper()
	const rules = "rule_id IN (SELECT id FROM alert_rules WHERE title LIKE 'chaos r%')"
	if v := s.String("SELECT (coalesce(sum(missed), 0)::text || ' ' || coalesce(sum(errors), 0)::text) FROM rule_eval_stats WHERE " + rules); v != "0 0" {
		t.Errorf("(b) rule_eval_stats missed, errors = %s, want 0 0", v)
	}
	rows, err := s.Rows("SELECT rule_id::text, sum(late)::text FROM rule_eval_stats WHERE " + rules + " GROUP BY rule_id HAVING sum(late) > 20")
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		t.Errorf("(b) rule %s: %s late ticks, want ≤ 20", r[0], r[1])
	}
}

// errorCap bounds the per-row error lines of one check; the rest are counted.
const errorCap = 20

type capped struct {
	t    *testing.T
	what string
	n    int
}

func (c *capped) errorf(format string, args ...any) {
	c.t.Helper()
	c.n++
	if c.n <= errorCap {
		c.t.Errorf(c.what+": "+format, args...)
	}
}

func (c *capped) done() {
	c.t.Helper()
	if c.n > errorCap {
		c.t.Errorf("%s: %d more errors", c.what, c.n-errorCap)
	}
}

// outboxRow is one alert_events row.
type outboxRow struct {
	kind       string
	rule       uuid.UUID
	lh         string // hex
	ruleID     string
	labels     map[string]string
	from, to   string
	tickMs     int64
	tickParsed bool
}

// checkChaosOutbox is §5 (c) and (d) for the outbox: one row per expected firing, every field
// checked, and no other firing at or before the rule's end tick.
func checkChaosOutbox(t *testing.T, dsn string, expected map[[32]byte]chaosFiring, offs map[uuid.UUID]int64, endMs func(uuid.UUID) int64) {
	t.Helper()
	rows, err := storetest.OpenSession(t, dsn).Rows(`SELECT encode(idem_key, 'hex'), kind, coalesce(rule_id::text, ''),
		coalesce(encode(labels_hash, 'hex'), ''), body::text FROM alert_events`)
	if err != nil {
		t.Fatal(err)
	}
	byKey := map[[32]byte][]outboxRow{}
	for _, r := range rows {
		var b struct {
			RuleID string            `json:"ruleId"`
			Labels map[string]string `json:"labels"`
			From   string            `json:"from"`
			To     string            `json:"to"`
			T      string            `json:"t"`
		}
		_ = json.Unmarshal([]byte(r[4]), &b)
		o := outboxRow{kind: r[1], lh: r[3], ruleID: b.RuleID, labels: b.Labels, from: b.From, to: b.To}
		if id, err := uuid.Parse(r[2]); err == nil {
			o.rule = id
		}
		if at, err := time.Parse(time.RFC3339, b.T); err == nil {
			o.tickMs, o.tickParsed = at.UnixMilli(), true
		}
		var k [32]byte
		if kb, err := hex.DecodeString(r[0]); err != nil || len(kb) != 32 {
			t.Fatalf("idem_key %q", r[0])
		} else {
			copy(k[:], kb)
		}
		byKey[k] = append(byKey[k], o)
	}
	ce := &capped{t: t, what: "(c) outbox"}
	for key, f := range expected {
		rs := byKey[key]
		if len(rs) != 1 {
			ce.errorf("%x (%s %s from %s at %d): %d rows, want 1", key, f.Rule, f.Series, f.From, f.TickMs, len(rs))
			continue
		}
		o := rs[0]
		if o.kind != "transition" || o.rule != f.Rule || o.lh != hex.EncodeToString(f.LH[:]) || o.ruleID != f.Rule.String() ||
			len(o.labels) != 1 || o.labels["series"] != f.Series || o.from != f.From || o.to != "firing" || !o.tickParsed || o.tickMs != f.TickMs {
			ce.errorf("%x: row %+v, want %+v", key, o, f)
		}
	}
	ce.done()
	de := &capped{t: t, what: "(d) outbox"}
	for key, rs := range byKey {
		for _, o := range rs {
			if o.to != "firing" || o.from == "firing" {
				continue
			}
			if _, ok := offs[o.rule]; !ok || !o.tickParsed {
				de.errorf("%x: a firing of no chaos rule or tick: %+v", key, o)
				continue
			}
			if o.tickMs > endMs(o.rule) {
				continue
			}
			if _, ok := expected[key]; !ok {
				de.errorf("%x: unexpected firing %+v", key, o)
			}
		}
	}
	de.done()
}

// transKey is a transition's instance and time.
type transKey struct {
	rule uuid.UUID
	lh   string
	atMs int64
}

type transRow struct {
	kind, from, to string
	labels         map[string]string
}

// checkChaosTransitions is §5 (c) and (d) for alert_transitions: one state row per expected
// firing, every field checked; no other firing at or before the rule's end tick; no (rule,
// labels_hash, at) twice.
func checkChaosTransitions(t *testing.T, dsn string, expected map[[32]byte]chaosFiring, offs map[uuid.UUID]int64, endMs func(uuid.UUID) int64) {
	t.Helper()
	// at is read as a timestamptz and compared by value: its Unix milliseconds.
	rows, err := storetest.OpenSession(t, dsn).Rows(`SELECT rule_id::text, encode(labels_hash, 'hex'), kind, coalesce(from_state, ''), to_state,
		(extract(epoch FROM at) * 1000)::bigint::text, labels::text FROM alert_transitions`)
	if err != nil {
		t.Fatal(err)
	}
	byKey := map[transKey][]transRow{}
	for _, row := range rows {
		r := transRow{kind: row[2], from: row[3], to: row[4]}
		_ = json.Unmarshal([]byte(row[6]), &r.labels)
		atMs, err := strconv.ParseInt(row[5], 10, 64)
		if err != nil {
			t.Fatalf("at %q", row[5])
		}
		k := transKey{rule: uuid.MustParse(row[0]), lh: row[1], atMs: atMs}
		byKey[k] = append(byKey[k], r)
	}
	want := make(map[transKey]bool, len(expected))
	ce := &capped{t: t, what: "(c) transitions"}
	for _, f := range expected {
		k := transKey{rule: f.Rule, lh: hex.EncodeToString(f.LH[:]), atMs: f.TickMs}
		want[k] = true
		rs := byKey[k]
		if len(rs) != 1 {
			ce.errorf("%s %s at %d: %d rows, want 1", f.Rule, f.Series, f.TickMs, len(rs))
			continue
		}
		r := rs[0]
		if r.kind != "state" || r.from != f.From || r.to != "firing" || len(r.labels) != 1 || r.labels["series"] != f.Series {
			ce.errorf("%s %s at %d: row %+v, want from %s to firing", f.Rule, f.Series, f.TickMs, r, f.From)
		}
	}
	ce.done()
	de := &capped{t: t, what: "(d) transitions"}
	for k, rs := range byKey {
		if len(rs) > 1 {
			de.errorf("%s %s at %d: %d rows", k.rule, k.lh, k.atMs, len(rs))
		}
		for _, r := range rs {
			if r.to != "firing" || r.from == "firing" {
				continue
			}
			if _, ok := offs[k.rule]; !ok {
				de.errorf("a firing of no chaos rule: %+v %+v", k, r)
				continue
			}
			if k.atMs <= endMs(k.rule) && !want[k] {
				de.errorf("%s %s at %d: unexpected firing %+v", k.rule, k.lh, k.atMs, r)
			}
		}
	}
	de.done()
}
