//go:build itest

package policy_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// importDoc is a route block with exact durations (1m30s, 2h, 1w; a child's 500ms) and an
// inhibition rule, naming its receivers by name.
const importDoc = `route:
  receiver: Default
  group_by: [alertname, cluster]
  group_wait: 1m30s
  group_interval: 2h
  repeat_interval: 1w
  routes:
    - matchers: ['team="db"', 'severity=~"crit|warn"']
      receiver: Pager
      group_wait: 500ms
      continue: true
inhibit_rules:
  - source_matchers: ['severity="critical"']
    target_matchers: ['severity="warning"']
    equal: [cluster]
receivers:
  - name: Default
  - name: Pager
`

// TestImportRoundTrip (itest:policy-yaml-roundtrip, #635 acceptance 3, T16-025): a dry run
// writes nothing; the commit saves the tree with its durations as written, audited as
// notification_policy.import; the export carries them byte for byte; importing the export again
// changes nothing.
func TestImportRoundTrip(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx := itestCtx(t)
			for _, cp := range []struct {
				uid, name string
				def       bool
			}{{"cp-default", "Default", true}, {"cp-pager", "Pager", false}} {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at, is_default)
					VALUES ($1, $2, $3, $4, '[]', '{}', 1, now(), now(), $5)`, uuid.UUID(e.org), uuid.New(), cp.uid, cp.name, cp.def)
			}
			dry, err := e.svc.Import(ctx, rc(e.org), []byte(importDoc), policy.ImportOptions{DryRun: true})
			if err != nil || !dry.DryRun || !dry.Changed || len(dry.Diff.Routes.Added) == 0 || len(dry.Diff.InhibitRules.Added) != 1 ||
				!strings.Contains(strings.Join(dry.Ignored, ","), "receivers") {
				t.Fatalf("dry run = %+v, %v", dry, err)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT (SELECT count(*) FROM notification_policies) + (SELECT count(*) FROM audit_events WHERE action LIKE 'notification_policy%')"); n != 0 {
				t.Fatalf("the dry run wrote %d rows", n)
			}
			if _, err := e.svc.Import(ctx, rc(e.org), []byte(importDoc), policy.ImportOptions{IfMatch: 1}); !errors.As(err, new(*policy.ConflictError)) {
				t.Fatalf("a stale If-Match: %v, want a conflict", err)
			}
			res, err := e.svc.Import(ctx, rc(e.org), []byte(importDoc), policy.ImportOptions{IfMatch: 0})
			if err != nil || !res.Changed || res.Version != 1 {
				t.Fatalf("commit = %+v, %v", res, err)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE action = 'notification_policy.import'"); n != 1 {
				t.Errorf("%d import audit events, want 1", n)
			}
			stored := storetest.QueryString(t, e.tdb.SuperURL, "SELECT tree::text FROM notification_policies WHERE version = 1")
			for _, d := range []string{`"groupWait": "1m30s"`, `"groupInterval": "2h"`, `"repeatInterval": "1w"`, `"groupWait": "500ms"`, `"receiver": "cp-pager"`} {
				if !strings.Contains(stored, d) {
					t.Errorf("stored tree lacks %s: %s", d, stored)
				}
			}
			if strings.Contains(stored, `"receiver": "cp-default"`) || strings.Contains(stored, "@incident") {
				t.Errorf("the root's default receiver or an @incident fill was stored: %s", stored)
			}
			out, version, err := e.svc.Export(ctx, rc(e.org), "head")
			if err != nil || version != 1 {
				t.Fatalf("export = %d, %v", version, err)
			}
			for _, d := range []string{"group_wait: 1m30s", "group_interval: 2h", "repeat_interval: 1w", "group_wait: 500ms", "inhibit_rules:"} {
				if !strings.Contains(string(out), d) {
					t.Errorf("export lacks %q:\n%s", d, out)
				}
			}
			again, err := e.svc.Import(ctx, rc(e.org), out, policy.ImportOptions{IfMatch: 1})
			if err != nil || again.Changed || again.Version != 1 {
				t.Errorf("re-import = %+v, %v; want changed false at version 1", again, err)
			}
		})
	}
}
