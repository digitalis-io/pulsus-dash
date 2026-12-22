//go:build itest

package rca

import (
	"context"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rca-stage1 (#706): stage 1 over real Postgres (PG 15 and 16) beside the grouper, both
// driven pass by pass through a fenced writer whose lease the test takes with superuser SQL, on a
// settable clock that is also the evaluator's frontier.

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// renv is one migrated database with the bootstrap organisation, a grouper and a runner.
type renv struct {
	tdb   *storetest.TestDB
	db    *store.Db
	org   core.OrgID
	w     *incidentstest.Writer
	clock *incidentstest.Clock
	reg   *prometheus.Registry
	g     *incidents.Grouper
	r     *Runner

	mu    sync.Mutex
	graph mapGraph
	hooks map[string]func()
}

// envOpts are a test's choices: the runner's graph (none: Graph nil, as serve runs), the grouper's
// topology over the same graph, the grouper's OnCommit to the runner, and runner options.
type envOpts struct {
	graph    mapGraph
	topology bool
	onCommit bool
	runner   func(*Options)
}

func newREnv(t *testing.T, c storetest.Cluster, o envOpts) *renv {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(itestCtx(t), tdb.AppURL, 16)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	org := core.OrgID(uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
	e := &renv{tdb: tdb, db: db, org: org, w: &incidentstest.Writer{DB: db, F: incidentstest.Lease(t, tdb.SuperURL)},
		clock: incidentstest.NewClock(T0), reg: prometheus.NewRegistry(), graph: o.graph, hooks: map[string]func(){}}
	ro := Options{DB: db, Sweep: time.Nanosecond, Logger: slog.New(slog.DiscardHandler), Registerer: e.reg, TestNow: e.clock.Now, TestHook: e.hook}
	if o.graph != nil {
		ro.Graph = func(context.Context, core.OrgID) (incidents.Graph, error) { return e.currentGraph(), nil }
	}
	if o.runner != nil {
		o.runner(&ro)
	}
	if e.r, err = New(ro); err != nil {
		t.Fatal(err)
	}
	// The evaluator's frontier is the clock: an event or a result before it folds at the next pass.
	gopts := incidents.Options{DB: db, Clock: e.clock.Now, TestDBNow: e.clock.Now, Logger: slog.New(slog.DiscardHandler), Registerer: e.reg,
		Budget: incidentstest.PassBudget,
		Progress: func(_ core.OrgID, token int64) (time.Time, bool, bool) {
			if token != e.w.F.Token {
				return time.Time{}, false, false
			}
			return e.clock.Now(), true, true
		}}
	if o.topology {
		gopts.Topology = func(context.Context, core.OrgID) (incidents.Hops, error) {
			return incidents.GraphHops(e.currentGraph()), nil
		}
	}
	if o.onCommit {
		gopts.OnCommit = e.r.Enqueue
	}
	if e.g, err = incidents.New(gopts); err != nil {
		t.Fatal(err)
	}
	return e
}

// currentGraph is the graph now (a copy).
func (e *renv) currentGraph() mapGraph {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := mapGraph{}
	for k, v := range e.graph {
		out[k] = append([]string(nil), v...)
	}
	return out
}

// setGraph replaces the graph.
func (e *renv) setGraph(g mapGraph) {
	e.mu.Lock()
	e.graph = g
	e.mu.Unlock()
}

// hook is the runner's TestHook: the function set for stage, run once.
func (e *renv) hook(stage string) {
	e.mu.Lock()
	f := e.hooks[stage]
	delete(e.hooks, stage)
	e.mu.Unlock()
	if f != nil {
		f()
	}
}

// onStage sets f to run once when a run reaches stage.
func (e *renv) onStage(stage string, f func()) {
	e.mu.Lock()
	e.hooks[stage] = f
	e.mu.Unlock()
}

// pauseAt makes the next run that reaches stage wait there: wait returns once it does (failing
// the test after 30 s), and release lets it go on.
func (e *renv) pauseAt(t *testing.T, stage string) (wait, release func()) {
	r, rel := make(chan struct{}), make(chan struct{})
	e.onStage(stage, func() {
		close(r)
		<-rel
	})
	var once sync.Once
	return func() {
			t.Helper()
			select {
			case <-r:
			case <-time.After(30 * time.Second):
				t.Fatalf("no run reached %q", stage)
			}
		}, func() {
			once.Do(func() { close(rel) })
		}
}

func (e *renv) q(t *testing.T, sql string, args ...any) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, sql, args...)
}

func (e *renv) n(t *testing.T, sql string, args ...any) int64 {
	t.Helper()
	return storetest.QueryInt(t, e.tdb.SuperURL, sql, args...)
}

func (e *renv) rule(t *testing.T, uid string) uuid.UUID {
	t.Helper()
	return incidentstest.Rule(t, e.tdb.SuperURL, e.org, uid, "SEV2")
}

// fire makes rule's series 1 fire on entity from at: its instance and its transition event.
func (e *renv) fire(t *testing.T, r uuid.UUID, entity string, at time.Time) {
	t.Helper()
	incidentstest.Instance(t, e.tdb.SuperURL, e.org, r, 1, "firing", entity, at)
	incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: r, Series: 1, To: "firing", At: at, Entity: entity})
}

// leave makes rule's series 1 go normal at at: its instance and its transition event.
func (e *renv) leave(t *testing.T, r uuid.UUID, entity string, at time.Time) {
	t.Helper()
	incidentstest.Ended(t, e.tdb.SuperURL, e.org, r, 1, "normal", at)
	incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: r, Series: 1, To: "normal", At: at, Entity: entity})
}

// pass runs one grouper pass.
func (e *renv) pass(t *testing.T) {
	t.Helper()
	if err := e.g.Pass(itestCtx(t), e.w); err != nil {
		t.Fatalf("grouper pass: %v", err)
	}
}

// step moves the clock (the frontier) by a second and runs a grouper pass.
func (e *renv) step(t *testing.T) {
	t.Helper()
	e.clock.Set(e.clock.Now().Add(time.Second))
	e.pass(t)
}

// settle sets the clock to now and runs two grouper passes a second apart: every event before now
// and every result written folds.
func (e *renv) settle(t *testing.T, now time.Time) {
	t.Helper()
	e.clock.Set(now)
	e.pass(t)
	e.step(t)
}

// drain runs the queued stage-1 jobs.
func (e *renv) drain(t *testing.T) {
	t.Helper()
	if err := e.r.Drain(itestCtx(t)); err != nil {
		t.Fatalf("drain: %v", err)
	}
}

// run runs stage 1 for incident id with the env's writer.
func (e *renv) run(t *testing.T, id uuid.UUID) Outcome {
	t.Helper()
	out, err := e.r.RunOne(itestCtx(t), e.w, e.org, id)
	if err != nil && out != Fenced && out != Timeout && out != Ambiguous {
		t.Fatalf("run: %s %v", out, err)
	}
	return out
}

// incident is the id of incident number n.
func (e *renv) incident(t *testing.T, n int) uuid.UUID {
	t.Helper()
	return uuid.MustParse(e.q(t, "SELECT id::text FROM incidents WHERE number = $1", n))
}

// origin is incident id's origin unit ("null" none).
func (e *renv) origin(t *testing.T, id uuid.UUID) string {
	t.Helper()
	return e.q(t, "SELECT coalesce(origin_unit, 'null') FROM incidents WHERE id = $1", id)
}

// results is the pending results as unit:entity:explained, in id order ("" none).
func (e *renv) results(t *testing.T) string {
	t.Helper()
	return e.q(t, `SELECT coalesce(string_agg(unit || ':' || coalesce(entity_key, '-') || ':' || array_to_string(explained, '+'), ',' ORDER BY id), '')
		FROM incident_origin_results`)
}

// merged is every incident as number:status:merged-into-number.
func (e *renv) merged(t *testing.T) string {
	t.Helper()
	return e.q(t, `SELECT string_agg(i.number || ':' || i.status || ':' || coalesce(r.number::text, '-'), ',' ORDER BY i.number)
		FROM incidents i LEFT JOIN incidents r ON r.org_id = i.org_id AND r.id = i.merged_into`)
}

// counter is the value of the counter name with the label value lv (any when "").
func counter(t *testing.T, reg *prometheus.Registry, name, lv string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != name {
			continue
		}
		for _, m := range mf.GetMetric() {
			match := lv == ""
			for _, l := range m.GetLabel() {
				if l.GetValue() == lv {
					match = true
				}
			}
			if match && m.GetCounter() != nil {
				return m.GetCounter().GetValue()
			}
		}
	}
	return 0
}

// unit is the unit of entity e's episode from t.
func unit(e string, t time.Time) string { return Unit(Candidate{Entity: e, Onset: t}) }

// at is T0 plus m minutes.
func at(m float64) time.Time { return T0.Add(time.Duration(m * float64(time.Minute))) }
