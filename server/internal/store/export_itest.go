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

// QueryIntForTest runs one single-integer query in the transaction (itests only: the secret
// store's lock-order test reads pg_backend_pid through it).
func (t *OrgTx) QueryIntForTest(ctx context.Context, sql string, args ...any) (int64, error) {
	var n int64
	err := t.tx.QueryRow(ctx, sql, args...).Scan(&n)
	return n, err
}

// ContactPointListPayloadsForTest runs the generated list query and returns each row's
// integrations payload as Postgres sent it, before any decoding (itests only, #600).
func (t *OrgTx) ContactPointListPayloadsForTest(ctx context.Context) ([]string, error) {
	rows, err := t.q.ListContactPoints(ctx, pgUUID(t.org))
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.Integrations)
	}
	return out, nil
}
