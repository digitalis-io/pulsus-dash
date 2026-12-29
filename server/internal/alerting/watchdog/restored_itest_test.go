//go:build itest

package watchdog

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:watchdog-restored-rule: a rule that was deleted for longer than its limit and is back is due from when it is back: nobody hears that it
// isn't evaluated, until it really isn't.
func TestRestoredRuleIsNotLagging(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.fallback(t, "fb", newRecv(t))
			id := e.lagRule(t, "lag")
			e.exec(t, "UPDATE alert_rules SET deleted_at = now() - interval '9 minutes' WHERE id = $1", id)
			w := e.watchdog(t)
			e.pass(t, w)
			e.exec(t, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
				SELECT org_id, rule_id, 2, spec, schema_version, content_hash, author_kind, source FROM alert_rule_versions WHERE rule_id = $1`, id)
			if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				ok, err := tx.RestoreRule(ctx, uuid.UUID(id), 2, "Rule lag", "threshold", false)
				if !ok {
					t.Error("not restored")
				}
				return err
			}); err != nil {
				t.Fatal(err)
			}
			lagging := func() int64 {
				return e.n(t, "SELECT count(*) FROM pipeline_alerts WHERE kind = 'rule_not_evaluating' AND state = 'firing'")
			}
			e.pass(t, w)
			if n, jobs := lagging(), len(e.metaJobs(t)); n != 0 || jobs != 0 {
				t.Errorf("just back: %d alerts, %d messages; want none", n, jobs)
			}
			e.exec(t, "UPDATE alert_rule_deletions SET restored_at = restored_at - interval '8 minutes' WHERE rule_id = $1", id)
			e.pass(t, w)
			if n := lagging(); n != 1 {
				t.Errorf("back for 8 minutes without a tick: %d alerts, want 1", n)
			}
		})
	}
}
