//go:build itest

package history_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The review r1 cases (#666): a rule's past deletion after its restore, and the entity of an
// instance on both sides of a transition.

// restoreRule restores a deleted rule by import (#682), as the import route does.
func (e *henv) restoreRule(t *testing.T, id uuid.UUID, uid string) {
	t.Helper()
	spec := e.super.String(`SELECT v.spec::text FROM alert_rule_versions v JOIN alert_rules r ON r.id = v.rule_id AND r.head_version = v.version
		WHERE r.id = $1`, id)
	body, err := ruleyaml.Document(ruleyaml.Doc{UID: uid, Folder: "root", Spec: []byte(spec)})
	if err != nil {
		t.Fatal(err)
	}
	dry, err := e.rules.ImportRules(itestCtx(t), e.rc(), body, core.RuleImportRequest{DryRun: true})
	if err != nil || len(dry.Items) != 1 || dry.Items[0].Action != core.ImportRestore {
		t.Fatalf("dry run: %+v %v", dry, err)
	}
	if _, err := e.rules.ImportRules(itestCtx(t), e.rc(), body, core.RuleImportRequest{Digest: dry.Digest}); err != nil {
		t.Fatalf("restore: %v", err)
	}
}

// TestStateAtRestoredDeletion (review r1 #1): a rule deleted for two hours and then restored is
// not visible during its deletion: a read then answers none of its instances (the deletion is
// shorter than any gap), while reads before and after it answer them. A restore with no recorded
// deletion (one by the previous release) refuses reads before it with ruleGap.
func TestStateAtRestoredDeletion(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			d := dayD()
			e.clock.Set(time.Now().UTC())
			id, uid := e.createRule(t, ruleSpec("restored", "1m", "SEV2", "", nil))
			e.setCreated(t, id, d.Add(-4*24*time.Hour))
			e.seedCoverage(t, d.Add(-4*24*time.Hour), time.Now().UTC(), id)
			e.firingRow(t, id, lh(1), d.Add(9*time.Hour), map[string]string{"host": "r"})
			e.deleteAt(t, id, uid, d.Add(10*time.Hour))
			e.restoreRule(t, id, uid)
			// The restore's version and the restore itself are later than the deletion.
			for _, w := range []struct {
				at      time.Time
				visible bool
			}{{d.Add(9*time.Hour + 30*time.Minute), true}, {d.Add(11 * time.Hour), false}, {time.Now().UTC(), true}} {
				rows := e.stateAt(t, w.at).rows(t)
				if (hostRow(rows, uid, "r") != nil) != w.visible {
					t.Errorf("at %v: rows %v, want the instance visible %v", w.at, rows, w.visible)
				}
			}
			// A restore the previous release made records no deletion: reads before it refuse.
			storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM alert_rule_deletions WHERE rule_id = $1", id)
			if r := e.stateAt(t, d.Add(11*time.Hour)); r.incomplete() != core.StateAtRuleGap {
				t.Errorf("unrecorded restore: %d %s, want 422 ruleGap", r.status, r.raw)
			}
			if rows := e.stateAt(t, time.Now().UTC()).rows(t); hostRow(rows, uid, "r") == nil {
				t.Errorf("after the unrecorded restore: %v, want the instance", rows)
			}
		})
	}
}

// TestStateAtEntity (review r1 #3): an instance with an entity shows it on both sides of a
// transition the evaluator writes (firing, then resolved).
func TestStateAtEntity(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHourly(t, c, dayD().Add(-5*24*time.Hour), "entity")
			h.sc.set(h.ids[0], func(at time.Time) (map[string]float64, bool) {
				k := h.k(at)
				return map[string]float64{"x": b2f(k >= 1 && k < 3)}, false
			})
			h.start(t)
			h.step(t, 0, 0)
			entity := uuid.New()
			storetest.Exec(t, h.e.tdb.SuperURL, "UPDATE alert_instances SET entity_id = $2 WHERE rule_id = $1", h.ids[0], entity)
			h.step(t, 1, 4)
			for _, k := range []int{1, 3} {
				at := h.tick(0, k).Add(10 * time.Minute)
				x := hostRow(h.e.stateAt(t, at).rows(t), h.uid[0], "x")
				if x == nil || x["entityId"] != entity.String() {
					t.Errorf("hour %d: %v, want entityId %s", k, x, entity)
				}
			}
		})
	}
}
