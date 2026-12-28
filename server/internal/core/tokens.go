package core

import (
	"errors"
	"net/netip"
	"slices"
	"time"

	"github.com/google/uuid"
)

// Access tokens and service accounts (#60, ENT-015, ENT-017, T11 §4.2).

// How long a token lives: unless whoever makes it chooses, and at most. These are the only places of both numbers.
const (
	TokenDefaultDays = 90
	TokenMaxDays     = 366
)

// MaxServiceAccounts is how many active service accounts an organisation may have.
const MaxServiceAccounts = 100

// ServiceAccount is a program's own identity. It can't sign in; its tokens act as it.
type ServiceAccount struct {
	ID         uuid.UUID
	Name, Role string
	Active     bool
	Etag       int64
	CreatedAt  time.Time
}

// The refusals of a change of service accounts and tokens; nothing was written.
var (
	ErrServiceAccountNotFound = errors.New("no such service account")
	ErrServiceAccountExists   = errors.New("a service account with this name exists")
	ErrServiceAccountMany     = errors.New("there are 100 active service accounts already")
	// ErrServiceAccountChanged is a change of an account that isn't any more as the caller read it.
	ErrServiceAccountChanged = errors.New("the service account was changed since it was read")
	// ErrTokenOwner is a token for somebody who doesn't exist or is disabled.
	ErrTokenOwner = errors.New("the owner of the token doesn't exist or is disabled")
	// ErrTokenRole is a token that may do more than its owner.
	ErrTokenRole = errors.New("a token can't have a higher role than its owner")
	// ErrTokenMany is an eleventh live token of one owner.
	ErrTokenMany = errors.New("this owner has 10 live tokens already")
	// ErrTokenPassword is a maker who is disabled or got another password since it was checked.
	ErrTokenPassword = errors.New("the password was changed meanwhile")
	// ErrTokenNotFound is a token that the organisation doesn't have.
	ErrTokenNotFound = errors.New("no such token")
)

// AccountConflictError refuses a change of service accounts and says whose the name is (ErrServiceAccountExists), or how the account is now
// (ErrServiceAccountChanged).
type AccountConflictError struct {
	Why     error
	Current ServiceAccount
}

func (e *AccountConflictError) Error() string { return e.Why.Error() }

// Unwrap is why.
func (e *AccountConflictError) Unwrap() error { return e.Why }

// TokenState says whether a token works.
type TokenState string

// The states of a token. A disabled owner's tokens are revoked too, so TokenDisabled is only seen for a moment.
const (
	TokenLive     TokenState = "live"
	TokenExpired  TokenState = "expired"
	TokenRevoked  TokenState = "revoked"
	TokenDisabled TokenState = "disabled"
)

// NewToken is a token to make. Exactly one of User and ServiceAccount is set. Hash is the SHA-256 of its text.
type NewToken struct {
	ID                   uuid.UUID
	Hash                 [32]byte
	User, ServiceAccount uuid.UUID
	Name, Role, Last4    string
	Expires              time.Time
	By                   Actor
	// Maker is the user whose password was checked, at PasswordVersion; uuid.Nil for a command.
	Maker           uuid.UUID
	PasswordVersion int64
}

// TokenView is a token as administrators see it. LastUsedAt and RevokedAt are nil until it is used or revoked.
type TokenView struct {
	ID        uuid.UUID
	Name      string
	Owner     Actor
	OwnerRole string
	// Role is the most it may do; EffectiveRole what it may do now.
	Role, EffectiveRole, Last4 string
	CreatedAt                  time.Time
	CreatedBy                  Actor
	ExpiresAt                  time.Time
	LastUsedAt                 *time.Time
	LastUsedIP                 netip.Addr
	RevokedAt                  *time.Time
	State                      TokenState
}

// LowerRole is the one of two built-in roles that may do less; "", which holds nothing, when either is unknown.
func LowerRole(a, b string) string {
	x, y := slices.Index(Roles, a), slices.Index(Roles, b)
	if x < 0 || y < 0 {
		return ""
	}
	return Roles[min(x, y)]
}
