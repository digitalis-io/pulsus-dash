package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// How far the lines of the audit log are (ENT-019, T11-017, docs/server/audit-log.md#its-lines).

// StartAuditLines begins them at the head of the log, unless they have begun: nothing older ever gets a line.
func (t *OrgTx) StartAuditLines(ctx context.Context) error {
	if _, err := t.tx.Exec(ctx, `INSERT INTO audit_line_cursors (org_id, last_at) SELECT $1, coalesce((SELECT last_at FROM audit_chain_heads WHERE org_id = $1), '-infinity') ON CONFLICT DO NOTHING`, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: audit lines: %w", err)
	}
	return nil
}

// AuditLinesWaiting counts the entries that have no line yet, up to most.
func (t *OrgTx) AuditLinesWaiting(ctx context.Context, most int) (n int, err error) {
	if err = t.tx.QueryRow(ctx, `SELECT count(*) FROM (SELECT FROM audit_events e, (SELECT last_at FROM audit_line_cursors WHERE org_id = $1) c WHERE e.org_id = $1 AND e.rclass = $2 AND e.at > c.last_at LIMIT $3) w`,
		pgUUID(t.org), auditClass, most).Scan(&n); err != nil {
		return 0, fmt.Errorf("store: audit lines: %w", err)
	}
	return n, nil
}

// TakeAuditLines is the time of the last entry that has its line, the zero one for none, and keeps the other servers from writing until the transaction ends. It says false while another one writes.
// PostgreSQL ends a transaction that then rests for longer than hold, so a server that hangs at writing holds nobody up.
func (t *OrgTx) TakeAuditLines(ctx context.Context, hold time.Duration) (last time.Time, ok bool, err error) {
	var at pgtype.Timestamptz
	err = t.tx.QueryRow(ctx, `SELECT last_at FROM audit_line_cursors WHERE org_id = $1 FOR UPDATE SKIP LOCKED`, pgUUID(t.org)).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return last, false, nil
	}
	if err == nil {
		_, err = t.tx.Exec(ctx, `SELECT set_config('idle_in_transaction_session_timeout', $1, true)`, fmt.Sprintf("%dms", hold.Milliseconds()))
	}
	if err != nil {
		return last, false, fmt.Errorf("store: audit lines: %w", err)
	}
	if at.InfinityModifier == pgtype.Finite {
		last = at.Time.UTC()
	}
	return last, true, nil
}

// AdvanceAuditLines says that every entry up to this time has its line, after TakeAuditLines in the same transaction.
func (t *OrgTx) AdvanceAuditLines(ctx context.Context, at time.Time) error {
	if _, err := t.tx.Exec(ctx, `UPDATE audit_line_cursors SET last_at = $2 WHERE org_id = $1`, pgUUID(t.org), at); err != nil {
		return fmt.Errorf("store: audit lines: %w", err)
	}
	return nil
}
