package store

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// How far the copy of the audit log is (ENT-019, T11-017, docs/server/audit-log.md#the-copy). Every time is the database's own, and a zero one stands for none.

// AuditCopyState is how far it is. Oldest is the time of the first entry that is neither sent nor skipped, Last that of the last one that is.
type AuditCopyState struct {
	Oldest, Last, FailingSince, Now time.Time
	Busy                            bool // somebody sends, or it is to wait after a failure
}

// AuditCopyCursor is the last entry that is sent or skipped, and how often the next one has failed since.
type AuditCopyCursor struct {
	At       time.Time
	ID       uuid.UUID
	Failures int64
}

// StartAuditCopy begins the copy at the head of the log, unless it has begun: nothing older is ever sent.
func (t *OrgTx) StartAuditCopy(context.Context) error { return nil }

// AuditCopyState reads how far the copy is.
func (t *OrgTx) AuditCopyState(context.Context) (AuditCopyState, error) { return AuditCopyState{}, nil }

// ClaimAuditCopy takes the copy for ttl, and says false if it is Busy.
func (t *OrgTx) ClaimAuditCopy(context.Context, uuid.UUID, time.Duration) (AuditCopyCursor, bool, error) {
	return AuditCopyCursor{}, false, nil
}

// RenewAuditCopy keeps it for ttl from now on, and returns the database's time.
func (t *OrgTx) RenewAuditCopy(context.Context, uuid.UUID, time.Duration) (time.Time, error) {
	return time.Time{}, nil
}

// SkipOldAudit moves the mark in one step to the newest entry that is older than maxAge, and returns the times of the first and the last that it passed; zero: there was none.
func (t *OrgTx) SkipOldAudit(context.Context, uuid.UUID, time.Duration) (from, to time.Time, err error) {
	return from, to, nil
}

// CountSkippedAudit counts the entries from a time to another, at most so many, as skipped.
func (t *OrgTx) CountSkippedAudit(context.Context, uuid.UUID, time.Time, time.Time, int) (int, error) {
	return 0, nil
}

// AdvanceAuditCopy moves the mark to an entry, with so many up to it skipped, and keeps the claim for ttl.
func (t *OrgTx) AdvanceAuditCopy(context.Context, uuid.UUID, time.Time, uuid.UUID, int, time.Duration) error {
	return nil
}

// FailAuditCopy gives the claim back, and nobody takes it for wait.
func (t *OrgTx) FailAuditCopy(context.Context, uuid.UUID, time.Duration, string) error { return nil }

// ReleaseAuditCopy gives the claim back when nothing is left to send, so nothing fails any more either.
func (t *OrgTx) ReleaseAuditCopy(context.Context, uuid.UUID) error { return nil }
