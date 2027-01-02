//go:build itest

package auditlog

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/otlplogs"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// copyEnv is a log and a source that takes its copy.
type copyEnv struct {
	*gatherEnv
	src *pulsusfake.Logs
	url string
	pol redact.Loader
	// answer is what the source says for now, nil that it takes all.
	answer atomic.Pointer[pulsusfake.LogsAnswer]
}

// said is a log that is read while it is written.
type saidLog struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *saidLog) Write(b []byte) (int, error) { l.mu.Lock(); defer l.mu.Unlock(); return l.b.Write(b) }
func (l *saidLog) count(s string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Count(l.b.String(), s)
}

type copying struct {
	*Copier
	log  *saidLog
	stop func()
}

func copyClusters(t *testing.T, f func(t *testing.T, e *copyEnv)) {
	gatherClusters(t, func(t *testing.T, g *gatherEnv) {
		e := &copyEnv{gatherEnv: g}
		e.src = &pulsusfake.Logs{Answer: func(_ int, _ []pulsusfake.LogLine) pulsusfake.LogsAnswer {
			if a := e.answer.Load(); a != nil {
				return *a
			}
			return pulsusfake.LogsAnswer{}
		}}
		srv := httptest.NewServer(e.src)
		t.Cleanup(srv.Close)
		e.url = srv.URL
		f(t, e)
	})
}

// copier is a server that copies, quicker than a real one.
func (e *copyEnv) copier(maxAge time.Duration, more ...func(*copyLimits)) *copying {
	e.t.Helper()
	to, err := otlplogs.New(otlplogs.Options{URL: e.url, Tenant: "main", Service: "pulsus-dash-audit"})
	if err != nil {
		e.t.Fatal(err)
	}
	out := &copying{log: &saidLog{}}
	if out.Copier, err = New(e.db, e.pol).Copier(e.org, to, maxAge, slog.New(slog.NewTextHandler(out.log, nil)), prometheus.NewRegistry()); err != nil {
		e.t.Fatal(err)
	}
	p := &out.part
	p.every, p.pace, p.again, p.send, p.stop = 20*time.Millisecond, 5*time.Millisecond, 50*time.Millisecond, 200*time.Millisecond, 100*time.Millisecond
	for _, fn := range more {
		fn(p)
	}
	ctx, cancel := context.WithCancel(store.WithSystem(context.Background()))
	done := make(chan struct{})
	go func() { defer close(done); out.Run(ctx) }()
	out.stop = sync.OnceFunc(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			e.t.Error("the copy doesn't stop")
		}
	})
	e.t.Cleanup(out.stop)
	e.until("the copy has begun", func() bool {
		return storetest.QueryInt(e.t, e.tdb.SuperURL, "SELECT count(*) FROM audit_export_cursors") == 1
	})
	return out
}

func (e *copyEnv) until(what string, ok func() bool) {
	e.t.Helper()
	for end := time.Now().Add(60 * time.Second); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			e.t.Fatalf("still not: %s; the cursor is %s", what, e.cursor("to_jsonb(audit_export_cursors)"))
		}
	}
}

// many writes n entries from a time on, without a chain, as the copy doesn't look at it.
func (e *copyEnv) many(n int, from time.Time, step time.Duration) {
	e.t.Helper()
	storetest.Exec(e.t, e.tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash)
		SELECT $1, 13, $3::timestamptz + i * $4::bigint * interval '1 microsecond', gen_random_uuid(), 'local', 'test', sha256(i::text::bytea) FROM generate_series(0, $2::int - 1) i`, uuid.UUID(e.org), n, from, step.Microseconds())
}

type gotLine struct {
	ID string    `json:"id"`
	At time.Time `json:"at"`
}

// got is the lines that the source has, and how often each.
func (e *copyEnv) got() (out []gotLine, times map[string]int) {
	e.t.Helper()
	times = map[string]int{}
	for _, l := range e.src.Lines() {
		var c gotLine
		if err := json.Unmarshal([]byte(l.Body), &c); err != nil || len(l.Resource) != 1 || l.Resource["service.name"] != "pulsus-dash-audit" {
			e.t.Fatalf("%v: %+v", err, l)
		}
		out = append(out, c)
		times[c.ID]++
	}
	return out, times
}

func (e *copyEnv) has(n int) func() bool { return func() bool { return len(e.src.Lines()) >= n } }
func (e *copyEnv) cursor(what string) string {
	e.t.Helper()
	return storetest.QueryString(e.t, e.tdb.SuperURL, "SELECT coalesce(("+what+")::text, '') FROM audit_export_cursors")
}
func (e *copyEnv) says(a *pulsusfake.LogsAnswer) { e.answer.Store(a) }
func (c *copying) did(v *prometheus.CounterVec, result string) int {
	return int(testutil.ToFloat64(v.WithLabelValues(result)))
}

// itest:audit-copy-order (ENT-019): ten write at once and three servers copy: every entry comes once, in the order of the log.
func TestAuditCopyOrderAndMark(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		e.write(0, time.Now().Add(-time.Hour)) // before the copy began: never sent
		var all []*copying
		for range 3 {
			all = append(all, e.copier(time.Hour, func(p *copyLimits) { p.entries = 90 }))
		}
		var wg sync.WaitGroup
		for range 10 {
			wg.Go(func() {
				for n := range 200 {
					e.write(n, time.Now())
				}
			})
		}
		wg.Wait()
		e.until("all lines", e.has(2000))
		lines, times := e.got()
		if len(lines) != 2000 || len(times) != 2000 || !slices.IsSortedFunc(lines, func(a, b gotLine) int { return a.At.Compare(b.At) }) {
			t.Errorf("%d lines of %d entries, in order: %v", len(lines), len(times), slices.IsSortedFunc(lines, func(a, b gotLine) int { return a.At.Compare(b.At) }))
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_export_cursors c JOIN audit_chain_heads h ON h.last_at = c.last_at AND h.last_id = c.last_id"); n != 1 {
			t.Error("the mark isn't at the head")
		}
		e.until("all is counted", func() bool {
			return all[0].did(all[0].entries, "sent")+all[1].did(all[1].entries, "sent")+all[2].did(all[2].entries, "sent") == 2000
		})
		// A server that lost the claim while it sent sends no more, and the other one sends the same again.
		all[0].stop()
		all[1].stop()
		all[2].stop()
		e.says(&pulsusfake.LogsAnswer{Hang: true})
		slow := e.copier(time.Hour, func(p *copyLimits) { p.claim, p.send = 50*time.Millisecond, 2*time.Second })
		e.write(0, time.Now())
		e.until("the slow one sends", func() bool { return e.cursor("claim") != "" })
		time.Sleep(60 * time.Millisecond)
		e.says(nil)
		other := e.copier(time.Hour)
		e.until("the other one has sent it", e.has(2001))
		mark := e.cursor("last_at")
		e.until("the slow one gives up", func() bool { return slow.did(slow.requests, "unavailable") == 1 })
		if lines, _ := e.got(); len(lines) != 2001 || e.cursor("last_at") != mark || e.cursor("failures") != "0" || other.did(other.entries, "sent") != 1 {
			t.Errorf("%d lines; the mark was %s and is %s, with %s failures", len(lines), mark, e.cursor("last_at"), e.cursor("failures"))
		}
	})
}

// itest:audit-copy-catches-up: what waits while the source is away, busy or silent arrives once it is back, and after a failure no server asks before its time.
func TestAuditCopyCatchesUp(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		a, b := e.copier(time.Hour), e.copier(time.Hour)
		sent := 0
		for _, bad := range []pulsusfake.LogsAnswer{{Status: 503}, {Hang: true}, {Status: 429}, {Status: 401}, {Status: 400}} {
			retry := bad.Status == 401 || bad.Status == 400
			e.says(&bad)
			asked := len(e.src.Heads())
			e.many(1000, time.Now(), time.Microsecond)
			sent += 1000
			e.until("a failure", func() bool { return e.cursor("failures") > "0" })
			if bad.Status == 401 { // for minutes, and the other server too
				time.Sleep(300 * time.Millisecond)
				if n := len(e.src.Heads()) - asked; n != 1 {
					t.Errorf("%d requests after a 401", n)
				}
				if left := e.cursor("retry_at > now() + interval '4 minutes'"); left != "true" {
					t.Error("after a 401 it doesn't wait 5 minutes")
				}
			} else {
				e.until("more failures", func() bool { return e.cursor("failures") >= "3" })
			}
			if len(e.src.Lines()) != sent-1000 {
				t.Errorf("%+v: %d lines", bad, len(e.src.Lines()))
			}
			e.says(nil)
			if retry {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_export_cursors SET retry_at = now()")
			}
			e.until(fmt.Sprintf("all after %+v", bad), e.has(sent))
			if e.cursor("failures || coalesce(failing_since::text, '') || coalesce(last_error, '')") != "0" {
				t.Errorf("after %+v: %s", bad, e.cursor("failures || last_error"))
			}
		}
		if lines, times := e.got(); len(lines) != sent || len(times) != sent {
			t.Errorf("%d lines of %d entries, want %d", len(lines), len(times), sent)
		}
		for _, r := range []string{"unavailable", "misconfigured", "refused", "taken"} {
			if a.did(a.requests, r)+b.did(b.requests, r) == 0 {
				t.Errorf("no request counts as %s", r)
			}
		}
		if n := a.log.count("audit_copy_waits") + b.log.count("audit_copy_waits"); n < 1 || n > 2 || a.log.count("127.0.0.1")+b.log.count("127.0.0.1") > 0 {
			t.Errorf("waiting was said %d times by two servers, or with the address", n)
		}
		// As long as the source asks for.
		e.says(&pulsusfake.LogsAnswer{Status: 503, RetryAfter: "600"})
		e.write(0, time.Now())
		e.until("a failure", func() bool { return e.cursor("failures") == "1" })
		if e.cursor("retry_at BETWEEN now() + interval '9 minutes' AND now() + interval '10 minutes'") != "true" {
			t.Errorf("Retry-After of 10 minutes: until %s", e.cursor("retry_at"))
		}
	})
}

// itest:audit-copy-max-age: what the source would drop in silence isn't sent; it is skipped in one step, counted and said.
func TestAuditCopyMaxAge(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		if time.Now().UTC().Day() < 10 {
			storetest.CreateLeaf(t, e.tdb.OwnerURL, -1)
		}
		first := e.copier(time.Hour)
		first.stop()
		old, now := time.Now().UTC().Truncate(time.Microsecond).Add(-8*24*time.Hour), time.Now().UTC().Truncate(time.Microsecond).Add(-time.Minute)
		e.many(200_000, old, time.Microsecond)
		e.many(100, now, time.Microsecond)
		storetest.Exec(t, e.tdb.SuperURL, "ANALYZE audit_events")
		c := e.copier(7 * 24 * time.Hour)
		e.until("the new ones", e.has(100))
		if lines, _ := e.got(); len(lines) != 100 || !lines[0].At.Equal(now) {
			t.Errorf("%d lines from %v", len(lines), lines[0].At)
		}
		if got := e.cursor("skipped"); got != "100000" || c.did(c.entries, "skipped") != 100_000 {
			t.Errorf("skipped: %s, counted %d", got, c.did(c.entries, "skipped"))
		}
		if c.log.count("audit_copy_skipped") != 1 || c.log.count("why=max_age") != 1 || c.log.count(old.Format("2006-01-02T15:04:05.000Z")) != 1 {
			t.Errorf("said: %s", c.log.b.String())
		}
		c.stop()

		// A count that takes too long keeps nothing back, and there is a trace of it where an alarm looks.
		e.many(200_000, old.Add(24*time.Hour+30*time.Minute), time.Microsecond)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_export_cursors SET last_at = $1, last_id = gen_random_uuid()", old.Add(time.Hour))
		c = e.copier(6*24*time.Hour, func(p *copyLimits) { p.count = time.Millisecond })
		e.until("they are skipped", func() bool { return e.cursor("skipped") == "100001" })
		e.until("it is said", func() bool { return c.log.count("or_more=true") == 1 })
		if c.did(c.entries, "skipped") != 1 {
			t.Errorf("counted %d", c.did(c.entries, "skipped"))
		}
	})
}

// itest:audit-copy-withheld: what a line of a silence can't have now, whatever the reason, it could never have later. So it waits.
func TestAuditCopyWithheld(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		e.pol, _ = redact.NewLoader(redact.LoaderOptions{})
		c := e.copier(time.Hour)
		var at time.Time
		if err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
			ev, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "silence.create", ResourceKind: "silence", ResourceID: "s", Diff: []byte(`{"scope": {"of a newer release": []}}`)})
			at = ev.At
			return err
		}); err != nil {
			t.Fatal(err)
		}
		e.until("it waits", func() bool { return e.cursor("failures") >= "2" })
		if c.did(c.requests, "failed") < 2 || len(e.src.Heads()) != 0 || e.cursor("skipped") != "0" {
			t.Errorf("%d failed, %d requests, %s skipped", c.did(c.requests, "failed"), len(e.src.Heads()), e.cursor("skipped"))
		}
		if id := strconv.FormatInt(at.UnixMicro(), 10); c.log.count(id) != 1 || !strings.Contains(e.cursor("last_error"), id) {
			t.Errorf("which entry it is isn't said: %s; %s", e.cursor("last_error"), c.log.b.String())
		}
	})
}

// itest:audit-copy-clock: entries from a clock that is ahead have a time at which the rules look, in their order, and their own beside it; so has the first entry of a log from a clock that is behind.
func TestAuditCopyClock(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		for k := 1; k <= 2; k++ {
			if storetest.QueryInt(t, e.tdb.SuperURL, "SELECT (to_regclass($1::text) IS NULL)::int", func() string { n, _, _ := storetest.Leaf(k); return "public." + n }()) == 1 {
				storetest.CreateLeaf(t, e.tdb.OwnerURL, k)
			}
		}
		c := e.copier(time.Hour)
		behind := e.write(0, time.Now().Add(-time.Minute))
		e.until("the first entry", e.has(1))
		e.says(&pulsusfake.LogsAnswer{Status: 503})
		ahead := e.write(0, time.Now().Add(30*24*time.Hour))
		for range 9 { // from a good clock, but never below the one before
			e.write(0, time.Now())
		}
		e.says(nil)
		e.until("those ahead", e.has(11))
		lines, last := e.src.Lines(), time.Now().Add(-time.Minute)
		if !lines[0].At.Equal(behind) {
			t.Errorf("the first line is of %v, want %v", lines[0].At, behind)
		}
		got, _ := e.got()
		for i, l := range lines[1:] {
			if !l.At.After(last) || l.At.After(time.Now().Add(time.Minute)) || !got[i+1].At.Equal(ahead.Add(time.Duration(i)*time.Microsecond)) {
				t.Errorf("line %d is of %v after %v, and says %v", i, l.At, last, got[i+1].At)
			}
			last = l.At
		}
		if n := c.log.count("audit_copy_clock"); n != 1 {
			t.Errorf("said %d times", n)
		}
	})
}

// brokenPolicy can't be read.
type brokenPolicy struct{ err error }

func (b brokenPolicy) PolicyFor(context.Context, core.OrgID, redact.Source) (redact.Policy, error) {
	return nil, b.err
}

// itest:audit-copy-behind: how far the copy is behind is of what waits now: seconds after a quiet week, and growing as long as nothing can be sent, whatever the clocks.
func TestAuditCopyBehind(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		if time.Now().UTC().Day() < 10 {
			storetest.CreateLeaf(t, e.tdb.OwnerURL, -1)
		}
		e.says(&pulsusfake.LogsAnswer{Status: 503})
		failing := func(c *copying) {
			t.Helper()
			e.until("a failure", func() bool { return e.cursor("failures") > "0" && c.behindNow() > 0 })
		}
		grows := func(what string, c *copying) {
			t.Helper()
			failing(c)
			a := c.behindNow()
			time.Sleep(300 * time.Millisecond)
			if b := c.behindNow(); b < a+200*time.Millisecond || b > time.Minute {
				t.Errorf("%s: %v behind, and 0.3 s later %v", what, a, b)
			}
		}
		back := func() {
			e.says(nil)
			n := len(e.src.Lines())
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_export_cursors SET retry_at = now()")
			e.until("it is sent", e.has(n+1))
			e.until("nothing waits", func() bool { return e.cursor("last_at = (SELECT max(at) FROM audit_events)") == "true" })
		}

		e.write(0, time.Now().Add(-7*24*time.Hour+time.Hour))
		c := e.copier(7 * 24 * time.Hour)
		if b := c.behindNow(); b != 0 {
			t.Errorf("with nothing to send %v behind", b)
		}
		e.write(0, time.Now())
		stop := make(chan struct{})
		var wg sync.WaitGroup
		wg.Go(func() {
			for {
				select {
				case <-stop:
					return
				case <-time.After(20 * time.Millisecond):
					e.write(0, time.Now())
				}
			}
		})
		grows("a steady stream after a quiet week", c)
		close(stop)
		wg.Wait()
		back()
		e.until("it isn't behind", func() bool { return c.behindNow() == 0 })

		e.says(&pulsusfake.LogsAnswer{Status: 503})
		e.write(0, time.Now().Add(10*time.Second)) // as little as will do
		grows("an entry from a clock that is ahead", c)
		back()
		c.stop()

		// Without the policy that masks them they can't be told.
		for _, err := range []error{redact.ErrPolicy, errors.New("made up")} {
			e.pol = brokenPolicy{err}
			c = e.copier(7 * 24 * time.Hour)
			if err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				_, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "silence.end", ResourceKind: "silence", ResourceID: "s"})
				return err
			}); err != nil {
				t.Fatal(err)
			}
			asked := len(e.src.Heads())
			grows("an entry that can't be read", c)
			if c.did(c.requests, "failed") == 0 || len(e.src.Heads()) != asked || e.cursor("skipped") != "0" {
				t.Errorf("%d failed, %d requests, %s skipped", c.did(c.requests, "failed"), len(e.src.Heads())-asked, e.cursor("skipped"))
			}
			c.stop()
			e.pol, _ = redact.NewLoader(redact.LoaderOptions{})
			c = e.copier(7 * 24 * time.Hour)
			back()
			c.stop()
		}

		// What failed is skipped as too old: the next entry begins anew.
		e.until("the clock that was ahead is reached", func() bool { return e.cursor("last_at < now()") == "true" })
		e.says(&pulsusfake.LogsAnswer{Status: 503})
		c = e.copier(7 * 24 * time.Hour)
		e.write(0, time.Now())
		failing(c)
		c.stop()
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_export_cursors SET failing_since = now() - interval '8 days', failures = 40, retry_at = now() + interval '1 second'")
		time.Sleep(time.Second)
		c = e.copier(500 * time.Millisecond)
		e.until("it is skipped", func() bool { return e.cursor("skipped") == "1" })
		e.until("nothing waits", func() bool { return e.cursor("failures") == "0" })
		if e.cursor("failing_since") != "" || e.cursor("retry_at") != "" {
			t.Errorf("failing since %s, until %s", e.cursor("failing_since"), e.cursor("retry_at"))
		}
		c.stop()
		c = e.copier(7 * 24 * time.Hour)
		e.write(0, time.Now())
		grows("an entry after one that was skipped", c)

		// While nobody can read how far it is, it may be as far behind as that lasts.
		back()
		storetest.Exec(t, e.tdb.SuperURL, "REVOKE SELECT ON audit_export_cursors FROM pulsus_app")
		e.until("it may be behind", func() bool { return c.behindNow() > 300*time.Millisecond })
	})
}

// itest:audit-copy-partly: lines that the source doesn't take of a request that it took are skipped, and the others never sent again. A request that is too large is halved, and nothing else loses a line.
func TestAuditCopyPartly(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		first := e.copier(time.Hour)
		first.stop()
		e.many(500, time.Now(), time.Microsecond)
		var sizes []int
		var mu sync.Mutex
		var answer func(n int) pulsusfake.LogsAnswer
		e.src.Answer = func(_ int, lines []pulsusfake.LogLine) pulsusfake.LogsAnswer {
			mu.Lock()
			defer mu.Unlock()
			sizes = append(sizes, len(lines))
			return answer(len(lines))
		}
		next := func(fn func(n int) pulsusfake.LogsAnswer) {
			mu.Lock()
			defer mu.Unlock()
			sizes, answer = nil, fn
		}
		asked := func() []int { mu.Lock(); defer mu.Unlock(); return slices.Clone(sizes) }
		next(func(int) pulsusfake.LogsAnswer { return pulsusfake.LogsAnswer{Rejected: 3} })
		c := e.copier(time.Hour)
		e.until("the lines", func() bool { return e.cursor("skipped") == "3" })
		time.Sleep(200 * time.Millisecond)
		if lines, times := e.got(); len(lines) != 497 || len(times) != 497 || !slices.Equal(asked(), []int{500}) || c.did(c.entries, "sent") != 497 || c.did(c.entries, "skipped") != 3 || c.did(c.requests, "partly") != 1 || c.log.count("why=refused") != 1 {
			t.Errorf("%d lines of %d entries by requests of %v: %s", len(lines), len(times), asked(), c.log.b.String())
		}

		next(func(n int) pulsusfake.LogsAnswer {
			if n > 130 {
				return pulsusfake.LogsAnswer{Status: 413}
			}
			return pulsusfake.LogsAnswer{}
		})
		e.many(500, time.Now(), time.Microsecond)
		e.until("those of a batch that is too large", e.has(997))
		if lines, times := e.got(); len(lines) != 997 || len(times) != 997 || !slices.Equal(asked(), []int{500, 250, 125, 250, 125, 250, 125, 125}) || e.cursor("failures") != "0" {
			t.Errorf("%d lines of %d entries by requests of %v", len(lines), len(times), asked())
		}

		// Once the source takes more again, so does the copy.
		for i, limit := range []int{1, 500} {
			next(func(n int) pulsusfake.LogsAnswer {
				if n > limit {
					return pulsusfake.LogsAnswer{Status: 413}
				}
				return pulsusfake.LogsAnswer{}
			})
			if i == 0 {
				e.many(1000, time.Now(), time.Microsecond)
				e.until("some, one by one", e.has(1000))
			}
		}
		e.until("the rest", e.has(1997))
		if n := len(asked()); n > 20 {
			t.Errorf("%d requests for the rest: %v", n, asked())
		}

		// Of one line alone, and of all of them, nothing can be said but that the source won't have them: they wait.
		for _, a := range []pulsusfake.LogsAnswer{{Status: 413}, {Rejected: 4}} {
			next(func(n int) pulsusfake.LogsAnswer {
				return pulsusfake.LogsAnswer{Status: a.Status, Rejected: min(a.Rejected, n)}
			})
			e.many(4, time.Now(), time.Microsecond)
			lines := len(e.src.Lines())
			e.until("it waits", func() bool { return e.cursor("failures") >= "2" })
			if e.cursor("skipped") != "3" || len(e.src.Lines()) != lines {
				t.Errorf("%+v: %s skipped", a, e.cursor("skipped"))
			}
			next(func(int) pulsusfake.LogsAnswer { return pulsusfake.LogsAnswer{} })
			e.until("they are sent", e.has(lines+4))
		}
	})
}

// itest:audit-copy-slows-nobody: while the source never answers no transaction of the copy is open, no lock is held, and changes are written as ever.
func TestAuditCopySlowsNobody(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		e.says(&pulsusfake.LogsAnswer{Hang: true})
		c := e.copier(time.Hour, func(p *copyLimits) { p.send = time.Hour })
		e.write(0, time.Now())
		e.until("it sends", func() bool { return len(e.src.Heads()) == 1 })
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL AND backend_type = 'client backend'"); n != 0 {
			t.Errorf("%d transactions are open", n)
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND pid <> pg_backend_pid()"); n != 0 {
			t.Errorf("%d locks are held", n)
		}
		for n := range 500 {
			begin := time.Now()
			e.write(n, time.Now())
			if took := time.Since(begin); took > 2*time.Second {
				t.Errorf("a change took %v", took)
			}
		}
		if len(e.src.Heads()) != 1 {
			t.Errorf("%d requests", len(e.src.Heads()))
		}
		begin := time.Now()
		if c.stop(); time.Since(begin) > 2*time.Second {
			t.Errorf("the copy held the server's end up for %v", time.Since(begin))
		}
	})
}

// itest:audit-copy-poison (ENT-019): a line that the source refuses, whatever the answer, is found by halves and skipped once one after it is taken; until then it waits, and so do all of them if none is
// taken. Nothing else is lost, and nothing comes twice.
func TestAuditCopyPoison(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		first := e.copier(time.Hour)
		first.stop()
		var mu sync.Mutex
		bad, all, status := map[string]bool{}, false, pulsusfake.LogsAnswer{}
		e.src.Answer = func(_ int, lines []pulsusfake.LogLine) pulsusfake.LogsAnswer {
			mu.Lock()
			defer mu.Unlock()
			for _, l := range lines {
				var c gotLine
				if json.Unmarshal([]byte(l.Body), &c) == nil && (all || bad[c.ID]) {
					a := status
					if a.Status == 0 {
						a.Rejected = len(lines)
					}
					return a
				}
			}
			return pulsusfake.LogsAnswer{}
		}
		refuse := func(a pulsusfake.LogsAnswer, every bool, ids ...string) {
			mu.Lock()
			defer mu.Unlock()
			status, all = a, every
			for _, x := range ids {
				bad[x] = true
			}
		}
		id := func(at time.Time, i int) string { return strconv.FormatInt(at.UnixMicro()+int64(i), 10) }
		now := func() time.Time { return time.Now().UTC().Truncate(time.Microsecond) }
		skipped, sent := 0, 0
		holds := func(ids ...string) {
			t.Helper()
			lines, times := e.got()
			if len(lines) != sent || len(times) != sent || e.cursor("skipped") != strconv.Itoa(skipped) {
				t.Errorf("%d lines of %d entries and %s skipped, want %d and %d", len(lines), len(times), e.cursor("skipped"), sent, skipped)
			}
			for _, x := range ids {
				if times[x] != 0 {
					t.Errorf("%s was taken", x)
				}
			}
		}
		for i, a := range []pulsusfake.LogsAnswer{{Status: 400}, {Status: 422}, {Status: 413}, {}} {
			at := now()
			refuse(a, false, id(at, 0), id(at, 299), id(at, 300))
			e.many(500, at, time.Microsecond)
			c := e.copier(time.Hour)
			skipped, sent = skipped+3, sent+497
			e.until("all others", e.has(sent))
			e.until("the mark is at the end", func() bool { return e.cursor("last_at = (SELECT max(at) FROM audit_events)") == "true" })
			holds(id(at, 0), id(at, 299), id(at, 300))
			if c.did(c.entries, "skipped") != 3 || c.did(c.entries, "sent") != 497 || c.log.count("why=refused") != 2 || c.log.count(id(at, 299)) != 1 || c.log.count(id(at, 300)) != 1 || e.cursor("failures") != "0" {
				t.Errorf("case %d: %s", i, c.log.b.String())
			}
			c.stop()
		}

		// The newest one waits, until there is one after it that is taken.
		e.copier(time.Hour)
		at := now()
		refuse(pulsusfake.LogsAnswer{Status: 400}, false, id(at, 1))
		e.many(2, at, time.Microsecond)
		sent++
		e.until("it waits", func() bool { return e.cursor("failures") >= "2" })
		holds(id(at, 1))
		e.many(1, now(), 0)
		skipped, sent = skipped+1, sent+1
		e.until("the next one", e.has(sent))
		e.until("it is noted", func() bool { return e.cursor("failures") == "0" })
		holds(id(at, 1))

		// All of them: then it is the source, or what is in front of it.
		refuse(pulsusfake.LogsAnswer{Status: 400}, true)
		asked := len(e.src.Heads())
		e.many(20, now(), time.Microsecond)
		e.until("they wait", func() bool { return e.cursor("failures") == "1" })
		if n := len(e.src.Heads()) - asked; n > 5+10 {
			t.Errorf("%d requests for 20 entries that are refused", n)
		}
		e.until("they wait on", func() bool { return e.cursor("failures") >= "2" })
		holds()
		refuse(pulsusfake.LogsAnswer{}, false)
		sent += 20
		e.until("all are sent", e.has(sent))
		holds()
	})
}

// An entry whose change is so large that it is read alone is skipped like any other.
func TestAuditCopyPoisonLarge(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		first := e.copier(time.Hour)
		first.stop()
		bad := e.write(1, time.Now())
		e.write(1, time.Now())
		e.src.Answer = func(_ int, lines []pulsusfake.LogLine) pulsusfake.LogsAnswer {
			if strings.Contains(lines[0].Body, strconv.FormatInt(bad.UnixMicro(), 10)) {
				return pulsusfake.LogsAnswer{Status: 400}
			}
			return pulsusfake.LogsAnswer{}
		}
		c := e.copier(time.Hour, func(p *copyLimits) { p.diffs = 1 }) // each is too large to be read with another
		e.until("it is skipped", func() bool { return e.cursor("skipped") == "1" })
		if lines, _ := e.got(); len(lines) != 1 {
			t.Errorf("%d lines", len(lines))
		}
		c.stop()

		// A source that refused everything and takes lines again while they are tried loses none.
		e.write(0, time.Now())
		e.write(0, time.Now())
		asked := len(e.src.Heads())
		e.src.Answer = func(n int, _ []pulsusfake.LogLine) pulsusfake.LogsAnswer {
			if n <= asked+2 { // both, and the first
				return pulsusfake.LogsAnswer{Status: 400}
			}
			return pulsusfake.LogsAnswer{}
		}
		e.copier(time.Hour)
		e.until("both are sent", e.has(3))
		e.until("the mark is at the end", func() bool { return e.cursor("last_at = (SELECT max(at) FROM audit_events)") == "true" })
		if lines, times := e.got(); len(lines) != 3 || len(times) != 3 || e.cursor("skipped") != "1" {
			t.Errorf("%d lines of %d entries, %s skipped", len(lines), len(times), e.cursor("skipped"))
		}
	})
}

// itest:audit-copy-poison-limited: a source that takes only so many requests at a time doesn't keep the copy before a line that it refuses: what one round finds out the next one goes on from, and nothing
// that was taken is sent again, but once by a server that took over and doesn't know of it.
func TestAuditCopyPoisonLimited(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		for servers := 1; servers <= 2; servers++ {
			first := e.copier(time.Hour)
			first.stop()
			at, had := time.Now().UTC().Truncate(time.Microsecond), len(e.src.Lines())
			bad := strconv.FormatInt(at.UnixMicro(), 10)
			var mu sync.Mutex
			quick, last := 0, time.Time{}
			e.src.Answer = func(_ int, lines []pulsusfake.LogLine) pulsusfake.LogsAnswer {
				mu.Lock()
				defer mu.Unlock()
				if time.Since(last) > 150*time.Millisecond {
					quick = 0
				}
				quick, last = quick+1, time.Now()
				switch {
				case quick > 10: // finding the line takes 9, and the 10th is the one after it
					return pulsusfake.LogsAnswer{Status: 429}
				case strings.Contains(lines[0].Body, bad):
					return pulsusfake.LogsAnswer{Status: 400}
				}
				return pulsusfake.LogsAnswer{}
			}
			e.many(500, at, time.Microsecond)
			var all []*copying
			for range servers {
				all = append(all, e.copier(time.Hour))
			}
			e.until("all others", func() bool { return e.cursor("last_at = (SELECT max(at) FROM audit_events)") == "true" })
			for _, c := range all {
				c.stop()
			}
			lines, _ := e.got()
			times := map[string]int{}
			for _, l := range lines[had:] {
				times[l.ID]++
			}
			most := 0
			for _, n := range times {
				most = max(most, n)
			}
			if len(times) != 499 || times[bad] != 0 || most > servers || e.cursor("skipped") != strconv.Itoa(servers) {
				t.Errorf("%d servers: %d entries, at most %d times, %s skipped", servers, len(times), most, e.cursor("skipped"))
			}
		}
	})
}

// A server that stops between two requests doesn't wait for the next one, and leaves the copy to another at once.
func TestAuditCopyStopsBetween(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		e.says(&pulsusfake.LogsAnswer{Status: 400})
		c := e.copier(time.Hour, func(p *copyLimits) { p.pace, p.stop = time.Hour, time.Hour })
		e.many(4, time.Now(), time.Microsecond)
		e.until("the first request", func() bool { return len(e.src.Heads()) == 1 })
		begin := time.Now()
		if c.stop(); time.Since(begin) > 5*time.Second || e.cursor("claim_until <= clock_timestamp()") != "true" || e.cursor("failures") != "0" {
			t.Errorf("after %v: claimed until %s, %s failures", time.Since(begin), e.cursor("claim_until"), e.cursor("failures"))
		}
		e.says(nil)
		e.copier(time.Hour)
		e.until("another sends them", e.has(4))
	})
}
