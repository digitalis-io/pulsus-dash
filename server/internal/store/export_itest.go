//go:build itest

package store

import "context"

// ExecForTest runs one statement in the fenced or organisation transaction (itests only: the
// leader's probe work writes its rows through it).
func (t *OrgTx) ExecForTest(ctx context.Context, sql string, args ...any) error {
	_, err := t.tx.Exec(ctx, sql, args...)
	return err
}

// SetLeaseHooks installs hooks the lease connection calls after the lease statement and before
// COMMIT (itests only; both nil in production). They run on the lease loop's goroutine.
func (c *LeaseConn) SetLeaseHooks(afterStatement, beforeCommit func()) {
	c.afterStatement, c.beforeCommit = afterStatement, beforeCommit
}
