//go:build itest

package storetest

import (
	"strings"
	"testing"
)

// itest:audit-actions-listed: an action that core.AuditActions doesn't have is found in a test's database, whichever test wrote it.
func TestAuditActionsListed(t *testing.T) {
	for _, c := range Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := NewDB(t, c)
			if got := unlistedActions(t, db.SuperURL); got != nil {
				t.Errorf("without a log: %v", got)
			}
			Exec(t, db.SuperURL, "CREATE TABLE audit_events AS SELECT unnest('{board.create,silence.extend,test.x,board.burn,x}'::text[]) AS action")
			if got := strings.Join(unlistedActions(t, db.SuperURL), " "); got != "board.burn x" {
				t.Errorf("not in the list: %q, want board.burn x", got)
			}
			Exec(t, db.SuperURL, "DROP TABLE audit_events")
		})
	}
}
