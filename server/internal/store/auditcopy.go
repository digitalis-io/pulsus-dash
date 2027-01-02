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

// How far the copy of the audit log is (ENT-019, T11-017, docs/server/audit-log.md#the-copy). Every time is the database's own, and a zero one stands for none.

// AuditCopyState is how far it is. Oldest is the time of the first entry that is neither sent nor skipped, Last that of the last one that is.
type AuditCopyState struct {
	Oldest, Last, FailingSince, Now time.Time
	Busy                            bool      // somebody sends, or it is to wait after a failure
	From                            time.Time // Last when the copy began: that entry was never sent
	Skipped                         int64
	Error                           string // why it fails, as it was kept: not for an answer, which has core.AuditCopyFaultOf
}

// BehindSince is since when it waits, and zero if nothing does: the time of the oldest entry, or that of the first failure if that is earlier, as an entry from a clock that is ahead says nothing.
func (s AuditCopyState) BehindSince() time.Time {
	if s.Oldest.IsZero() || s.FailingSince.IsZero() || s.Oldest.Before(s.FailingSince) {
		return s.Oldest
	}
	return s.FailingSince
}

// AuditCopyCursor is the time of the last entry that is sent or skipped, which no other has, and how often the next one has failed since.
type AuditCopyCursor struct {
	At       time.Time
	Failures int64
}

// copyRow is the cursor's row, and copyClaimed that row while the claim $2 is the last one that was given.
const (
	copyRow     = ` WHERE org_id = $1 AND sink = 'pulsusdb'`
	copyClaimed = copyRow + ` AND claim = $2`
	copyFree    = `(claim_until > clock_timestamp()) IS NOT TRUE AND (retry_at > clock_timestamp()) IS NOT TRUE`
	copySound   = `failures = 0, retry_at = NULL, failing_since = NULL, last_error = NULL`
)

func timeOf(t pgtype.Timestamptz) time.Time {
	if !t.Valid || t.InfinityModifier != pgtype.Finite {
		return time.Time{}
	}
	return t.Time.UTC()
}

// StartAuditCopy begins the copy at the head of the log, unless it has begun: nothing older is ever sent.
func (t *OrgTx) StartAuditCopy(ctx context.Context) error {
	if _, err := t.tx.Exec(ctx, `INSERT INTO audit_export_cursors (org_id, sink, last_at, last_id, from_at) SELECT $1, 'pulsusdb', coalesce(h.last_at, '-infinity'), h.last_id, coalesce(h.last_at, '-infinity')
		FROM (SELECT) one LEFT JOIN audit_chain_heads h ON h.org_id = $1 ON CONFLICT DO NOTHING`, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: audit copy: %w", err)
	}
	return nil
}

// AuditCopyState reads how far the copy is; before StartAuditCopy it is core.ErrNotFound.
func (t *OrgTx) AuditCopyState(ctx context.Context) (s AuditCopyState, err error) {
	var oldest, last, failing, from pgtype.Timestamptz
	err = t.tx.QueryRow(ctx, `SELECT (SELECT e.at FROM audit_events e WHERE e.org_id = $1 AND e.rclass = $2 AND e.at > c.last_at ORDER BY e.at LIMIT 1), last_at, failing_since, clock_timestamp(), NOT (`+copyFree+`), from_at, skipped, coalesce(last_error, '')
		FROM audit_export_cursors c`+copyRow, pgUUID(t.org), auditClass).Scan(&oldest, &last, &failing, &s.Now, &s.Busy, &from, &s.Skipped, &s.Error)
	if errors.Is(err, pgx.ErrNoRows) {
		err = core.ErrNotFound
	}
	if err != nil {
		return AuditCopyState{}, fmt.Errorf("store: audit copy: %w", err)
	}
	s.Oldest, s.Last, s.FailingSince, s.From = timeOf(oldest), timeOf(last), timeOf(failing), timeOf(from)
	return s, nil
}

// AuditCopyWaiting counts the entries after the mark, up to most.
func (t *OrgTx) AuditCopyWaiting(ctx context.Context, most int) (n int, err error) {
	if err = t.tx.QueryRow(ctx, `SELECT count(*) FROM (SELECT FROM audit_events e, (SELECT last_at FROM audit_export_cursors`+copyRow+`) c WHERE e.org_id = $1 AND e.rclass = $2 AND e.at > c.last_at LIMIT $3) w`,
		pgUUID(t.org), auditClass, most).Scan(&n); err != nil {
		return 0, fmt.Errorf("store: audit copy: %w", err)
	}
	return n, nil
}

// ClaimAuditCopy takes the copy for ttl, and says false if it is Busy.
func (t *OrgTx) ClaimAuditCopy(ctx context.Context, claim uuid.UUID, ttl time.Duration) (c AuditCopyCursor, ok bool, err error) {
	var at pgtype.Timestamptz
	err = t.tx.QueryRow(ctx, `UPDATE audit_export_cursors SET claim = $2, claim_until = clock_timestamp() + $3`+copyRow+` AND `+copyFree+` RETURNING last_at, failures`,
		pgUUID(t.org), pgUUID(claim), ttl).Scan(&at, &c.Failures)
	if errors.Is(err, pgx.ErrNoRows) {
		return AuditCopyCursor{}, false, nil
	}
	if err != nil {
		return AuditCopyCursor{}, false, fmt.Errorf("store: audit copy: %w", err)
	}
	c.At = timeOf(at)
	return c, true, nil
}

// copied reads the row that a statement with copyClaimed returns; none is core.ErrFenced, since another server has taken the claim.
func (t *OrgTx) copied(ctx context.Context, sql string, args []any, to ...any) error {
	err := t.tx.QueryRow(ctx, sql, args...).Scan(to...)
	if errors.Is(err, pgx.ErrNoRows) {
		err = core.ErrFenced
	}
	if err != nil {
		return fmt.Errorf("store: audit copy: %w", err)
	}
	return nil
}

// setCopy changes the row, and returns the database's time.
func (t *OrgTx) setCopy(ctx context.Context, claim uuid.UUID, set string, args ...any) (now time.Time, err error) {
	err = t.copied(ctx, "UPDATE audit_export_cursors SET "+set+copyClaimed+" RETURNING clock_timestamp()", append([]any{pgUUID(t.org), pgUUID(claim)}, args...), &now)
	return now.UTC(), err
}

// RenewAuditCopy keeps it for ttl from now on, and returns the database's time.
func (t *OrgTx) RenewAuditCopy(ctx context.Context, claim uuid.UUID, ttl time.Duration) (time.Time, error) {
	return t.setCopy(ctx, claim, "claim_until = clock_timestamp() + $3", ttl)
}

// AuditSkipped is the entries that were too old: the times of the first and the last, and how many. OrMore: that is as far as they were counted.
type AuditSkipped struct {
	From, To time.Time
	Count    int
	OrMore   bool
}

// SkipOldAudit moves the mark in one step to the newest entry that is older than maxAge, and counts those that it passes as skipped: at most so many, and 1 if the count takes longer than within, so that
// it never keeps the rest back and nothing goes without a trace. Without any it is the zero value.
func (t *OrgTx) SkipOldAudit(ctx context.Context, claim uuid.UUID, maxAge time.Duration, most int, within time.Duration) (s AuditSkipped, err error) {
	var mark, first, last pgtype.Timestamptz
	if err := t.copied(ctx, "SELECT last_at FROM audit_export_cursors"+copyClaimed+" FOR UPDATE", []any{pgUUID(t.org), pgUUID(claim)}, &mark); err != nil {
		return s, err
	}
	const old = ` FROM audit_events WHERE org_id = $1 AND rclass = $2 AND at > $3 AND at < clock_timestamp() - $4::interval ORDER BY at `
	var id pgtype.UUID
	err = t.tx.QueryRow(ctx, "SELECT n.at, n.id, o.at FROM (SELECT at, id"+old+"DESC LIMIT 1) n, (SELECT at"+old+"LIMIT 1) o", pgUUID(t.org), auditClass, mark, maxAge).Scan(&last, &id, &first)
	if errors.Is(err, pgx.ErrNoRows) {
		return s, nil
	}
	if err != nil {
		return s, fmt.Errorf("store: audit copy: %w", err)
	}
	s = AuditSkipped{From: timeOf(first), To: timeOf(last)}
	err = pgx.BeginFunc(ctx, t.tx, func(tx pgx.Tx) error { // a savepoint
		if _, err := tx.Exec(ctx, "SELECT set_config('statement_timeout', $1, true)", fmt.Sprintf("%dms", within.Milliseconds())); err != nil {
			return err
		}
		return tx.QueryRow(ctx, "SELECT count(*) FROM (SELECT FROM audit_events WHERE org_id = $1 AND rclass = $2 AND at BETWEEN $3 AND $4 LIMIT $5) e", pgUUID(t.org), auditClass, first, last, most).Scan(&s.Count)
	})
	if err != nil && !IsTimeout(err) {
		return AuditSkipped{}, fmt.Errorf("store: audit copy: %w", err)
	}
	if err != nil {
		s.Count = 1
	}
	s.OrMore = err != nil || s.Count == most
	if _, err = t.setCopy(ctx, claim, "last_at = $3, last_id = $4, skipped = skipped + $5", last, id, s.Count); err != nil {
		return AuditSkipped{}, err
	}
	return s, nil
}

// AdvanceAuditCopy moves the mark to an entry, with so many up to it skipped, and keeps the claim for ttl. Nothing fails any more.
func (t *OrgTx) AdvanceAuditCopy(ctx context.Context, claim uuid.UUID, at time.Time, id uuid.UUID, skipped int, ttl time.Duration) error {
	_, err := t.setCopy(ctx, claim, "last_at = $3, last_id = $4, skipped = skipped + $5, claim_until = clock_timestamp() + $6, "+copySound, at, pgUUID(id), skipped, ttl)
	return err
}

// FailAuditCopy gives the claim back, and nobody takes it for wait. why has no address.
func (t *OrgTx) FailAuditCopy(ctx context.Context, claim uuid.UUID, wait time.Duration, why string) error {
	_, err := t.setCopy(ctx, claim, "claim = NULL, claim_until = NULL, failures = failures + 1, failing_since = coalesce(failing_since, clock_timestamp()), retry_at = clock_timestamp() + $3, last_error = $4", wait, why)
	return err
}

// ReleaseAuditCopy gives the claim back when nothing is left to send, so nothing fails any more either.
func (t *OrgTx) ReleaseAuditCopy(ctx context.Context, claim uuid.UUID) error {
	_, err := t.setCopy(ctx, claim, "claim = NULL, claim_until = NULL, "+copySound)
	return err
}
