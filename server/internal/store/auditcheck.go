package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Reading the audit log for the check of its chain (T11-017, docs/server/audit-log.md#the-check).

// AuditLink is an entry with its place in the chain.
type AuditLink struct {
	core.AuditEvent
	Prev, Hash []byte
	// Odd: it has something that no entry is written with, and that its hash doesn't tell.
	Odd bool
}

const linkColumns = auditColumns + `, diff, prev_hash, hash, reason IS NOT NULL OR on_behalf_of IS NOT NULL OR coalesce(masklen(ip) <> CASE family(ip) WHEN 4 THEN 32 ELSE 128 END, false) AS odd`

// AuditLinks gives each the entries from a time on, the oldest first, one at a time, until it says false: at most limit, and fewer, but never none, when their diffs take more than bytes as they are
// stored. after is the id of the entry of that time after which to go on, uuid.Nil for that time and all of it. It returns how many it gave.
func (t *OrgTx) AuditLinks(ctx context.Context, from time.Time, after uuid.UUID, limit, bytes int, each func(AuditLink) (bool, error)) (int, error) {
	if err := t.SetStatementTimeout(ctx, AuditReadTimeout); err != nil {
		return 0, err
	}
	rows, err := t.tx.Query(ctx, `SELECT * FROM (SELECT e.*, coalesce(sum(pg_column_size(e.diff)) OVER (ORDER BY e.at, e.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)::bigint AS past
		FROM (SELECT `+linkColumns+` FROM audit_events WHERE org_id = $1 AND rclass = $2 AND at >= $3 AND ($4::uuid IS NULL OR (at, id) > ($3, $4)) ORDER BY at, id LIMIT $5) e) p
		WHERE past < $6 ORDER BY at, id`, pgUUID(t.org), auditClass, from, nullUUID(after), limit, bytes)
	if err != nil {
		return 0, fmt.Errorf("store: audit links: %w", err)
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var l AuditLink
		var past int64
		var diff []byte
		row, err := auditRow(rows, &diff, &l.Prev, &l.Hash, &l.Odd, &past)
		if err != nil {
			return n, fmt.Errorf("store: audit links: %w", err)
		}
		l.AuditEvent, l.Diff = row.AuditEvent, diff
		n++
		if on, err := each(l); err != nil || !on {
			return n, err
		}
	}
	if err := rows.Err(); err != nil {
		return n, fmt.Errorf("store: audit links: %w", err)
	}
	return n, nil
}

// AuditFloor is the time before which the organisation's entries are hidden.
func (t *OrgTx) AuditFloor(ctx context.Context) (floor time.Time, err error) {
	if err := t.tx.QueryRow(ctx, "SELECT pulsus_floor('audit')").Scan(&floor); err != nil {
		return floor, fmt.Errorf("store: audit floor: %w", err)
	}
	return floor, nil
}

// AuditHead is the hash of the last entry that was written, nil without any.
func (t *OrgTx) AuditHead(ctx context.Context) (hash []byte, err error) {
	if err := t.tx.QueryRow(ctx, "SELECT (SELECT last_hash FROM audit_chain_heads WHERE org_id = $1)", pgUUID(t.org)).Scan(&hash); err != nil {
		return nil, fmt.Errorf("store: audit head: %w", err)
	}
	return hash, nil
}

// AuditBefore is the hash of the last entry before a time (zero: of all), and that of the last one that was written; nil for none. Hidden entries count, and one that was dropped by its cut. It is the only
// read that looks below the floor, and nothing but a hash comes out. It takes a transaction of its own, which waits for a drop of months: in the snapshot of the check the cut could be older than what is left.
func (d *Db) AuditBefore(ctx context.Context, org core.OrgID, at time.Time) (before, head []byte, err error) {
	err = d.Tx(ctx, org, func(ctx context.Context, t *OrgTx) error {
		if err := t.SetStatementTimeout(ctx, AuditReadTimeout); err != nil {
			return err
		}
		if _, err := t.tx.Exec(ctx, "SELECT pg_advisory_xact_lock_shared(8103502347670585347), set_config('pulsus.floor.audit', '-infinity', true)"); err != nil {
			return err
		}
		var to *time.Time
		if !at.IsZero() {
			to = &at
		}
		return t.tx.QueryRow(ctx, `SELECT coalesce((SELECT hash FROM audit_events WHERE org_id = $1 AND rclass = $2 AND at < coalesce($3, 'infinity'::timestamptz) ORDER BY at DESC, id DESC LIMIT 1),
			(SELECT hash FROM audit_chain_cuts WHERE org_id = $1)), (SELECT last_hash FROM audit_chain_heads WHERE org_id = $1)`, pgUUID(t.org), auditClass, to).Scan(&before, &head)
	})
	if err != nil {
		return nil, nil, fmt.Errorf("store: audit before: %w", err)
	}
	return before, head, nil
}
