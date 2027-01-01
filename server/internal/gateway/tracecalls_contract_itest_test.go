//go:build itest

package gateway

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// itest:traceql (T06-031): what the map of calls relies on, asked of a real deployment with three small reads; skipped unless
// DASH_CONTRACT_PULSUSDB_URL is set. No value that is answered is shown.
func TestTraceCallsContract(t *testing.T) {
	base := os.Getenv("DASH_CONTRACT_PULSUSDB_URL")
	if base == "" {
		t.Skip("DASH_CONTRACT_PULSUSDB_URL is not set")
	}
	a := analysisServer(base, pulsusdb.Options{})
	b := core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: base, Kind: "pulsusdb", ScopeOrgID: os.Getenv("DASH_CONTRACT_PULSUSDB_ORG")}
	rc := &core.RequestCtx{Principal: core.LocalPrincipal, Scope: core.FullTenantScope(), Tenant: core.TenantCtx{Binding: b}}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	p, pe := traceplan.Plan(traceplan.Inputs{Query: "{ nestedSetParent < 0 }", StepMs: 1000, RangeMs: 97_000})
	if pe != nil {
		t.Fatal(pe)
	}
	q := tracesAsked{rc: rc, planned: p}
	if q.steps, pe = traceplan.StepsOf(p); pe != nil {
		t.Fatal(pe)
	}
	q.to = time.Now().Add(-10 * time.Minute).UnixMilli()
	q.from = q.to - 97_000
	every, _ := q.steps.AllSteps()
	if p, pe = traceplan.Plan(traceplan.Inputs{Query: every.With(traceplan.TookCall, "").Query, StepMs: 1000, RangeMs: 97_000}); pe != nil {
		t.Fatal(pe)
	}
	if q.steps, pe = traceplan.StepsOf(p); pe != nil {
		t.Fatal(pe)
	}
	sample, missed, err := a.sampleTraces(ctx, a.turns(rc), q, q.from, q.to, 5, 1)
	if err != nil || missed > 0 || len(sample.ids) == 0 {
		t.Fatalf("%d traces, %v", len(sample.ids), err)
	}
	// The source finds the same steps that took a call as the rule that reads them.
	n := 0
	_, err = a.stepsOf(ctx, rc, q.listWindow, sample.ids, nil, func(x *pulsusdb.StepsOf) {
		n++
		tree, took := tracefacts.NewTree(len(x.Steps), func(i int) *tracefacts.Step { return &x.Steps[i].Step }), 0
		for i := range tree.Order {
			if at := tree.Step(int32(i)).Start / 1e6; tree.Took(int32(i)) && at >= q.from && at < q.to { //nolint:gosec // at most 100
				took++
			}
		}
		if x.Matched > len(x.Steps) || took != sample.matched[x.ID] || took == 0 {
			t.Errorf("%d of %d steps took a call, the source finds %d", took, x.Matched, sample.matched[x.ID])
		}
	})
	if err != nil || n != len(sample.ids) {
		t.Errorf("%d of %d traces, %v", n, len(sample.ids), err)
	}
	// A comparison of the steps of some traces by their kind is taken, and says how many steps there are.
	names, _, err := a.outsideNames(ctx, q, sample.ids)
	if err != nil || len(names) == 0 {
		t.Errorf("%d names of what is called, %v", len(names), err)
	}
}
