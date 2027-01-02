package store

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The statements of sign-in (#60, T11 §4.2, ADR-0089). Password hashes and sessions are reached only through the
// auth_* definer functions of migration 48 (T11-027); those that run before an organisation is known are in db.go. No error carries a hash or a session's hash.

// PasswordRow is the stored password of one e-mail: its PHC string, the version a write must name, and, for a
// temporary password, until when it is valid.
type PasswordRow struct {
	User           uuid.UUID
	Active         bool
	Hash           string
	Version        int64
	TemporaryUntil *time.Time
}

// SessionRow is a live session and who it belongs to. TouchDue: its idle expiry should be moved.
type SessionRow struct {
	Org               core.OrgID
	User              uuid.UUID
	Name, Email, Role string
	AuthTime          time.Time
	AbsoluteExpiry    time.Time
	TouchDue          bool
}

// NewSession is a session to open: only while the password's version is still PasswordVersion.
type NewSession struct {
	User            uuid.UUID
	PasswordVersion int64
	SIDHash         [32]byte
	IP              netip.Addr
}

// FailureCounter is one counter of failed sign-ins; its key and, but for an address's, its account are hashes.
type FailureCounter struct {
	Key      [32]byte
	Account  []byte
	Failures int64
	First    time.Time
	Next     time.Time
}

func authErr(op string, err error) error {
	if err != nil {
		return fmt.Errorf("store: %s: %w", op, err)
	}
	return nil
}

func pgUserTime(t pgtype.Timestamptz) *time.Time {
	if !t.Valid {
		return nil
	}
	return &t.Time
}

// pgAddr is an address for an inet column, null when it isn't known.
func pgAddr(a netip.Addr) *netip.Addr {
	if !a.IsValid() {
		return nil
	}
	a = a.WithZone("")
	return &a
}

// AuthPruned is what one PruneAuth deleted.
type AuthPruned struct{ Sessions, Failures, Devices int64 }

// AuthClock is the database's clock now, not the start of the transaction.
func (t *OrgTx) AuthClock(ctx context.Context) (time.Time, error) {
	v, err := t.q.AuthClock(ctx)
	return v.Time, authErr("clock", err)
}

// Users lists the organisation's users by e-mail.
func (t *OrgTx) Users(ctx context.Context) ([]core.User, error) {
	rows, err := t.q.ListUsers(ctx, pgUUID(t.org))
	if err != nil {
		return nil, authErr("list users", err)
	}
	out := make([]core.User, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.User{ID: uuid.UUID(r.ID.Bytes), Email: r.Email, Name: r.DisplayName, Role: r.Role, Active: r.Active,
			Etag: r.Etag, CreatedAt: r.CreatedAt.Time, LastSignInAt: pgUserTime(r.LastSignInAt)})
	}
	return out, nil
}

// UserByEmail is the user of an e-mail in its normal form, or core.ErrUserNotFound.
func (t *OrgTx) UserByEmail(ctx context.Context, email string) (core.User, error) {
	r, err := t.q.UserByEmail(ctx, dbgen.UserByEmailParams{OrgID: pgUUID(t.org), Email: email})
	if errors.Is(err, pgx.ErrNoRows) {
		return core.User{}, core.ErrUserNotFound
	}
	if err != nil {
		return core.User{}, authErr("user by e-mail", err)
	}
	return core.User{ID: uuid.UUID(r.ID.Bytes), Email: r.Email, Name: r.DisplayName, Role: r.Role, Active: r.Active,
		Etag: r.Etag, CreatedAt: r.CreatedAt.Time, LastSignInAt: pgUserTime(r.LastSignInAt)}, nil
}

// UserForUpdate reads a user and holds the row until COMMIT, or returns core.ErrUserNotFound.
func (t *OrgTx) UserForUpdate(ctx context.Context, id uuid.UUID) (core.User, error) {
	r, err := t.q.UserForUpdate(ctx, dbgen.UserForUpdateParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if errors.Is(err, pgx.ErrNoRows) {
		return core.User{}, core.ErrUserNotFound
	}
	if err != nil {
		return core.User{}, authErr("user for update", err)
	}
	return core.User{ID: uuid.UUID(r.ID.Bytes), Email: r.Email, Name: r.DisplayName, Role: r.Role, Active: r.Active,
		Etag: r.Etag, CreatedAt: r.CreatedAt.Time, LastSignInAt: pgUserTime(r.LastSignInAt)}, nil
}

// InsertUser adds an active user, or returns core.ErrUserExists for an e-mail that is taken.
func (t *OrgTx) InsertUser(ctx context.Context, u core.User) error {
	err := t.q.InsertUser(ctx, dbgen.InsertUserParams{OrgID: pgUUID(t.org), ID: pgUUID(u.ID), Email: u.Email, DisplayName: u.Name, Role: u.Role})
	if UniqueConstraint(err) == "users_email" {
		return core.ErrUserExists
	}
	return authErr("insert user", err)
}

// UpdateUser writes the name, the role and whether the user is active, and moves the etag.
func (t *OrgTx) UpdateUser(ctx context.Context, u core.User) error {
	n, err := t.q.UpdateUser(ctx, dbgen.UpdateUserParams{OrgID: pgUUID(t.org), ID: pgUUID(u.ID), DisplayName: u.Name, Role: u.Role, Active: u.Active})
	if err == nil && n == 0 {
		return core.ErrUserNotFound
	}
	return authErr("update user", err)
}

// TouchUser moves the etag of a user of whom something else changed: the password, or their boards.
func (t *OrgTx) TouchUser(ctx context.Context, id uuid.UUID) error {
	return authErr("touch user", t.q.TouchUser(ctx, dbgen.TouchUserParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}))
}

// LockUserChanges waits for the other changes of the organisation's users and holds them off until COMMIT.
func (t *OrgTx) LockUserChanges(ctx context.Context) error {
	return authErr("lock changes of users", t.q.LockUserChanges(ctx, pgUUID(t.org)))
}

// LockActiveAdmins returns the ids of the active administrators and holds their rows until COMMIT.
func (t *OrgTx) LockActiveAdmins(ctx context.Context) ([]uuid.UUID, error) {
	rows, err := t.q.LockActiveAdmins(ctx, pgUUID(t.org))
	if err != nil {
		return nil, authErr("lock administrators", err)
	}
	out := make([]uuid.UUID, 0, len(rows))
	for _, r := range rows {
		out = append(out, uuid.UUID(r.Bytes))
	}
	return out, nil
}

// HasActiveAdmin says whether the organisation has an active administrator.
func (t *OrgTx) HasActiveAdmin(ctx context.Context) (bool, error) {
	ok, err := t.q.HasActiveAdmin(ctx, pgUUID(t.org))
	return ok, authErr("active administrator", err)
}

// OwnPasswords returns the users who have a password of their own, not a temporary one.
func (t *OrgTx) OwnPasswords(ctx context.Context) ([]uuid.UUID, error) {
	rows, err := t.tx.Query(ctx, "SELECT x FROM public.auth_own_passwords() AS x")
	if err != nil {
		return nil, authErr("own passwords", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	return out, authErr("own passwords", err)
}

// TemporaryPasswords returns until when each temporary password is valid. The hashes stay in the database.
func (t *OrgTx) TemporaryPasswords(ctx context.Context) (map[uuid.UUID]time.Time, error) {
	rows, err := t.tx.Query(ctx, `SELECT u.id, p.temporary_until FROM public.users u CROSS JOIN LATERAL public.auth_password(u.email) p
		WHERE u.org_id = $1 AND u.id NOT IN (SELECT public.auth_own_passwords()) AND p.temporary_until IS NOT NULL`, pgUUID(t.org))
	if err != nil {
		return nil, authErr("temporary passwords", err)
	}
	out := map[uuid.UUID]time.Time{}
	var id uuid.UUID
	var until time.Time
	_, err = pgx.ForEachRow(rows, []any{&id, &until}, func() error { out[id] = until; return nil })
	return out, authErr("temporary passwords", err)
}

// Password reads the password of one e-mail; false when nobody has it.
func (t *OrgTx) Password(ctx context.Context, email string) (PasswordRow, bool, error) {
	var p PasswordRow
	var until pgtype.Timestamptz
	err := t.tx.QueryRow(ctx, "SELECT user_id, active, hash, version, temporary_until FROM public.auth_password($1)", email).
		Scan(&p.User, &p.Active, &p.Hash, &p.Version, &until)
	if errors.Is(err, pgx.ErrNoRows) {
		return PasswordRow{}, false, nil
	}
	p.TemporaryUntil = pgUserTime(until)
	return p, err == nil, authErr("password", err)
}

// SetPassword writes a hash if the stored version is still expected (0: none yet). It returns the new version, and
// false when the version was another one and nothing was written.
func (t *OrgTx) SetPassword(ctx context.Context, user uuid.UUID, hash string, temporaryUntil *time.Time, expected int64) (int64, bool, error) {
	var v pgtype.Int8
	err := t.tx.QueryRow(ctx, "SELECT public.auth_set_password($1, $2, $3, $4)", user, hash, temporaryUntil, expected).Scan(&v)
	return v.Int64, err == nil && v.Valid, authErr("set password", err)
}

// OpenSession opens a session; false when the user is disabled or the password was changed since it was read.
func (t *OrgTx) OpenSession(ctx context.Context, s NewSession) (bool, error) {
	var ok bool
	err := t.tx.QueryRow(ctx, "SELECT public.auth_open_session($1, $2, $3, $4, $5)", pgUUID(t.org), s.User, s.PasswordVersion, s.SIDHash[:], pgAddr(s.IP)).Scan(&ok)
	return ok, authErr("open session", err)
}

// CloseSession ends one session; false when there was none.
func (t *OrgTx) CloseSession(ctx context.Context, sidHash [32]byte) (bool, error) {
	var ok bool
	err := t.tx.QueryRow(ctx, "SELECT public.auth_close_session($1)", sidHash[:]).Scan(&ok)
	return ok, authErr("close session", err)
}

// CloseUserSessions ends every session of a user.
func (t *OrgTx) CloseUserSessions(ctx context.Context, user uuid.UUID) (int64, error) {
	var n int64
	err := t.tx.QueryRow(ctx, "SELECT public.auth_close_user_sessions($1, $2, NULL)", pgUUID(t.org), user).Scan(&n)
	return n, authErr("close sessions", err)
}

// KnownDevice says whether the user has signed in on the device in the last 180 days.
func (t *OrgTx) KnownDevice(ctx context.Context, user uuid.UUID, device [32]byte) (bool, error) {
	ok, err := t.q.KnownDevice(ctx, dbgen.KnownDeviceParams{OrgID: pgUUID(t.org), UserID: pgUUID(user), DeviceHash: device[:]})
	return ok, authErr("known device", err)
}

// IssuedDevice says whether anyone in the organisation has signed in on the device.
func (t *OrgTx) IssuedDevice(ctx context.Context, device [32]byte) (bool, error) {
	ok, err := t.q.IssuedDevice(ctx, dbgen.IssuedDeviceParams{OrgID: pgUUID(t.org), DeviceHash: device[:]})
	return ok, authErr("issued device", err)
}

// SaveKnownDevice notes that the user has just signed in on the device.
func (t *OrgTx) SaveKnownDevice(ctx context.Context, user uuid.UUID, device [32]byte) error {
	return authErr("save device", t.q.SaveKnownDevice(ctx, dbgen.SaveKnownDeviceParams{OrgID: pgUUID(t.org), UserID: pgUUID(user), DeviceHash: device[:]}))
}

// ForgetDevices forgets every device of the user.
func (t *OrgTx) ForgetDevices(ctx context.Context, user uuid.UUID) error {
	return authErr("forget devices", t.q.ForgetDevices(ctx, dbgen.ForgetDevicesParams{OrgID: pgUUID(t.org), UserID: pgUUID(user)}))
}

// LockFailures fills in the counters by their keys, making those that are missing at zero, and holds them until
// COMMIT: attempts at the same time count one after another.
func (t *OrgTx) LockFailures(ctx context.Context, cs []FailureCounter) error {
	keys, accounts := make([][]byte, 0, len(cs)), make([][]byte, 0, len(cs))
	at := make(map[[32]byte]int, len(cs))
	for i, c := range cs {
		keys, accounts = append(keys, c.Key[:]), append(accounts, c.Account)
		at[c.Key] = i
	}
	if err := t.q.LockSignInKeys(ctx, dbgen.LockSignInKeysParams{OrgID: pgUUID(t.org), Keys: keys}); err != nil {
		return authErr("lock counters", err)
	}
	// A counter can be deleted between the two statements (a new password, an unlock): it is made again.
	for range 5 {
		if err := t.q.InsertSignInFailures(ctx, dbgen.InsertSignInFailuresParams{OrgID: pgUUID(t.org), Keys: keys, Accounts: accounts}); err != nil {
			return authErr("make counters", err)
		}
		rows, err := t.q.LockSignInFailures(ctx, dbgen.LockSignInFailuresParams{OrgID: pgUUID(t.org), Keys: keys})
		if err != nil {
			return authErr("lock counters", err)
		}
		if len(rows) != len(cs) {
			continue
		}
		for _, r := range rows {
			c := &cs[at[[32]byte(r.Key)]]
			c.Failures, c.First, c.Next = r.Failures, r.FirstAt.Time, r.NextAt.Time
		}
		return nil
	}
	return errors.New("store: lock counters: a counter keeps going away")
}

// SaveFailure writes a counter that LockFailures holds; one of no failures is deleted.
func (t *OrgTx) SaveFailure(ctx context.Context, c FailureCounter) error {
	if c.Failures <= 0 {
		return authErr("delete counter", t.q.DeleteSignInFailure(ctx, dbgen.DeleteSignInFailureParams{OrgID: pgUUID(t.org), Key: c.Key[:]}))
	}
	return authErr("save counter", t.q.SaveSignInFailure(ctx, dbgen.SaveSignInFailureParams{OrgID: pgUUID(t.org), Key: c.Key[:], Failures: c.Failures,
		FirstAt: pgtype.Timestamptz{Time: c.First, Valid: true}, NextAt: pgtype.Timestamptz{Time: c.Next, Valid: true}}))
}

// ClearAccountFailures deletes every counter of one account.
func (t *OrgTx) ClearAccountFailures(ctx context.Context, account [32]byte) error {
	return authErr("clear counters", t.q.ClearAccountFailures(ctx, dbgen.ClearAccountFailuresParams{OrgID: pgUUID(t.org), Account: account[:]}))
}

// PersonalBoards is how many live boards each user has in Personal: numbers only, whoever the viewer is.
func (t *OrgTx) PersonalBoards(ctx context.Context) (map[uuid.UUID]int64, error) {
	rows, err := t.tx.Query(ctx, "SELECT owner_id, boards FROM public.personal_board_counts()")
	if err != nil {
		return nil, authErr("personal boards", err)
	}
	out := map[uuid.UUID]int64{}
	var id uuid.UUID
	var n int64
	_, err = pgx.ForEachRow(rows, []any{&id, &n}, func() error { out[id] = n; return nil })
	return out, authErr("personal boards", err)
}

// SignInOn reads the switch in the transaction, from its snapshot or its latest statement's.
func (t *OrgTx) SignInOn(ctx context.Context) (bool, error) {
	since, err := t.SignInSince(ctx)
	return since != nil, err
}

// SignInSince is when sign-in was turned on, nil while it is off.
func (t *OrgTx) SignInSince(ctx context.Context) (*time.Time, error) {
	since, err := t.q.SignInSince(ctx)
	return pgUserTime(since), authErr("sign-in switch", err)
}

// LockSignInSwitch reads the switch and holds it until COMMIT; for the owner only, as the two after it.
func (t *OrgTx) LockSignInSwitch(ctx context.Context) (*time.Time, error) {
	since, err := t.q.LockSignInSwitch(ctx)
	return pgUserTime(since), authErr("lock sign-in switch", err)
}

// SetSignIn turns the switch.
func (t *OrgTx) SetSignIn(ctx context.Context, on bool) error {
	return authErr("set sign-in switch", t.q.SetSignIn(ctx, on))
}

// DeleteSessions ends every session of the organisation.
func (t *OrgTx) DeleteSessions(ctx context.Context) (int64, error) {
	n, err := t.q.DeleteSessions(ctx, pgUUID(t.org))
	return n, authErr("delete sessions", err)
}

// LiveMembers is Db.LiveMembers in the transaction.
func (t *OrgTx) LiveMembers(ctx context.Context, live, seen time.Duration) ([]core.LiveMember, error) {
	return liveMembers(ctx, t.q, live, seen)
}
