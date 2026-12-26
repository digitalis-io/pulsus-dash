package auth

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// temporaryFor is how long a temporary password is valid.
const temporaryFor = 72 * time.Hour

// audit appends an event about a user. diff holds no e-mail, password or hash.
func audit(ctx context.Context, tx *store.OrgTx, by core.Actor, action string, user uuid.UUID, requestID string, diff map[string]any) error {
	return *new(error)
}

// NewUser is a user to add, with a password of their own.
type NewUser struct{ Email, Name, Role, Password string }

// Check applies every rule that needs no database, and returns the user as they will be stored.
func (n NewUser) Check() (core.User, error) { return *new(core.User), *new(error) }

// AddUser adds a user under a new random id, never the local principal's.
func (s *Service) AddUser(ctx context.Context, by core.Actor, n NewUser, requestID string) (core.User, error) {
	return *new(core.User), *new(error)
}

// Users lists the users by e-mail, and says who has a password of their own.
func (s *Service) Users(ctx context.Context) ([]core.User, map[uuid.UUID]bool, error) {
	return *new([]core.User), *new(map[uuid.UUID]bool), *new(error)
}

// UserByEmail finds a user, or returns core.ErrUserNotFound.
func (s *Service) UserByEmail(ctx context.Context, email string) (core.User, error) {
	return *new(core.User), *new(error)
}

// admins returns the active administrators who have a password of their own, and holds the rows of all active
// administrators until COMMIT: two of them can't take each other out.
func admins(ctx context.Context, tx *store.OrgTx) ([]uuid.UUID, error) {
	return *new([]uuid.UUID), *new(error)
}

// changeUser writes a user's role and activity. It refuses with core.ErrLastAdmin what would leave no active
// administrator with a password of their own; a temporary one doesn't count.
func (s *Service) changeUser(ctx context.Context, by core.Actor, id uuid.UUID, requestID string, edit func(*core.User)) error {
	return *new(error)
}

// SetRole gives a user another role.
func (s *Service) SetRole(ctx context.Context, by core.Actor, id uuid.UUID, role, requestID string) error {
	return *new(error)
}

// SetActive disables a user, which ends their sessions and forgets their devices, or enables them again.
func (s *Service) SetActive(ctx context.Context, by core.Actor, id uuid.UUID, active bool, requestID string) error {
	return *new(error)
}

// SetPassword gives a user an own password: the way back in from the server. It ends their sessions and clears
// every counter of the account.
func (s *Service) SetPassword(ctx context.Context, by core.Actor, u core.User, password, requestID string) error {
	return *new(error)
}

// ResetPassword gives a user a random temporary password, valid 72 h, and returns it, this once. It ends their
// sessions and clears every counter of the account. The last administrator with a password of their own can't
// be reset (core.ErrLastAdmin): they would have 72 h left; SetPassword is for them.
func (s *Service) ResetPassword(ctx context.Context, by core.Actor, u core.User, requestID string) (string, error) {
	return *new(string), *new(error)
}

func (s *Service) replacePassword(ctx context.Context, by core.Actor, u core.User, password string, temporary bool, requestID string) error {
	return *new(error)
}

// signInLive is how recent the heartbeat of a node must be for the node to count (#60 §4).
const signInLive = time.Minute

// NodesWithoutProxies names the live nodes whose server.trusted_proxies isn't set. Sign-in can't be required
// while there is one: behind a proxy all clients would share one address there, and one of them could keep
// out everybody else.
func NodesWithoutProxies(ctx context.Context, db *store.Db) ([]string, error) {
	return *new([]string), *new(error)
}
