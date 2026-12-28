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
	// Boards is how many live boards they have in Personal: all an administrator learns of them.
	Boards int64
	// PasswordResetAt is when somebody else last gave them a new password, nil for never, as far back as the audit log goes. ResetWhileAway:
	// that was while they were disabled as they are now, or since they were last an active administrator, who they aren't now.
	PasswordResetAt *time.Time
	ResetWhileAway  bool
	// ResetByCaller: whoever asks did it.
	ResetByCaller bool
}

// ErrSignInOn is a write for the local principal after sign-in was turned on; nothing was written.
var ErrSignInOn = errors.New("sign-in is on, and nobody has signed in")

// ErrUserActive is an administrator who would take over the Personal boards of somebody who isn't disabled
// (users.active); nothing was written.
var ErrUserActive = errors.New("only the boards of a disabled user can be moved or deleted")

// ErrNoPersonalBoards is a move or deletion of the boards of a disabled user who has none (users.no_boards); nothing was written.
var ErrNoPersonalBoards = errors.New("the user has no Personal boards")

// LiveMember is a live serve process with what sign-in asks of it (#60 part E). KEK is the id of the key it wraps with, ""
// without one or on an older release, and ExtraKEKs those it only reads with. The marks are requests of the last 24 hours:
// HostMismatch, an Origin that wasn't the Host; ForwardedMissing, a listed proxy without X-Forwarded-For;
// ForwardedUnlisted, that header from an address that isn't listed.
type LiveMember struct {
	Name, Version string
	Capabilities  []string
	KEK           string
	ExtraKEKs     []string
	// PublicURL: "secure" for https or localhost, "http" where nobody could sign in, "" when it isn't set.
	PublicURL                                         string
	HostMismatch, ForwardedMissing, ForwardedUnlisted bool
}
