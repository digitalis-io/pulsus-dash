package auth

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options are a Service's dependencies.
type Options struct {
	DB     *store.Db
	Org    core.OrgID
	Logger *slog.Logger
	// Proxies is server.trusted_proxies.
	Proxies Proxies
	// On is the switch as read at start; from then on the service reads it itself.
	On bool
	// Registerer takes dash_sign_ins_total; nil registers nothing.
	Registerer prometheus.Registerer
	// Now is the clock of the counters and of temporary passwords; nil is the database's, which all nodes share.
	// Elapsed is the clock of the caches; nil is time.Now. Tests set them.
	Now, Elapsed func() time.Time
}

// Service is sign-in for one organisation in one process.
type Service struct {
	o       Options
	gate    *gate
	cache   *cache
	results *prometheus.CounterVec
}

// The refusals of a sign-in and of a password change.
var (
	// ErrSignIn: the e-mail or the password is wrong, or the user is disabled. It never says which.
	ErrSignIn = errors.New("auth: e-mail or password is wrong")
	// ErrChangeRequired: the temporary password is right, and an own one must come with it.
	ErrChangeRequired = errors.New("auth: an own password is required")
	// ErrNoProxies: server.trusted_proxies isn't set, so no one can sign in on this node.
	ErrNoProxies = errors.New("auth: server.trusted_proxies is not set")
	// ErrNoSession: the session doesn't exist, has ended, or its user is disabled.
	ErrNoSession = errors.New("auth: no session")
	// ErrUnavailable: the database doesn't answer and nothing recent is known.
	ErrUnavailable = errors.New("auth: the session can't be checked")
)

// ThrottledError refuses an attempt before the password is looked at.
type ThrottledError struct{ RetryAfter time.Duration }

func (e *ThrottledError) Error() string { return *new(string) }

// New returns the service. It reads nothing.
func New(o Options) (*Service, error) {
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	if o.Elapsed == nil {
		o.Elapsed = time.Now
	}
	s := &Service{o: o, gate: newGate(), results: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_sign_ins_total",
		Help: "Sign-ins and password changes, by result."}, []string{"result"})}
	s.cache = newCache(o)
	if o.Registerer != nil {
		if err := o.Registerer.Register(s.results); err != nil {
			return nil, fmt.Errorf("auth: metrics: %w", err)
		}
	}
	return s, nil
}

// Proxies is the setting the service was made with.
func (s *Service) Proxies() Proxies { return *new(Proxies) }

// Token is a cookie's value as the server reads it: 32 random bytes in base64url.
type Token struct {
	hash [32]byte
	ok   bool
}

// ParseToken reads a cookie's value. Any other value is a token nobody has.
func ParseToken(v string) Token { return *new(Token) }

// newToken makes a cookie's value and its hash, which alone is stored.
func newToken() (string, [32]byte, error) { return *new(string), *new([32]byte), *new(error) }

// SignIn is a request to sign in. New is an own password, read only when Password is a temporary one. Session is
// the session the browser already has; it ends, and its id is never used for the new one.
type SignIn struct {
	Email, Password, New string
	Address              netip.Addr
	Device, Session      Token
	RequestID            string
}

// SignedIn is an opened session: the values of the two cookies. Device is "" when the browser keeps its own.
type SignedIn struct {
	User            uuid.UUID
	Session, Device string
}

// attempt is a counted attempt whose password is still to be checked.
type attempt struct {
	email    string
	at       time.Time // when it was counted
	pw       store.PasswordRow
	usable   bool // the user is active and the password not an expired temporary one
	known    bool // the device
	reason   string
	device   Token
	counters []counted
}

// now is the counters' clock, in the database's precision.
func (s *Service) now(ctx context.Context, tx *store.OrgTx) (time.Time, error) {
	return *new(time.Time), *new(error)
}

// begin counts an attempt before its password is checked, or refuses it with a ThrottledError, which counts
// nothing. An e-mail that nobody has is held to the same counters.
func (s *Service) begin(ctx context.Context, email string, addr netip.Addr, device Token) (*attempt, error) {
	return *new(*attempt), *new(error)
}

// settle takes the attempt back; a success also clears the counters of this account and address or device, but
// never the totals of the address and of the account.
func (a *attempt) settle(ctx context.Context, tx *store.OrgTx, success bool) error {
	return *new(error)
}

// takeBack undoes the count of an attempt that wasn't decided. It runs even when the client has gone.
func (s *Service) takeBack(ctx context.Context, a *attempt, success bool) {}

// check runs argon2id once, whatever is stored. It takes the attempt back when it can't run.
func (s *Service) check(ctx context.Context, a *attempt, password string) (bool, error) {
	return *new(bool), *new(error)
}

// hash is a new password's hash, through the gate.
func (s *Service) hash(ctx context.Context, known bool, password string) (string, error) {
	return *new(string), *new(error)
}

// result counts and logs how an attempt ended: never what was typed. An address is logged with a refusal, so
// that an operator can shut it out.
func (s *Service) result(ctx context.Context, r, reason string, addr netip.Addr, requestID string) {}

// refused reports err's result and returns err.
func (s *Service) refused(ctx context.Context, err error, reason string, addr netip.Addr, requestID string) error {
	return *new(error)
}

// errChanged: the user or the password changed between the check and the write; nothing was written.
var errChanged = errors.New("auth: changed meanwhile")

// SignIn checks the password and opens a session. Its errors are ErrSignIn, ErrChangeRequired, ErrNoProxies,
// ErrBusy, *ThrottledError, *WeakError, or the database's.
func (s *Service) SignIn(ctx context.Context, in SignIn) (SignedIn, error) {
	return *new(SignedIn), *new(error)
}

func (s *Service) signIn(ctx context.Context, a *attempt, in SignIn) (SignedIn, error) {
	return *new(SignedIn), *new(error)
}

// ownPassword checks and hashes the own password that replaces a temporary one. The temporary one was right, so
// a refusal here doesn't count as a failure.
func (s *Service) ownPassword(ctx context.Context, a *attempt, password, temporary string) (string, error) {
	return *new(string), *new(error)
}

func (s *Service) nameOf(ctx context.Context, user uuid.UUID) (string, error) {
	return *new(string), *new(error)
}

// open opens a session under a new random id and notes the device. A device cookie is kept only when this server
// has given it to somebody here, so nobody can plant one; else there is a new one.
func (s *Service) open(ctx context.Context, tx *store.OrgTx, user uuid.UUID, version int64, addr netip.Addr, device Token) (SignedIn, error) {
	return *new(SignedIn), *new(error)
}

// rehash replaces a hash that costs less than new ones do. It is best effort: the next sign-in tries again.
func (s *Service) rehash(ctx context.Context, a *attempt, password string) {}

// ErrWrongPassword: the current password given for a change is wrong.
var ErrWrongPassword = errors.New("auth: the current password is wrong")

// Change is a signed-in user's new password.
type Change struct {
	Session      *Session
	Current, New string
	Address      netip.Addr
	Device       Token
	RequestID    string
}

// ChangePassword sets the user's own password, ends all their sessions and opens a new one for this browser. A wrong
// current password counts as a failed sign-in does. Its errors are ErrWrongPassword, ErrNoSession and those of
// SignIn but ErrSignIn and ErrChangeRequired.
func (s *Service) ChangePassword(ctx context.Context, in Change) (SignedIn, error) {
	return *new(SignedIn), *new(error)
}

func (s *Service) change(ctx context.Context, a *attempt, in Change) (SignedIn, error) {
	return *new(SignedIn), *new(error)
}

// SignOut ends the session, or with everywhere every session of its user. There may be none: then nothing is done.
func (s *Service) SignOut(ctx context.Context, t Token, everywhere bool, requestID string) error {
	return *new(error)
}

// Ready says whether there is an active administrator who could sign in.
func (s *Service) Ready(ctx context.Context) (bool, error) { return *new(bool), *new(error) }

// Prune deletes what has run out, now and then every hour until ctx ends. Every node does it.
func (s *Service) Prune(ctx context.Context, every time.Duration) {}
