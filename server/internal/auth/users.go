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
		return core.User{}, ErrRole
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
		return insertUser(ctx, tx, by, u, h, nil, requestID)
	})
	return u, err
}

func insertUser(ctx context.Context, tx *store.OrgTx, by core.Actor, u core.User, hash string, until *time.Time, requestID string) error {
	if err := tx.InsertUser(ctx, u); err != nil {
		return err
	}
	if _, ok, err := tx.SetPassword(ctx, u.ID, hash, until, 0); err != nil {
		return err
	} else if !ok {
		return errChanged
	}
	return audit(ctx, tx, by, "user.create", u.ID, requestID, map[string]any{"name": u.Name, "role": u.Role, "temporary": until != nil})
}

// InviteUser adds a user with a temporary password, valid 72 h, and returns it, this once. n.Password isn't read. own may be nil.
func (s *Service) InviteUser(ctx context.Context, by core.Actor, own *OwnPassword, n NewUser, requestID string) (core.UserView, string, error) {
	u, err := n.Check()
	if err != nil {
		return core.UserView{}, "", err
	}
	if u.ID, err = core.NewID(); err != nil {
		return core.UserView{}, "", fmt.Errorf("auth: user id: %w", err)
	}
	var out core.UserView
	var password string
	err = s.proven(ctx, by, own, func(p *proof) error {
		var h string
		var err error
		if password, h, err = s.temporary(ctx); err != nil {
			return err
		}
		return s.changing(ctx, by, p, func(ctx context.Context, tx *store.OrgTx) error {
			if _, err := admins(ctx, tx, by); err != nil {
				return err
			}
			until, err := s.temporaryUntil(ctx, tx)
			if err != nil {
				return err
			}
			if err := insertUser(ctx, tx, by, u, h, until, requestID); err != nil {
				return err
			}
			out, err = s.view(ctx, tx, by, u.ID)
			return err
		})
	})
	if err != nil {
		return core.UserView{}, "", err
	}
	return out, password, nil
}

// temporary is a new temporary password and its hash.
func (s *Service) temporary(ctx context.Context) (string, string, error) {
	password, err := newTemporaryPassword()
	if err != nil {
		return "", "", err
	}
	h, err := s.hash(ctx, true, password)
	if err != nil {
		return "", "", err
	}
	return password, h, nil
}

func (s *Service) temporaryUntil(ctx context.Context, tx *store.OrgTx) (*time.Time, error) {
	now, err := s.now(ctx, tx)
	if err != nil {
		return nil, err
	}
	t := now.Add(temporaryFor)
	return &t, nil
}

// UserViews lists the users by e-mail, as the administrator by sees them. Somebody who is no active administrator any
// more gets core.ErrNotAdmin, as in a change.
func (s *Service) UserViews(ctx context.Context, by core.Actor) ([]core.UserView, error) {
	var out []core.UserView
	err := s.o.DB.TxWith(ctx, s.o.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = s.views(ctx, tx, by)
		if err == nil && !command(by) && (by.Kind != core.ActorUser || by.Token != uuid.Nil || !slices.ContainsFunc(out, func(v core.UserView) bool { return v.ID == by.ID && ableAdmin(v) })) {
			out, err = nil, core.ErrNotAdmin
		}
		return err
	})
	return out, err
}

func (s *Service) views(ctx context.Context, tx *store.OrgTx, by core.Actor) ([]core.UserView, error) {
	us, err := tx.Users(ctx)
	if err != nil {
		return nil, err
	}
	ids, err := tx.OwnPasswords(ctx)
	if err != nil {
		return nil, err
	}
	until, err := tx.TemporaryPasswords(ctx)
	if err != nil {
		return nil, err
	}
	now, err := s.now(ctx, tx)
	if err != nil {
		return nil, err
	}
	boards, err := tx.PersonalBoards(ctx)
	if err != nil {
		return nil, err
	}
	events, err := tx.UserEvents(ctx)
	if err != nil {
		return nil, err
	}
	of := map[uuid.UUID][]store.UserEvent{}
	for _, e := range events {
		of[e.User] = append(of[e.User], e)
	}
	own := make(map[uuid.UUID]bool, len(ids))
	for _, id := range ids {
		own[id] = true
	}
	out, able := make([]core.UserView, 0, len(us)), 0
	for _, u := range us {
		v := core.UserView{User: u, Password: core.PasswordExpired, Boards: boards[u.ID]}
		resetOf(&v, by, of[u.ID])
		if t, ok := until[u.ID]; ok {
			v.TemporaryUntil = &t
			if now.Before(t) {
				v.Password = core.PasswordTemporary
			}
		}
		if own[u.ID] {
			v.Password = core.PasswordOwn
		}
		if ableAdmin(v) {
			able++
		}
		out = append(out, v)
	}
	for i := range out {
		switch {
		case able == 1 && ableAdmin(out[i]):
			out[i].Kept = core.KeptLastAdmin
		case ownAccount(by, out[i].ID):
			out[i].Kept = core.KeptSelf
		}
	}
	return out, nil
}

// resetOf sets PasswordResetAt, ResetWhileAway and ResetByCaller of a user from their events, the newest first. It goes back from how they are now.
//
// The log is kept for a time only. A disabling that isn't in it is older than all that is. That somebody was an administrator is known only from the
// event that ended it: when that has gone, ResetWhileAway is false, and the time of the reset is all there is.
func resetOf(u *core.UserView, by core.Actor, events []store.UserEvent) {
	var reset, disabled, admin time.Time // admin: when they stopped being an active administrator
	isAdmin := func(role string, active bool) bool { return active && role == core.RoleAdmin }
	role, active := u.Role, u.Active
	for _, e := range events {
		if e.Reset && reset.IsZero() {
			reset, u.ResetByCaller = e.At, by.Kind == core.ActorUser && e.By == by.ID
		}
		wasRole, wasActive := role, active
		if e.OldRole != "" {
			wasRole = e.OldRole
		}
		if e.Active != nil {
			wasActive = !*e.Active
			if wasActive && !u.Active && disabled.IsZero() {
				disabled = e.At
			}
		}
		if admin.IsZero() && !isAdmin(u.Role, u.Active) && isAdmin(wasRole, wasActive) {
			admin = e.At
		}
		role, active = wasRole, wasActive
	}
	if reset.IsZero() {
		return
	}
	u.PasswordResetAt = &reset
	u.ResetWhileAway = !u.Active && reset.After(disabled) || !admin.IsZero() && reset.After(admin)
}

// view is one user, as views has them.
func (s *Service) view(ctx context.Context, tx *store.OrgTx, by core.Actor, id uuid.UUID) (core.UserView, error) {
	vs, err := s.views(ctx, tx, by)
	if err != nil {
		return core.UserView{}, err
	}
	if i := slices.IndexFunc(vs, func(v core.UserView) bool { return v.ID == id }); i >= 0 {
		return vs[i], nil
	}
	return core.UserView{}, core.ErrUserNotFound
}

// ableAdmin: an active administrator with a password of their own, who can always sign in.
func ableAdmin(v core.UserView) bool {
	return v.Active && v.Role == core.RoleAdmin && v.Password == core.PasswordOwn
}

func ownAccount(by core.Actor, id uuid.UUID) bool { return by.Kind == core.ActorUser && by.ID == id }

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
// administrators until COMMIT: two of them can't take each other out. A user as by must be one of them, here and now:
// a session is answered from memory for 2 s, and for 60 while the database is away, and somebody whose access was just
// taken away, by a new temporary password too, mustn't use that time to give themselves another account. Else it is
// core.ErrNotAdmin, and so for whoever comes with a token, whatever the authoriser says.
func admins(ctx context.Context, tx *store.OrgTx, by core.Actor) ([]uuid.UUID, error) {
	active, err := tx.LockActiveAdmins(ctx)
	if err != nil {
		return nil, err
	}
	own, err := tx.OwnPasswords(ctx)
	if err != nil {
		return nil, err
	}
	able := slices.DeleteFunc(active, func(id uuid.UUID) bool { return !slices.Contains(own, id) })
	if !command(by) && (by.Kind != core.ActorUser || by.Token != uuid.Nil || !slices.Contains(able, by.ID)) {
		return nil, core.ErrNotAdmin
	}
	return able, nil
}

// command: a command on the server, which connects as the owner of the database. A request never comes as the system.
func command(by core.Actor) bool { return by.Kind == core.ActorSystem && by.Token == uuid.Nil }

// UserEdit is a change to a user; what is nil stays.
type UserEdit struct {
	Name, Role *string
	Active     *bool
}

// EditUser changes a user as an administrator sees them. etag is of the user as they were read: when they were changed
// since, nothing is written, and the error is a *core.UserChangedError with how they are now. Its other errors are
// ErrName, ErrRole, core.ErrUserNotFound, core.ErrNotAdmin, core.ErrOwnAccount, core.ErrLastAdmin and those of proven.
func (s *Service) EditUser(ctx context.Context, by core.Actor, own *OwnPassword, id uuid.UUID, etag int64, e UserEdit, requestID string) (core.UserView, error) {
	if e.Name != nil {
		name, err := normalName(*e.Name)
		if err != nil {
			return core.UserView{}, err
		}
		e.Name = &name
	}
	if e.Role != nil && !slices.Contains(core.Roles, *e.Role) {
		return core.UserView{}, ErrRole
	}
	var out core.UserView
	err := s.proven(ctx, by, own, func(p *proof) error {
		return s.changeUser(ctx, by, p, id, &etag, requestID, func(u *core.User) {
			if e.Name != nil {
				u.Name = *e.Name
			}
			if e.Role != nil {
				u.Role = *e.Role
			}
			if e.Active != nil {
				u.Active = *e.Active
			}
		}, &out)
	})
	return out, err
}

// unchanged refuses a change of a user who isn't any more as the caller read them; a nil etag asks nothing.
func (s *Service) unchanged(ctx context.Context, tx *store.OrgTx, by core.Actor, u core.User, etag *int64) error {
	if etag == nil || *etag == u.Etag {
		return nil
	}
	v, err := s.view(ctx, tx, by, u.ID)
	if err != nil {
		return err
	}
	return &core.UserChangedError{Current: v}
}

// changeUser writes a user's name, role and activity. It refuses with core.ErrLastAdmin what would leave no active
// administrator with a password of their own; a temporary one doesn't count. out, if not nil, is the user after it.
func (s *Service) changeUser(ctx context.Context, by core.Actor, p *proof, id uuid.UUID, etag *int64, requestID string, edit func(*core.User), out *core.UserView) error {
	err := s.changing(ctx, by, p, func(ctx context.Context, tx *store.OrgTx) error {
		able, err := admins(ctx, tx, by)
		if err != nil {
			return err
		}
		old, err := tx.UserForUpdate(ctx, id)
		if err != nil {
			return err
		}
		if err := s.unchanged(ctx, tx, by, old, etag); err != nil {
			return err
		}
		u := old
		edit(&u)
		if u != old {
			if err := s.write(ctx, tx, by, old, u, able, requestID); err != nil {
				return err
			}
		}
		if out != nil {
			*out, err = s.view(ctx, tx, by, id)
		}
		return err
	})
	if err == nil {
		s.dropUser(id)
	}
	return err
}

func (s *Service) write(ctx context.Context, tx *store.OrgTx, by core.Actor, old, u core.User, able []uuid.UUID, requestID string) error {
	wasAdmin, isAdmin := old.Active && old.Role == core.RoleAdmin, u.Active && u.Role == core.RoleAdmin
	if wasAdmin && !isAdmin && !slices.ContainsFunc(able, func(a uuid.UUID) bool { return a != u.ID }) {
		return core.ErrLastAdmin
	}
	if ownAccount(by, u.ID) && (u.Role != old.Role || u.Active != old.Active) {
		return core.ErrOwnAccount
	}
	if err := tx.UpdateUser(ctx, u); err != nil {
		return err
	}
	diff := map[string]any{}
	if u.Name != old.Name {
		diff["name"] = []string{old.Name, u.Name}
	}
	if u.Role != old.Role {
		diff["role"] = []string{old.Role, u.Role}
	}
	if u.Active != old.Active {
		diff["active"] = u.Active
	}
	if old.Active && !u.Active {
		if _, err := tx.CloseUserSessions(ctx, u.ID); err != nil {
			return err
		}
		if err := tx.ForgetDevices(ctx, u.ID); err != nil {
			return err
		}
	}
	return audit(ctx, tx, by, "user.update", u.ID, requestID, diff)
}

// SetRole gives a user another role.
func (s *Service) SetRole(ctx context.Context, by core.Actor, id uuid.UUID, role, requestID string) error {
	if !slices.Contains(core.Roles, role) {
		return ErrRole
	}
	return s.changeUser(ctx, by, nil, id, nil, requestID, func(u *core.User) { u.Role = role }, nil)
}

// SetActive disables a user, which ends their sessions and forgets their devices, or enables them again.
func (s *Service) SetActive(ctx context.Context, by core.Actor, id uuid.UUID, active bool, requestID string) error {
	return s.changeUser(ctx, by, nil, id, nil, requestID, func(u *core.User) { u.Active = active }, nil)
}

// SetPassword gives a user an own password: the way back in from the server. It ends their sessions and clears
// every counter of the account.
func (s *Service) SetPassword(ctx context.Context, by core.Actor, u core.User, password, requestID string) error {
	if err := CheckPassword(password, u.Email, u.Name); err != nil {
		return err
	}
	h, err := s.hash(ctx, true, password)
	if err != nil {
		return err
	}
	_, err = s.replacePassword(ctx, by, nil, u, h, false, nil, requestID, nil)
	return err
}

// Unlock forgets every wrong password for the account, so that the user needn't wait any more. What was counted of an address
// stays, since it may be for others.
func (s *Service) Unlock(ctx context.Context, by core.Actor, u core.User, requestID string) error {
	return s.changing(ctx, by, nil, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.ClearAccountFailures(ctx, accountKey(u.Email)); err != nil {
			return err
		}
		return audit(ctx, tx, by, "user.unlock", u.ID, requestID, nil)
	})
}

// ResetPassword gives a user a random temporary password, valid 72 h, and returns it, this once. It ends their
// sessions and clears every counter of the account. The last administrator with a password of their own can't
// be reset (core.ErrLastAdmin): they would have 72 h left; SetPassword is for them.
func (s *Service) ResetPassword(ctx context.Context, by core.Actor, u core.User, requestID string) (string, error) {
	password, h, err := s.temporary(ctx)
	if err != nil {
		return "", err
	}
	if _, err := s.replacePassword(ctx, by, nil, u, h, true, nil, requestID, nil); err != nil {
		return "", err
	}
	return password, nil
}

// ResetUser is ResetPassword for an administrator who read the user at etag, and returns too the live tokens that the user made for service
// accounts, which stay (MadeFor); its refusals are EditUser's.
func (s *Service) ResetUser(ctx context.Context, by core.Actor, own *OwnPassword, id uuid.UUID, etag int64, requestID string) (core.UserView, string, []core.TokenView, error) {
	var u core.User
	err := s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		u, err = tx.UserForUpdate(ctx, id) // the e-mail never changes, and it names the counters
		return err
	})
	var out core.UserView
	var password string
	var made []core.TokenView
	if err == nil {
		err = s.proven(ctx, by, own, func(p *proof) error {
			var h string
			var err error
			if password, h, err = s.temporary(ctx); err != nil {
				return err
			}
			made, err = s.replacePassword(ctx, by, p, u, h, true, &etag, requestID, &out)
			return err
		})
	}
	if err != nil {
		return core.UserView{}, "", nil, err
	}
	return out, password, made, nil
}

func (s *Service) replacePassword(ctx context.Context, by core.Actor, p *proof, u core.User, h string, temporary bool, etag *int64, requestID string, out *core.UserView) ([]core.TokenView, error) {
	var made []core.TokenView
	err := s.changing(ctx, by, p, func(ctx context.Context, tx *store.OrgTx) error {
		// The counters come first, as in a sign-in (the lock order of queries/auth.sql).
		if err := tx.ClearAccountFailures(ctx, accountKey(u.Email)); err != nil {
			return err
		}
		able, err := admins(ctx, tx, by)
		if err != nil {
			return err
		}
		now, err := tx.UserForUpdate(ctx, u.ID)
		if err != nil {
			return err
		}
		if err := s.unchanged(ctx, tx, by, now, etag); err != nil {
			return err
		}
		var until *time.Time
		if temporary {
			if len(able) == 1 && able[0] == u.ID {
				return core.ErrLastAdmin
			}
			if ownAccount(by, u.ID) {
				return core.ErrOwnAccount
			}
			if until, err = s.temporaryUntil(ctx, tx); err != nil {
				return err
			}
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
		// Somebody else may have used the account, and made tokens.
		if _, err := tx.RevokeUserTokens(ctx, u.ID); err != nil {
			return err
		}
		if err := tx.TouchUser(ctx, u.ID); err != nil {
			return err
		}
		if err := audit(ctx, tx, by, "user.password_reset", u.ID, requestID, map[string]any{"temporary": temporary}); err != nil {
			return err
		}
		if out == nil {
			return nil
		}
		all, err := tx.Tokens(ctx)
		if err != nil {
			return err
		}
		made = MadeFor(all, u.ID)
		*out, err = s.view(ctx, tx, by, u.ID)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.dropUser(u.ID)
	return made, nil
}

// Leavers is what becomes of the Personal boards of a disabled user, in the transaction of the change (boards.Service).
type Leavers interface {
	ShareLeaver(ctx context.Context, tx *store.OrgTx, by core.Actor, u core.User) (core.AreaShared, error)
	DeleteLeaver(ctx context.Context, tx *store.OrgTx, u core.User) (int64, error)
}

// ShareBoards moves the Personal area of a disabled user to Shared as one folder. etag is of the user as they were read. Its
// refusals are EditUser's, core.ErrUserActive and core.ErrNoPersonalBoards.
func (s *Service) ShareBoards(ctx context.Context, by core.Actor, l Leavers, id uuid.UUID, etag int64, requestID string) (core.UserView, core.AreaShared, error) {
	var a core.AreaShared
	v, err := s.leaver(ctx, by, id, etag, func(ctx context.Context, tx *store.OrgTx, u core.User) error {
		var err error
		if a, err = l.ShareLeaver(ctx, tx, by, u); err != nil {
			return err
		}
		return leaverAudit(ctx, tx, by, "user.boards_share", u.ID, requestID, a.Boards, a.Folder)
	})
	return v, a, err
}

// DeleteBoards deletes the Personal boards of a disabled user, and returns how many. Its refusals are ShareBoards'.
func (s *Service) DeleteBoards(ctx context.Context, by core.Actor, l Leavers, id uuid.UUID, etag int64, requestID string) (core.UserView, int64, error) {
	var n int64
	v, err := s.leaver(ctx, by, id, etag, func(ctx context.Context, tx *store.OrgTx, u core.User) error {
		var err error
		if n, err = l.DeleteLeaver(ctx, tx, u); err != nil {
			return err
		}
		return leaverAudit(ctx, tx, by, "user.boards_delete", u.ID, requestID, n, "")
	})
	return v, n, err
}

// leaverAudit appends the event of the n boards of the user that were shared into the folder, or deleted if that is "", with the first of them by title.
func leaverAudit(ctx context.Context, tx *store.OrgTx, by core.Actor, action string, user uuid.UUID, requestID string, n int64, folder string) error {
	list, err := tx.LeaverBoards(ctx, user, folder)
	if err != nil {
		return err
	}
	diff := map[string]any{"boards": n, "list": list}
	if folder != "" {
		diff["folder"] = folder
	}
	if more := n - int64(len(list)); more > 0 {
		diff["more"] = more
	}
	return audit(ctx, tx, by, action, user, requestID, diff)
}

func (s *Service) leaver(ctx context.Context, by core.Actor, id uuid.UUID, etag int64, f func(context.Context, *store.OrgTx, core.User) error) (core.UserView, error) {
	var out core.UserView
	err := s.changing(ctx, by, nil, func(ctx context.Context, tx *store.OrgTx) error {
		if _, err := admins(ctx, tx, by); err != nil {
			return err
		}
		u, err := tx.UserForUpdate(ctx, id)
		if err != nil {
			return err
		}
		if err := s.unchanged(ctx, tx, by, u, &etag); err != nil {
			return err
		}
		if u.Active {
			return core.ErrUserActive
		}
		if n, err := tx.PersonalBoards(ctx); err != nil {
			return err
		} else if n[id] == 0 {
			return core.ErrNoPersonalBoards
		}
		if err := f(ctx, tx, u); err != nil {
			return err
		}
		// Whoever has an older list open is told that these boards have gone.
		if err := tx.TouchUser(ctx, id); err != nil {
			return err
		}
		out, err = s.view(ctx, tx, by, id)
		return err
	})
	return out, err
}
