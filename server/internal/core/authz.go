package core

import (
	"context"
	"errors"

	"github.com/google/uuid"
)

// The authorisation seam (#60, #530, T06-023, T16-036, ALR-104). Production uses authz.Roles, the built-in roles;
// grants and teams are #391–#393, and the tests drive the seam with fixture principals too.

// Permission is one permission of T16 §5.3 (an x-permission of api/openapi.yaml).
type Permission string

// The permissions. Which role holds which is authz.RolePermissions.
const (
	PermQueryRead       Permission = "query.read"
	PermBoardRead       Permission = "board.read"
	PermBoardWrite      Permission = "board.write"
	PermAnnotationRead  Permission = "annotation.read"
	PermAnnotationWrite Permission = "annotation.write"
	PermRuleRead        Permission = "alert.rule.read"
	PermRuleWrite       Permission = "alert.rule.write"
	PermAlertAck        Permission = "alert.ack"
	PermSilence         Permission = "alert.silence"
	PermContactRead     Permission = "alert.contact.read"
	PermContactWrite    Permission = "alert.contact.write"
	PermPolicyRead      Permission = "alert.policy.read"
	PermPolicyWrite     Permission = "alert.policy.write"
	PermRedactionWrite  Permission = "redaction.write"
	PermRetentionWrite  Permission = "retention.write"
	PermUserManage      Permission = "user.manage"
	PermAuditRead       Permission = "audit.read"
)

// PermRuleWriteOrBoardWrite is the denied permission of a detach: either one would have allowed
// it (x-permission-any, T06-023).
const PermRuleWriteOrBoardWrite Permission = "alert.rule.write|board.write"

// RuleAuthzRef is what the authoriser is asked about a rule: its id, its uid, its head spec's
// owner team (T16-036; the folder joins with #391) and whether it is deleted.
type RuleAuthzRef struct {
	ID        uuid.UUID
	UID       string
	OwnerTeam string
	Deleted   bool
}

// RuleSet is the rules a caller may read: every rule of the organisation (All), or exactly the
// rules IDs[i] while their head's owner team is OwnerTeams[i]: each id is pinned to the team it
// was authorised with, so a rule moved to another team after the authoriser answered no longer
// matches (#530 review r3). IDs and OwnerTeams have the same length; the lists refuse a set
// where they do not. The zero value reads nothing (fail closed).
type RuleSet struct {
	All        bool
	IDs        []uuid.UUID
	OwnerTeams []string
}

// AllRules is the set of every rule.
var AllRules = RuleSet{All: true}

// Authorizer answers the relations T16-036 requires of #391. An error fails the request closed
// (503), never an allow.
type Authorizer interface {
	// Holds reports whether rc may hold p on anything at all: what a route asks before it reads the request (T06-023).
	// The questions below then decide about the rule, the team or the board.
	Holds(ctx context.Context, rc *RequestCtx, p Permission) (bool, error)
	// ReadableRules is every rule rc may read (alert.rule.read).
	ReadableRules(ctx context.Context, rc *RequestCtx) (RuleSet, error)
	// RuleAllowed reports whether rc holds p (PermRuleRead or PermRuleWrite) on the rule.
	RuleAllowed(ctx context.Context, rc *RequestCtx, p Permission, r RuleAuthzRef) (bool, error)
	// TeamRulesWritable reports whether rc may write the rules of team (a create, a move).
	TeamRulesWritable(ctx context.Context, rc *RequestCtx, team string) (bool, error)
	// BoardAllowed reports whether rc holds p (PermBoardRead or PermBoardWrite) on the board.
	BoardAllowed(ctx context.Context, rc *RequestCtx, p Permission, boardUID string) (bool, error)
}

// ForbiddenError is a refused permission (403 forbidden, T06 §5.2); nothing was written.
// OwnerTeam or Board is the request_access target; Pointer, when set, is the request body's
// member the refusal is about.
type ForbiddenError struct {
	Permission Permission
	OwnerTeam  string
	Board      string
	Pointer    string
}

func (e *ForbiddenError) Error() string { return "forbidden: " + string(e.Permission) }

// ErrRuleManaged is a change of a rule whose source manages it (managed_by, T11-019): 409
// conflict with hint.reason managed; nothing is written.
var ErrRuleManaged = errors.New("alert rule is managed from its source")

// ErrPreconditionRequired is a write that needs If-Match and was sent none (428).
var ErrPreconditionRequired = errors.New("If-Match required")
