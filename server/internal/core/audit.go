package core

import (
	"time"

	"github.com/google/uuid"
)

// AuditEvent is one row of audit_events (T11-017). Diff is canonical JSON (an RFC 6902 patch) or nil.
type AuditEvent struct {
	ID                                          uuid.UUID
	At                                          time.Time
	Actor                                       Actor
	Action, ResourceKind, ResourceID, RequestID string
	Diff                                        []byte
	// Subject is the thing's own id, for the kinds whose uid can pass on to another thing: boards, folders, contact points and saved
	// queries. uuid.Nil for every other kind.
	Subject uuid.UUID
	// Version is the version of a board that the change made, 0 if it made none.
	Version int64
}

// AuditChange is what kind of change an action is.
type AuditChange string

// AuditAction is an action of the audit log, the kind of resource it is about, and what kind of change it is.
type AuditAction struct {
	Name, Resource string
	Change         AuditChange
}

// AuditActions is every action that the audit log can have, the only list of them.
var AuditActions []AuditAction

// MaskAuditDiff is not there yet.
func MaskAuditDiff(_ string, diff []byte) ([]byte, error) { return diff, nil }
