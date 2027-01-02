package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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

// TakeAuditLines claims the next lines for a time, and returns that of the last entry that has its line, the zero one for none. It says false while another claim runs.
func (t *OrgTx) TakeAuditLines(ctx context.Context, claim uuid.UUID, hold time.Duration) (last time.Time, ok bool, err error) {
	var at pgtype.Timestamptz
	err = t.tx.QueryRow(ctx, `UPDATE audit_line_cursors SET claim = $2, claim_until = clock_timestamp() + $3 WHERE org_id = $1 AND (claim_until > clock_timestamp()) IS NOT TRUE RETURNING last_at`,
		pgUUID(t.org), pgUUID(claim), hold).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return last, false, nil
	}
	if err != nil {
		return last, false, fmt.Errorf("store: audit lines: %w", err)
	}
	if at.InfinityModifier == pgtype.Finite {
		last = at.Time.UTC()
	}
	return last, true, nil
}

// EndAuditLines gives the claim back and says that every entry up to this time has its line, or nothing of that for the zero time. It holds also after the claim ran out, as long as nobody else has claimed since; then it changes nothing, and is core.ErrFenced.
func (t *OrgTx) EndAuditLines(ctx context.Context, claim uuid.UUID, last time.Time) error {
	tag, err := t.tx.Exec(ctx, `UPDATE audit_line_cursors SET last_at = coalesce($3, last_at), claim = NULL, claim_until = NULL WHERE org_id = $1 AND claim = $2`,
		pgUUID(t.org), pgUUID(claim), pgtype.Timestamptz{Time: last, Valid: !last.IsZero()})
	if err == nil && tag.RowsAffected() == 0 {
		err = core.ErrFenced
	}
	if err != nil {
		return fmt.Errorf("store: audit lines: %w", err)
	}
	return nil
}
