package main

import (
	"context"
	"log/slog"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// unit TestFixtureNotInBinary (#530 §8 risk 1): the binary never links the test-only authoriser,
// so its fixture principals cannot bypass authorisation in production; the production one is
// linked.
func TestFixtureNotInBinary(t *testing.T) {
	out, err := exec.Command("go", "list", "-deps", ".").Output()
	if err != nil {
		t.Fatalf("go list -deps: %v", err)
	}
	deps := strings.Fields(string(out))
	const fixture = "github.com/digitalis-io/pulsus-dash/server/internal/authz/authztest"
	const local = "github.com/digitalis-io/pulsus-dash/server/internal/authz"
	var hasLocal bool
	for _, d := range deps {
		if d == fixture {
			t.Errorf("%s is linked into the binary", fixture)
		}
		hasLocal = hasLocal || d == local
	}
	if !hasLocal {
		t.Errorf("%s is not linked into the binary", local)
	}
}

// unit TestLeaderWorkOrder (#678 §4.1, #706, ADR-0084): the leader's pass runs the evaluator,
// the incident grouper, the dispatcher, the heartbeat and stage 1's sweep in this order, the
// evaluator's Step after each of the grouper, the dispatcher and the heartbeat, skipping the nil
// ones.
func TestLeaderWorkOrder(t *testing.T) {
	var got []string
	step := func(name string) leader.WorkFunc {
		return func(context.Context, *leader.Writer) error {
			got = append(got, name)
			return nil
		}
	}
	if err := leaderWork(step("ev"), step("evs"), step("grp"), step("disp"), step("hb"), step("rca"))(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if want := "ev,grp,evs,disp,evs,hb,evs,rca"; strings.Join(got, ",") != want {
		t.Errorf("order %v, want %s", got, want)
	}
	got = nil
	if err := leaderWork(step("ev"), step("evs"), step("grp"), nil, nil, step("rca"))(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if want := "ev,grp,evs,rca"; strings.Join(got, ",") != want {
		t.Errorf("without delivery %v, want %s", got, want)
	}
}

// markGapLease is a lease store whose acquire wins token 1 and whose renewals succeed.
type markGapLease struct{}

func (markGapLease) OpenLeaseConn(context.Context) (lease.LeaseConn, error) {
	return markGapConn{}, nil
}
func (markGapLease) Release(context.Context, string, uuid.UUID) (bool, error) {
	return true, nil
}
func (markGapLease) YieldLease(context.Context, core.Fence, uuid.UUID, time.Duration) (bool, error) {
	return true, nil
}
func (markGapLease) Terminate(context.Context, int32) (bool, error) { return true, nil }
func (markGapLease) Listen(ctx context.Context, _, ready chan<- struct{}) error {
	ready <- struct{}{}
	<-ctx.Done()
	return nil
}
func (markGapLease) ClockSample(context.Context) (time.Time, time.Time, time.Time, error) {
	n := time.Now()
	return n, n, n, nil
}
func (markGapLease) Reserve(context.Context) (lease.Reserved, error) { return markGapReserved{}, nil }

type markGapReserved struct{}

func (markGapReserved) Release(context.Context, string, uuid.UUID) (bool, error) { return true, nil }
func (markGapReserved) Terminate(context.Context, int32) (bool, error)           { return true, nil }
func (markGapReserved) Close()                                                   {}

type markGapConn struct{}

func (markGapConn) TryAcquire(_ context.Context, _ string, _ uuid.UUID, ttl time.Duration) (core.AcquireResult, error) {
	now := time.Now()
	return core.AcquireResult{Acquired: true, Row: core.LeaseRow{Fencing: 1, AcquiredAt: now, ExpiresAt: now.Add(ttl), PGNow: now, Live: true}}, nil
}
func (markGapConn) Renew(_ context.Context, _ core.Fence, ttl time.Duration) (time.Time, time.Time, bool, error) {
	now := time.Now()
	return now.Add(ttl), now, true, nil
}
func (markGapConn) InFlight() (int32, bool) { return 0, false }
func (markGapConn) Close()                  {}

type markGapMembers struct{}

func (markGapMembers) Heartbeat(context.Context, core.Member) error  { return nil }
func (markGapMembers) DeleteMember(context.Context, uuid.UUID) error { return nil }

// countLog counts log records by message.
type countLog struct {
	mu sync.Mutex
	n  map[string]int
}

func (h *countLog) Enabled(context.Context, slog.Level) bool { return true }
func (h *countLog) Handle(_ context.Context, r slog.Record) error {
	h.mu.Lock()
	h.n[r.Message]++
	h.mu.Unlock()
	return nil
}
func (h *countLog) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *countLog) WithGroup(string) slog.Handler      { return h }
func (h *countLog) count(msg string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.n[msg]
}

// unit TestLeaderWorkMarkGap (ADR-0084, review r2 #6): with the evaluator's Work and Step marking
// progress and the other steps at their worst-case bounds (grouper 2.3 s, dispatcher 3.5 s,
// heartbeat 2 s, sweep 2.5 s), the marks stay well under 10 s apart, and a real lease (TTL 15 s)
// keeps token 1 for 60 s without withholding a renewal.
func TestLeaderWorkMarkGap(t *testing.T) {
	sleeper := func(d time.Duration) leader.WorkFunc {
		return func(ctx context.Context, _ *leader.Writer) error {
			time.Sleep(d)
			return nil
		}
	}
	synctest.Test(t, func(t *testing.T) {
		var marks []time.Time
		mark := func(context.Context, *leader.Writer) error {
			marks = append(marks, time.Now())
			return nil
		}
		work := leaderWork(mark, mark, sleeper(2300*time.Millisecond), sleeper(3500*time.Millisecond), sleeper(2*time.Second),
			sleeper(2500*time.Millisecond))
		for range 10 {
			_ = work(context.Background(), nil)
			time.Sleep(500 * time.Millisecond)
		}
		gap := time.Duration(0)
		for i := 1; i < len(marks); i++ {
			gap = max(gap, marks[i].Sub(marks[i-1]))
		}
		if gap >= 10*time.Second || len(marks) < 10 {
			t.Errorf("%d marks, largest gap %v, want under 10 s", len(marks), gap)
		}
	})
	synctest.Test(t, func(t *testing.T) {
		log := &countLog{n: map[string]int{}}
		logger := slog.New(log)
		self := core.Member{Instance: uuid.New(), Name: "test", Version: "test", Roles: []string{"all"}}
		l := lease.New(markGapLease{}, core.JobAlertingLeader, self.Instance, lease.Params{TTL: 15 * time.Second, Renew: 5 * time.Second,
			Poll: 2 * time.Second}, lease.Options{Rand: func() float64 { return 0.5 }, Logger: logger})
		mark := func(_ context.Context, w *leader.Writer) error {
			w.MarkProgress()
			return nil
		}
		work := leaderWork(mark, mark, sleeper(2300*time.Millisecond), sleeper(3500*time.Millisecond), sleeper(2*time.Second),
			sleeper(2500*time.Millisecond))
		c := leader.New(leader.Deps{Fenced: nopFenced{}, Members: markGapMembers{}, Lease: l, Org: core.OrgID(uuid.New()), Work: work,
			Self: self, Logger: logger, SchedulerProgress: true})
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); c.Run(ctx) }()
		time.Sleep(60 * time.Second)
		if f, ok := l.Current(); !ok || f.Token != 1 {
			t.Errorf("term %+v (%v) after 60 s, want token 1", f, ok)
		}
		if n := log.count("alerting_renew_withheld"); n != 0 {
			t.Errorf("%d alerting_renew_withheld logs, want 0", n)
		}
		if n := log.count("alerting_leadership"); n != 1 {
			t.Errorf("%d alerting_leadership logs, want 1 (the acquisition)", n)
		}
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = c.Shutdown(sctx)
		scancel()
		cancel()
		<-done
	})
}

// nopFenced runs no transaction.
type nopFenced struct{}

func (nopFenced) FencedTx(context.Context, core.OrgID, core.Fence, func(context.Context, *store.OrgTx) error) error {
	return nil
}

// Alerts don't depend on anybody's role (#60): the packages that evaluate rules, group incidents, dispatch and deliver
// notifications, lead and watch don't even know the authoriser or the sessions, so no permission can stop them.
func TestAlertingKnowsNoRoles(t *testing.T) {
	const module = "github.com/digitalis-io/pulsus-dash/server/internal/"
	for _, p := range []string{"alerting/eval", "alerting/pdbsource", "alerting/incidents", "alerting/dispatch", "alerting/leader", "alerting/watchdog",
		"alerting/backlog", "notify", "linkstate", "retention"} {
		out, err := exec.Command("go", "list", "-deps", module+p).Output() // #nosec G204 -- the names above
		if err != nil {
			t.Fatalf("go list -deps %s: %v", p, err)
		}
		for _, d := range strings.Fields(string(out)) {
			if d == module+"authz" || d == module+"auth" || d == module+"gateway" {
				t.Errorf("%s depends on %s", p, d)
			}
		}
	}
}
