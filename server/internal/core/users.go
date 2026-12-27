package core

import (
	"errors"
	"time"

	"github.com/google/uuid"
)

// The local users (#60, ENT-001, T11 §4.2, ADR-0089).

// The built-in roles (ENT-003); what each may do is authz.RolePermissions.
const (
	RoleViewer    = "viewer"
	RoleResponder = "responder"
	RoleEditor    = "editor"
	RoleAdmin     = "admin"
)

// Roles are the built-in roles, the least first.
var Roles = []string{RoleViewer, RoleResponder, RoleEditor, RoleAdmin}

// User is a person who can sign in. Email is in its normal form (auth.NormalEmail). LastSignInAt is nil until
// the first session.
type User struct {
	ID                uuid.UUID
	Email, Name, Role string
	Active            bool
	Etag              int64
	CreatedAt         time.Time
	LastSignInAt      *time.Time
}

// ErrUserNotFound is a user the organisation doesn't have.
var ErrUserNotFound = errors.New("no such user")

// ErrUserExists is a second user with one e-mail.
var ErrUserExists = errors.New("a user with this e-mail exists")

// ErrLastAdmin is a change after which no active administrator with a password of their own would be left
// (users.last_admin); nothing was written.
var ErrLastAdmin = errors.New("no administrator with a password of their own would be left")

// ErrOwnAccount is an administrator who would take away their own access: their role, their account or, by a reset,
// their password (users.self). Another administrator does that; nothing was written.
var ErrOwnAccount = errors.New("an administrator doesn't change their own role, state or password here")

// ErrNotAdmin is a change by somebody who is no active administrator any more; nothing was written.
var ErrNotAdmin = errors.New("the caller is no active administrator")

// UserChangedError is a change of a user who was changed since they were read (users.changed). Current is how they
// are now; nothing was written.
type UserChangedError struct{ Current UserView }

func (e *UserChangedError) Error() string { return "the user was changed since they were read" }

// PasswordState says whose a user's password is.
type PasswordState string

// The states of a password. An expired one is a temporary one that opens nothing any more.
const (
	PasswordOwn       PasswordState = "own"
	PasswordTemporary PasswordState = "temporary"
	PasswordExpired   PasswordState = "expired"
)

// What keeps an administrator's access as it is: they are the last one with a password of their own, or the caller.
const (
	KeptLastAdmin = "last_admin"
	KeptSelf      = "self"
)

// UserView is a user as administrators see them. TemporaryUntil is nil with a password of their own. Kept is why the
// caller can't take this user's access away, "" when they can.
type UserView struct {
	User
	Password       PasswordState
	TemporaryUntil *time.Time
	Kept           string
}
