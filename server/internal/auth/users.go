package auth

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// temporaryFor is how long a temporary password is valid.
const temporaryFor = 72 * time.Hour

// audit appends an event about a user. diff holds no e-mail, password or hash.
func audit(ctx context.Context, tx *store.OrgTx, by core.Actor, action string, user uuid.UUID, requestID string, diff map[string]any) error {
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("auth: event id: %w", err)
	}
	var d []byte
	if diff != nil {
		if d, err = json.Marshal(diff); err != nil {
			return fmt.Errorf("auth: audit diff: %w", err)
		}
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: time.Now(), Actor: by, Action: action, ResourceKind: "user", ResourceID: user.String(),
		RequestID: requestID, Diff: d})
	return err
}

// NewUser is a user to add, with a password of their own.
type NewUser struct{ Email, Name, Role, Password string }

// Check applies every rule that needs no database, and returns the user as they will be stored.
func (n NewUser) Check() (core.User, error) {
	u := core.User{Email: NormalEmail(n.Email), Role: n.Role, Active: true}
	if err := checkEmail(u.Email); err != nil {
		return core.User{}, err
	}
	var err error
	if u.Name, err = normalName(n.Name); err != nil {
		return core.User{}, err
	}
	if !slices.Contains(core.Roles, n.Role) {
		return core.User{}, fmt.Errorf("unknown role; the roles are %v", core.Roles)
	}
	return u, nil
}

// AddUser adds a user under a new random id, never the local principal's.
func (s *Service) AddUser(ctx context.Context, by core.Actor, n NewUser, requestID string) (core.User, error) {
	u, err := n.Check()
	if err != nil {
		return core.User{}, err
	}
	if err := CheckPassword(n.Password, u.Email, u.Name); err != nil {
		return core.User{}, err
	}
	if u.ID, err = core.NewID(); err != nil {
		return core.User{}, fmt.Errorf("auth: user id: %w", err)
	}
	h, err := s.hash(ctx, true, n.Password)
	if err != nil {
		return core.User{}, err
	}
	err = s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.InsertUser(ctx, u); err != nil {
			return err
		}
		if _, _, err := tx.SetPassword(ctx, u.ID, h, nil, 0); err != nil {
			return err
		}
		return audit(ctx, tx, by, "user.create", u.ID, requestID, map[string]any{"role": u.Role})
	})
	return u, err
}

// Users lists the users by e-mail, and says who has a password of their own.
func (s *Service) Users(ctx context.Context) ([]core.User, map[uuid.UUID]bool, error) {
	var us []core.User
	own := map[uuid.UUID]bool{}
	err := s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if us, err = tx.Users(ctx); err != nil {
			return err
		}
		ids, err := tx.OwnPasswords(ctx)
		for _, id := range ids {
			own[id] = true
		}
		return err
	})
	return us, own, err
}

// UserByEmail finds a user, or returns core.ErrUserNotFound.
func (s *Service) UserByEmail(ctx context.Context, email string) (core.User, error) {
	var u core.User
	err := s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		u, err = tx.UserByEmail(ctx, NormalEmail(email))
		return err
	})
	return u, err
}

// admins returns the active administrators who have a password of their own, and holds the rows of all active
// administrators until COMMIT: two of them can't take each other out.
func admins(ctx context.Context, tx *store.OrgTx) ([]uuid.UUID, error) {
	active, err := tx.LockActiveAdmins(ctx)
	if err != nil {
		return nil, err
	}
	own, err := tx.OwnPasswords(ctx)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(active, func(id uuid.UUID) bool { return !slices.Contains(own, id) }), nil
}

// changeUser writes a user's role and activity. It refuses with core.ErrLastAdmin what would leave no active
// administrator with a password of their own; a temporary one doesn't count.
func (s *Service) changeUser(ctx context.Context, by core.Actor, id uuid.UUID, requestID string, edit func(*core.User)) error {
	err := s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		able, err := admins(ctx, tx)
		if err != nil {
			return err
		}
		old, err := tx.UserForUpdate(ctx, id)
		if err != nil {
			return err
		}
		u := old
		edit(&u)
		if u == old {
			return nil
		}
		wasAdmin, isAdmin := old.Active && old.Role == core.RoleAdmin, u.Active && u.Role == core.RoleAdmin
		if wasAdmin && !isAdmin && !slices.ContainsFunc(able, func(a uuid.UUID) bool { return a != id }) {
			return core.ErrLastAdmin
		}
		if err := tx.UpdateUser(ctx, id, u.Role, u.Active); err != nil {
			return err
		}
		diff := map[string]any{}
		if u.Role != old.Role {
			diff["role"] = []string{old.Role, u.Role}
		}
		if u.Active != old.Active {
			diff["active"] = u.Active
		}
		if old.Active && !u.Active {
			if _, err := tx.CloseUserSessions(ctx, id); err != nil {
				return err
			}
			if err := tx.ForgetDevices(ctx, id); err != nil {
				return err
			}
		}
		return audit(ctx, tx, by, "user.update", id, requestID, diff)
	})
	if err == nil {
		s.cache.dropUser(id)
	}
	return err
}

// SetRole gives a user another role.
func (s *Service) SetRole(ctx context.Context, by core.Actor, id uuid.UUID, role, requestID string) error {
	if !slices.Contains(core.Roles, role) {
		return fmt.Errorf("unknown role; the roles are %v", core.Roles)
	}
	return s.changeUser(ctx, by, id, requestID, func(u *core.User) { u.Role = role })
}

// SetActive disables a user, which ends their sessions and forgets their devices, or enables them again.
func (s *Service) SetActive(ctx context.Context, by core.Actor, id uuid.UUID, active bool, requestID string) error {
	return s.changeUser(ctx, by, id, requestID, func(u *core.User) { u.Active = active })
}

// SetPassword gives a user an own password: the way back in from the server. It ends their sessions and clears
// every counter of the account.
func (s *Service) SetPassword(ctx context.Context, by core.Actor, u core.User, password, requestID string) error {
	if err := CheckPassword(password, u.Email, u.Name); err != nil {
		return err
	}
	return s.replacePassword(ctx, by, u, password, false, requestID)
}

// ResetPassword gives a user a random temporary password, valid 72 h, and returns it, this once. It ends their
// sessions and clears every counter of the account. The last administrator with a password of their own can't
// be reset (core.ErrLastAdmin): they would have 72 h left; SetPassword is for them.
func (s *Service) ResetPassword(ctx context.Context, by core.Actor, u core.User, requestID string) (string, error) {
	password, err := newTemporaryPassword()
	if err != nil {
		return "", err
	}
	if err := s.replacePassword(ctx, by, u, password, true, requestID); err != nil {
		return "", err
	}
	return password, nil
}

func (s *Service) replacePassword(ctx context.Context, by core.Actor, u core.User, password string, temporary bool, requestID string) error {
	h, err := s.hash(ctx, true, password)
	if err != nil {
		return err
	}
	err = s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		// The counters come first, as in a sign-in (the lock order of queries/auth.sql).
		if err := tx.ClearAccountFailures(ctx, accountKey(u.Email)); err != nil {
			return err
		}
		able, err := admins(ctx, tx)
		if err != nil {
			return err
		}
		if _, err := tx.UserForUpdate(ctx, u.ID); err != nil {
			return err
		}
		var until *time.Time
		if temporary {
			if len(able) == 1 && able[0] == u.ID {
				return core.ErrLastAdmin
			}
			now, err := s.now(ctx, tx)
			if err != nil {
				return err
			}
			t := now.Add(temporaryFor)
			until = &t
		}
		old, found, err := tx.Password(ctx, u.Email) // the user's row is held, and so is the version
		if err != nil {
			return err
		}
		if !found {
			old.Version = 0
		}
		if _, ok, err := tx.SetPassword(ctx, u.ID, h, until, old.Version); err != nil {
			return err
		} else if !ok {
			return errChanged
		}
		if _, err := tx.CloseUserSessions(ctx, u.ID); err != nil {
			return err
		}
		return audit(ctx, tx, by, "user.password_reset", u.ID, requestID, map[string]any{"temporary": temporary})
	})
	if err == nil {
		s.cache.dropUser(u.ID)
	}
	return err
}

// signInLive is how recent the heartbeat of a node must be for the node to count (#60 §4).
const signInLive = time.Minute

// NodesWithoutProxies names the live nodes whose server.trusted_proxies isn't set. Sign-in can't be required
// while there is one: behind a proxy all clients would share one address there, and one of them could keep
// out everybody else.
func NodesWithoutProxies(ctx context.Context, db *store.Db) ([]string, error) {
	return db.LiveMembersLacking(ctx, core.CapTrustedProxies, signInLive)
}

// hostMismatchSeen is how long a request whose Origin wasn't its Host is reported.
const hostMismatchSeen = 24 * time.Hour

// SawHostMismatch notes such a request; the heartbeat carries HostMismatchAt to the other nodes and commands.
func (s *Service) SawHostMismatch(at time.Time) { s.hostMismatch.Store(at.UnixMilli()) }

// HostMismatchAt is when the last one came; the zero time is never.
func (s *Service) HostMismatchAt() time.Time {
	if ms := s.hostMismatch.Load(); ms > 0 {
		return time.UnixMilli(ms)
	}
	return time.Time{}
}

// NodesWithHostMismatch names the live nodes that got one in the last 24 hours, since their start. While sign-in is
// on they refuse such requests, so a proxy there has to pass on Host first.
func NodesWithHostMismatch(ctx context.Context, db *store.Db) ([]string, error) {
	return db.LiveMembersHostMismatch(ctx, signInLive, hostMismatchSeen)
}
