//go:build itest

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// bench:leader-capacity (#591, T16 §7, T16-010, T16-037, ADR-0073 §12): one leader at
// GOMAXPROCS=8 over 2,000 rules and 50,000 instances against a pulsus-fake answering in 50 ms,
// with delivery on and 1,500 bindings so the prober runs at its bound. The leader is this test
// binary re-executed as serve-bench, which records every commit and every probe. Runs with
// DASH_BENCH=1 (make bench-leader); a miss is reported to the owner, never tuned away.

const (
	benchRules     = 2_000
	benchInstances = 50_000
	benchBindings  = 1_500
	benchIv        = time.Minute
	benchWindow    = 5 * time.Minute
	benchWorkers   = 16
)

// benchMiss is the failure text of a budget miss (§4.2).
const benchMiss = "bench:leader-capacity MISS: %s; report to the owner (ADR-0073 §12: sharding moves into M-UI4); do not tune"

// benchRule is the body of bench rule n.
func benchRule(n int) []byte {
	return []byte(fmt.Sprintf(`{"spec":{"title":"bench r%d","ownerTeam":"sre","kind":"threshold","interval":"60s","for":"0",
		"severity":"SEV3","damping":false,
		"queries":[{"ref":"A","lang":"promql","text":"up{bench=\"r%d\"}","rate":"off"}],
		"condition":{"type":"threshold","ref":"A","op":"above","value":0.5}}}`, n, n))
}

// commitRec is one line of a serve-bench commits file.
type commitRec struct {
	rule                           uuid.UUID
	tickMs, startedMs, committedMs int64
	txUs                           int64
}

// probeRec is one line of a serve-bench probes file.
type probeRec struct {
	binding    uuid.UUID
	start, end int64 // unix ns
	ok         bool
}

// lineTail reads the complete lines appended to a file since the last call.
type lineTail struct {
	path string
	off  int64
	part []byte
}

func (l *lineTail) next(t *testing.T) []string {
	t.Helper()
	f, err := os.Open(l.path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	if _, err := f.Seek(l.off, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	l.off += int64(len(b))
	b = append(l.part, b...)
	i := bytes.LastIndexByte(b, '\n')
	if i < 0 {
		l.part = b
		return nil
	}
	l.part = append([]byte(nil), b[i+1:]...)
	return strings.Split(string(b[:i]), "\n")
}

func (l *lineTail) commits(t *testing.T) []commitRec {
	t.Helper()
	var out []commitRec
	for _, s := range l.next(t) {
		f := strings.Fields(s)
		if len(f) != 5 {
			t.Fatalf("commits line %q", s)
		}
		c := commitRec{rule: uuid.MustParse(f[0])}
		for i, p := range []*int64{&c.tickMs, &c.startedMs, &c.committedMs, &c.txUs} {
			v, err := strconv.ParseInt(f[i+1], 10, 64)
			if err != nil {
				t.Fatalf("commits line %q: %v", s, err)
			}
			*p = v
		}
		out = append(out, c)
	}
	return out
}

func (l *lineTail) probes(t *testing.T) []probeRec {
	t.Helper()
	var out []probeRec
	for _, s := range l.next(t) {
		f := strings.Fields(s)
		if len(f) != 4 {
			t.Fatalf("probes line %q", s)
		}
		p := probeRec{binding: uuid.MustParse(f[0]), ok: f[3] == "1"}
		p.start, _ = strconv.ParseInt(f[1], 10, 64)
		p.end, _ = strconv.ParseInt(f[2], 10, 64)
		out = append(out, p)
	}
	return out
}

// startBench starts a serve-bench child writing its commits and probes under dir with prefix.
func (d *leaseDB) startBench(t *testing.T, dir, prefix string) (*replica, *lineTail, *lineTail) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	commits, probes := filepath.Join(dir, prefix+"-commits"), filepath.Join(dir, prefix+"-probes")
	cmd := exec.Command(exe) //nolint:gosec // this test binary, re-executed as serve
	cmd.Env = append(append(os.Environ(), d.env...), "DASH_ITEST_CHILD=serve-bench", "DASH_ITEST_CHILD_CONFIG="+d.cfg,
		"DASH_ITEST_COMMITS_FILE="+commits, "DASH_ITEST_PROBES_FILE="+probes)
	r := &replica{cmd: cmd, stderr: &lockedBuffer{}, done: make(chan error, 1)}
	cmd.Stdout = r.stderr
	cmd.Stderr = r.stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { r.done <- cmd.Wait() }()
	t.Cleanup(func() {
		_ = cmd.Process.Signal(syscall.SIGCONT)
		_ = cmd.Process.Kill()
		err := <-r.done
		r.done <- err
		if t.Failed() {
			t.Logf("replica %d output (last 8 KiB):\n%s", cmd.Process.Pid, tail(r.stderr.String(), 8<<10))
		}
	})
	return r, &lineTail{path: commits}, &lineTail{path: probes}
}

// cpuSeconds is the process's utime + stime from /proc/<pid>/stat.
func cpuSeconds(pid int) float64 {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return math.NaN()
	}
	s := string(b)
	i := strings.LastIndexByte(s, ')')
	if i < 0 {
		return math.NaN()
	}
	f := strings.Fields(s[i+1:])
	if len(f) < 13 {
		return math.NaN()
	}
	ut, _ := strconv.ParseFloat(f[11], 64)
	st, _ := strconv.ParseFloat(f[12], 64)
	return (ut + st) / 100 // USER_HZ
}

func loadavg() string {
	b, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return "?"
	}
	f := strings.Fields(string(b))
	if len(f) < 3 {
		return "?"
	}
	return strings.Join(f[:3], " ")
}

// postJSON posts body to addr's path and returns the status; safe on any goroutine.
func postJSON(c *http.Client, addr, path string, body []byte) (int, string, error) {
	resp, err := c.Post("http://"+addr+path, "application/json", bytes.NewReader(body))
	if err != nil {
		return 0, "", err
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b), nil
}

// benchSamples are phase 4's samples.
type benchSamples struct {
	mu        sync.Mutex
	renewed   []int64 // distinct job_leases.renewed_at, Unix ms
	tokens    map[int64]bool
	outboxAge []float64 // seconds
	stats     int
	failing   int
	errs      []string
}

func (s *benchSamples) err(e error) {
	s.mu.Lock()
	s.errs = append(s.errs, e.Error())
	s.mu.Unlock()
}

// sample runs f every every until ctx ends, on its own session (opened by the caller).
func sample(ctx context.Context, wg *sync.WaitGroup, sess *storetest.Session, every time.Duration, s *benchSamples, f func(*storetest.Session) error) {
	wg.Go(func() {
		tk := time.NewTicker(every)
		defer tk.Stop()
		for {
			if err := f(sess); err != nil && ctx.Err() == nil {
				s.err(err)
			}
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
			}
		}
	})
}

// groupingFigures are the report's grouping figures (#737): the open incidents and the outbox
// events after the grouper's cursor ("?" when a read failed).
func groupingFigures(sess *storetest.Session) (open, backlog string) {
	open, err := one(sess, "SELECT count(*)::text FROM incidents WHERE status = 'open'")
	if err != nil {
		open = "?"
	}
	backlog, err = one(sess, `SELECT count(*)::text FROM alert_events e JOIN incident_grouper_state g USING (org_id) WHERE e.id > g.after_id`)
	if err != nil {
		backlog = "?"
	}
	return open, backlog
}

// one is the single value of a one-row, one-column text query.
func one(sess *storetest.Session, sql string, args ...any) (string, error) {
	rows, err := sess.Rows(sql, args...)
	if err != nil {
		return "", err
	}
	if len(rows) != 1 || len(rows[0]) != 1 {
		return "", fmt.Errorf("%s: %d rows", sql, len(rows))
	}
	return rows[0][0], nil
}

// TestLeaderCapacityBench is bench:leader-capacity (#591 §4.2, §5).
func TestLeaderCapacityBench(t *testing.T) {
	if os.Getenv("DASH_BENCH") != "1" {
		t.Skip("bench:leader-capacity: set DASH_BENCH=1 (make bench-leader)")
	}
	url := os.Getenv("DASH_BENCH_PULSUS_URL")
	if raceBuild || runtime.GOMAXPROCS(0) != 8 || url == "" {
		t.Fatalf("bench:leader-capacity: reference prerequisites not met: race build %v, GOMAXPROCS %d, DASH_BENCH_PULSUS_URL %q (want no -race, 8 and the fake's URL)",
			raceBuild, runtime.GOMAXPROCS(0), url)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			if c.Name != "pg16" {
				t.Skipf("bench:leader-capacity runs on PostgreSQL 16 only; skipping %s", c.Name)
			}
			runLeaderCapacityBench(t, c, url)
		})
	}
}

func runLeaderCapacityBench(t *testing.T, c storetest.Cluster, url string) {
	loadStart := loadavg()
	// 0. The fake answers.
	hc := &http.Client{Timeout: 10 * time.Second}
	deadline := time.Now().Add(30 * time.Second)
	for {
		resp, err := hc.Get(url + "/api/v1/status/runtimeinfo") //nolint:gosec // the bench's own fake (make bench-leader)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("bench setup: the fake at %s did not answer runtimeinfo within 30 s: %v", url, err)
		}
		time.Sleep(200 * time.Millisecond)
	}

	// 1. Delivery on, the seed binding on the fake and 1,499 more.
	p := newPipelineEnv(t, c, "server:\n  listen: 127.0.0.1:0\n")
	storetest.Exec(t, p.db.SuperURL, "UPDATE tenant_bindings SET datasource_url = $1", url)
	storetest.Exec(t, p.db.SuperURL, `INSERT INTO tenant_bindings (org_id, id, slug, datasource_url)
		SELECT b.org_id, gen_random_uuid(), 'b' || lpad(g::text, 4, '0'), b.datasource_url
		FROM tenant_bindings b, generate_series(1, $1::int - 1) g`, benchBindings)
	d := &leaseDB{db: p.db, cfg: p.cfg, env: p.env, s: storetest.OpenSession(t, p.db.SuperURL)}
	if n := d.s.String("SELECT count(*)::text FROM tenant_bindings"); n != strconv.Itoa(benchBindings) {
		t.Fatalf("bench setup: %s bindings, want %d", n, benchBindings)
	}
	dir := t.TempDir()

	// 2. A, the default contact point and the benchRules rules, 16 requests at a time.
	a, aCommits, aProbes := d.startBench(t, dir, "a")
	waitLogSlow(t, a, 30*time.Second, "listening")
	addr := a.addr(t, "listening")
	cp := []byte(`{"name":"bench","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
		"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/hook"}}}]}`)
	if code, _, b := doAt(t, addr, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
		t.Fatalf("bench setup: create the contact point: %d %s", code, b)
	}
	deadline = time.Now().Add(30 * time.Second)
	for d.s.String("SELECT count(*)::text FROM members") != "1" {
		if time.Now().After(deadline) {
			t.Fatal("bench setup: A wrote no members row within 30 s")
		}
		time.Sleep(200 * time.Millisecond)
	}
	aInst := d.s.String("SELECT instance::text FROM members")
	created := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	jobs := make(chan int)
	errs := make(chan error, benchWorkers)
	var wg sync.WaitGroup
	for range benchWorkers {
		wg.Go(func() {
			for n := range jobs {
				code, b, err := postJSON(hc, addr, "/api/dash/v1/alerting/rules", benchRule(n))
				if err == nil && code != 201 {
					err = fmt.Errorf("rule %d: %d %s", n, code, b)
				}
				if err != nil {
					errs <- err
					return
				}
			}
		})
	}
	func() {
		defer close(jobs)
		for n := range benchRules {
			select {
			case jobs <- n:
			case err := <-errs:
				t.Errorf("bench setup: create rules: %v", err)
				return
			case <-ctx.Done():
				return
			}
		}
	}()
	wg.Wait()
	createErr := ctx.Err()
	cancel()
	if t.Failed() || createErr != nil {
		t.Fatalf("bench setup: %d rules not created within 5 min (%v)", benchRules, createErr)
	}
	rules := map[uuid.UUID]bool{}
	rows, err := d.s.Rows("SELECT id::text FROM alert_rules WHERE deleted_at IS NULL AND title LIKE 'bench r%'")
	if err != nil || len(rows) != benchRules {
		t.Fatalf("bench setup: %d rules (%v), want %d", len(rows), err, benchRules)
	}
	for _, r := range rows {
		rules[uuid.MustParse(r[0])] = true
	}
	t.Logf("bench: %d rules created in %v", benchRules, time.Since(created))

	// 3. Warm-up: benchInstances instances and two commits of every rule.
	var commits []commitRec
	perRule := map[uuid.UUID]int{}
	deadline = time.Now().Add(4 * time.Minute)
	for {
		for _, c := range aCommits.commits(t) {
			if rules[c.rule] {
				commits = append(commits, c)
				perRule[c.rule]++
			}
		}
		twice := 0
		for _, n := range perRule {
			if n >= 2 {
				twice++
			}
		}
		inst := d.s.String("SELECT count(*)::text FROM alert_instances")
		if twice == benchRules && inst == strconv.Itoa(benchInstances) {
			break
		}
		if time.Now().After(deadline) {
			open, backlog := groupingFigures(d.s)
			t.Fatalf("bench setup: warm-up not done within 4 min: %d rules committed twice, %s instances, incidents-open %s grouper-backlog %s",
				twice, inst, open, backlog)
		}
		time.Sleep(2 * time.Second)
	}
	_, token3 := d.lease(t)

	// 4. The window [W0, W0 + 5 min) from the next whole minute (Postgres time).
	pgNow := pgNowMs(t, d.s)
	skew := time.Now().UnixMilli() - pgNow // local − Postgres
	w0 := (pgNow/benchIv.Milliseconds() + 1) * benchIv.Milliseconds()
	w1 := w0 + benchWindow.Milliseconds()
	local := func(pgMs int64) time.Time { return time.UnixMilli(pgMs + skew) }
	time.Sleep(time.Until(local(w0)))
	cpu0 := cpuSeconds(a.cmd.Process.Pid)
	s := &benchSamples{tokens: map[int64]bool{}}
	sctx, scancel := context.WithDeadline(context.Background(), local(w1))
	var swg sync.WaitGroup
	var lastRenewed int64
	leaseS, statsS, outboxS := storetest.OpenSession(t, p.db.SuperURL), storetest.OpenSession(t, p.db.SuperURL), storetest.OpenSession(t, p.db.SuperURL)
	sample(sctx, &swg, leaseS, 200*time.Millisecond, s, func(sess *storetest.Session) error {
		rows, err := sess.Rows(`SELECT (extract(epoch FROM renewed_at) * 1000)::bigint::text, fencing::text
			FROM job_leases WHERE job_key = 'alerting/leader'`)
		if err != nil || len(rows) != 1 {
			return fmt.Errorf("lease row: %v (%d rows)", err, len(rows))
		}
		ms, _ := strconv.ParseInt(rows[0][0], 10, 64)
		tok, _ := strconv.ParseInt(rows[0][1], 10, 64)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.tokens[tok] = true
		if ms != lastRenewed {
			lastRenewed = ms
			s.renewed = append(s.renewed, ms)
		}
		return nil
	})
	sample(sctx, &swg, statsS, time.Second, s, func(sess *storetest.Session) error {
		st, err := one(sess, "SELECT coalesce(stats->'pulsusdb', '{}'::jsonb)::text FROM members WHERE instance = $1", aInst)
		if err != nil {
			return err
		}
		var m map[string]any
		_ = json.Unmarshal([]byte(st), &m)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.stats++
		if _, ok := m["failingSinceMs"]; ok {
			s.failing++
		}
		return nil
	})
	sample(sctx, &swg, outboxS, 5*time.Second, s, func(sess *storetest.Session) error {
		v, err := one(sess, `SELECT coalesce(extract(epoch FROM now() - min(created_at)), 0)::float8::text
			FROM alert_events WHERE consumed_at IS NULL`)
		if err != nil {
			return err
		}
		age, _ := strconv.ParseFloat(v, 64)
		s.mu.Lock()
		s.outboxAge = append(s.outboxAge, age)
		s.mu.Unlock()
		return nil
	})
	var probes []probeRec
	for time.Now().Before(local(w1)) {
		for _, c := range aCommits.commits(t) {
			if rules[c.rule] {
				commits = append(commits, c)
			}
		}
		probes = append(probes, aProbes.probes(t)...)
		time.Sleep(5 * time.Second)
	}
	swg.Wait()
	scancel()
	cpuWindow := cpuSeconds(a.cmd.Process.Pid) - cpu0
	// Every tick of the window committed (or 70 s after its end).
	inWindow := func() []commitRec {
		var out []commitRec
		for _, c := range commits {
			if c.tickMs >= w0 && c.tickMs < w1 {
				out = append(out, c)
			}
		}
		return out
	}
	deadline = local(w1).Add(70 * time.Second)
	for len(inWindow()) < benchRules*int(benchWindow/benchIv) && time.Now().Before(deadline) {
		time.Sleep(time.Second)
		for _, c := range aCommits.commits(t) {
			if rules[c.rule] {
				commits = append(commits, c)
			}
		}
	}
	// Probe starts until every binding has one after the window, or w1 + 2 × 15 s (r2 #1).
	startsOf := func() map[uuid.UUID][]int64 {
		m := map[uuid.UUID][]int64{}
		for _, pr := range probes {
			m[pr.binding] = append(m[pr.binding], pr.start)
		}
		return m
	}
	for {
		probes = append(probes, aProbes.probes(t)...)
		if probesCollected(startsOf(), benchBindings, local(w1).UnixNano(), time.Now().UnixNano()) {
			break
		}
		time.Sleep(time.Second)
	}
	win := inWindow()

	// 5. Takeover: B, its full cache refresh, then SIGTERM A.
	b, bCommits, _ := d.startBench(t, dir, "b")
	deadline = time.Now().Add(30 * time.Second)
	for d.s.String("SELECT count(*)::text FROM members") != "2" {
		if time.Now().After(deadline) {
			t.Fatal("bench setup: B wrote no members row within 30 s")
		}
		time.Sleep(200 * time.Millisecond)
	}
	time.Sleep(60 * time.Second)
	_, token5 := d.lease(t)
	a.signal(t, syscall.SIGTERM)
	waitLogSlow(t, b, 2*time.Minute, "alerting_leadership", `"reason":"acquired"`)
	acquired, _ := strconv.ParseInt(d.s.String("SELECT (extract(epoch FROM acquired_at) * 1000)::bigint::text FROM job_leases WHERE job_key = 'alerting/leader'"), 10, 64)
	var bFirst *commitRec
	deadline = time.Now().Add(2 * time.Minute)
	for bFirst == nil {
		for _, c := range bCommits.commits(t) {
			if rules[c.rule] && (bFirst == nil || c.startedMs < bFirst.startedMs) {
				bFirst = &c
			}
		}
		if bFirst == nil {
			if time.Now().After(deadline) {
				t.Fatal("bench setup: B committed nothing within 2 min of A's SIGTERM")
			}
			time.Sleep(time.Second)
		}
	}
	// One full interval after the acquisition, the missed ticks across the takeover.
	time.Sleep(time.Until(local(acquired).Add(benchIv + 10*time.Second)))
	_ = a.exitCode(t, 30*time.Second)
	loadEnd := loadavg()

	// 6. The figures and the budgets.
	var misses []string
	miss := func(f string, args ...any) { misses = append(misses, fmt.Sprintf(f, args...)) }
	perTick := map[uuid.UUID]map[int64]int{}
	lags := make([]float64, 0, len(win))
	txs := make([]float64, 0, len(win))
	for _, c := range win {
		if perTick[c.rule] == nil {
			perTick[c.rule] = map[int64]int{}
		}
		perTick[c.rule][c.tickMs]++
		lags = append(lags, float64(c.committedMs-c.tickMs)/1000)
		txs = append(txs, float64(c.txUs)/1000)
	}
	ticksOK := len(perTick) == benchRules
	for _, m := range perTick {
		if len(m) != int(benchWindow/benchIv) {
			ticksOK = false
		}
		for _, n := range m {
			if n != 1 {
				ticksOK = false
			}
		}
	}
	if want := benchRules * int(benchWindow/benchIv); len(win) != want || !ticksOK {
		miss("(a) commits %d (each rule once per tick: %v) != %d", len(win), ticksOK, want)
	}
	lag99, tx99 := p99(lags), p99(txs)
	if lag99 >= 10 {
		miss("(b) tick lag p99 %.2f s >= 10 s", lag99)
	}
	if tx99 >= 500 {
		miss("(c) txDur p99 %.1f ms >= 500 ms", tx99)
	}
	hours := `hour >= date_trunc('hour', to_timestamp($1::float8 / 1000)) AND hour <= date_trunc('hour', to_timestamp($2::float8 / 1000))`
	me := d.s.String("SELECT coalesce(sum(missed), 0)::text || ' ' || coalesce(sum(errors), 0)::text FROM rule_eval_stats WHERE "+hours, float64(w0), float64(w1))
	if me != "0 0" {
		miss("(d) missed, errors %s > 0 0", me)
	}
	trans, _ := strconv.ParseInt(d.s.String(`SELECT count(*)::text FROM alert_transitions WHERE kind = 'state'
		AND at >= to_timestamp($1::float8 / 1000) AND at < to_timestamp($2::float8 / 1000)`, float64(w0), float64(w1)), 10, 64)
	transPct := 100 * float64(trans) / float64(int(benchWindow/benchIv)) / benchInstances
	if transPct < 1.5 || transPct > 2.5 {
		miss("(e) transitions per tick %.2f %% outside [1.5 %%, 2.5 %%]", transPct)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.errs) > 0 {
		t.Fatalf("bench setup: sampler errors: %v", s.errs)
	}
	if len(s.tokens) != 1 || !s.tokens[token3] || token5 != token3 {
		miss("(f) tokens %v (phase 3 %d, phase 5 %d) changed", s.tokens, token3, token5)
	}
	renewGap := renewalGap(s.renewed, w1)
	if renewGap > 7000 {
		miss("(f) renewed_at gap or last-renewal age at the window end %d ms > 7000 ms", renewGap)
	}
	outboxMax := slices.Max(append([]float64{0}, s.outboxAge...))
	if outboxMax > 60 {
		miss("(g) oldest unconsumed outbox age %.1f s > 60 s", outboxMax)
	}
	if n := d.s.String("SELECT count(*)::text FROM pipeline_alerts WHERE kind IN ('outbox_stalled', 'dispatch_stalled')"); n != "0" {
		miss("(g) outbox_stalled or dispatch_stalled rows %s > 0", n)
	}
	// Every start of every binding: the window's coverage needs the starts beyond its boundaries.
	byBinding := startsOf()
	notOK := 0
	for _, pr := range probes {
		if !pr.ok && pr.start >= local(w0).UnixNano() && pr.start < local(w1).UnixNano() {
			notOK++
		}
	}
	pw := analyseProbes(byBinding, local(w0).UnixNano(), local(w1).UnixNano())
	maxGap, jitter99 := pw.MaxGap, pw.Jitter99
	if pw.Bindings != benchBindings || pw.Short != 0 {
		miss("(h) bindings covered %d (short %d) != %d", pw.Bindings, pw.Short, benchBindings)
	}
	if maxGap > 2*probeEvery.Seconds() {
		miss("(h) probe gap %.2f s > 30 s", maxGap)
	}
	if jitter99 > 1 {
		miss("(h) probe |gap − 15 s| p99 %.3f s > 1 s", jitter99)
	}
	if notOK > 0 {
		miss("(h) failed probes %d > 0", notOK)
	}
	if s.failing > 0 || s.stats == 0 {
		miss("(i) failingSinceMs samples %d of %d > 0", s.failing, s.stats)
	}
	if n := a.logged("alerting_probe_over_capacity"); n > 0 {
		miss("(i) alerting_probe_over_capacity lines %d > 0", n)
	}
	bStart := float64(bFirst.startedMs-acquired) / 1000
	if bStart > 10 {
		miss("(j) B's first commit started %.2f s > 10 s after its acquisition", bStart)
	}
	if n := b.logged("alerting_load_failed"); n > 0 {
		miss("(j) alerting_load_failed lines on B %d > 0", n)
	}
	if m := d.s.String("SELECT coalesce(sum(missed), 0)::text FROM rule_eval_stats WHERE hour >= date_trunc('hour', to_timestamp($1::float8 / 1000))", float64(w0)); m != "0" {
		miss("(j) missed across the takeover %s > 0", m)
	}
	incOpen, backlog := groupingFigures(d.s)
	t.Logf("bench:leader-capacity rules %d instances %d bindings %d window %s commits %d tick-lag-p99 %.2fs tx-p99 %.1fms missed/errors %s "+
		"transitions/tick %.2f%% token %d renew-gap-max %dms outbox-age-max %.1fs probes %d bindings-probed %d probe-gap-max %.2fs "+
		"probe-jitter-p99 %.3fs probes-failed %d failing-samples %d/%d takeover-first-commit %.2fs leader-cpu %.1fs (%.2f cores) "+
		"incidents-open %s grouper-backlog %s GOMAXPROCS %d NumCPU %d loadavg-start %q loadavg-end %q",
		benchRules, benchInstances, benchBindings, time.UnixMilli(w0).UTC().Format(time.RFC3339), len(win), lag99, tx99, me,
		transPct, token3, renewGap, outboxMax, len(probes), len(byBinding), maxGap, jitter99, notOK, s.failing, s.stats, bStart,
		cpuWindow, cpuWindow/benchWindow.Seconds(), incOpen, backlog, runtime.GOMAXPROCS(0), runtime.NumCPU(), loadStart, loadEnd)
	for _, m := range misses {
		t.Errorf(benchMiss, m)
	}
}
