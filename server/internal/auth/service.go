package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"slices"
	"sync/atomic"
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
	// DeviceKeys tag the cookies of known browsers (DeviceKeyLabel): the first makes tags, all check them. Without any,
	// a known browser has no places of its own.
	DeviceKeys [][]byte
	// KEK and ExtraKEKs are the ids of the keys they were made from, for the other nodes to compare (Stats).
	KEK       string
	ExtraKEKs []string
	// PublicURL is server.public_url; the other nodes learn only whether browsers keep a session there (Stats).
	PublicURL string
	// Refused is told of each refused password and access token; it must not wait for anything. Nil is nobody.
	Refused func(core.Refusal)
	// Registerer takes dash_sign_ins_total; nil registers nothing.
	Registerer prometheus.Registerer
	// Now is the clock of the counters and of temporary passwords; nil is the database's, which all nodes share.
	// Elapsed is the clock of the caches; nil is time.Now. Tests set them.
	Now, Elapsed func() time.Time
}

// Service is sign-in for one organisation in one process.
type Service struct {
	o    Options
	gate *gate
	// attempts bound the connections of sign-ins, lookups those of questions about sessions.
	attempts, lookups *places
	perAddress        *lanes    // of the attempts
	refusals          *refusals // of the counters, remembered for a moment
	accounts          *accounts
	doubtful          *places      // attempts with a device cookie, but no tag, that would be refused without it
	vouched           *places      // attempts whose cookie has a true tag: beside the others' places, for all of an attempt
	perDevice         *lanes       // of those, for the whole attempt; by the browser and the person
	perAccount        *lanes       // the same
	deviceLooks       atomic.Int64 // the questions for known devices
	hostMismatch      atomic.Int64 // when the last one was seen, in Unix ms; 0 is never
	forwardedMissing  atomic.Int64 // the same
	forwardedUnlisted atomic.Int64 // the same
	on                atomic.Bool  // the switch, as Watch last read it
	sessions          *memory[knownSession]
	tokens            *memory[knownToken]
	strangers         *strangers // the tokens nobody has
	running, feeds    running    // the requests of each token, and its open feeds
	refusedTokens     *seldom[string]
	expiring          *seldom[uuid.UUID]
	results, asked    *prometheus.CounterVec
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

func (e *ThrottledError) Error() string { return "auth: too many attempts" }

// New returns the service. It reads nothing.
func New(o Options) (*Service, error) {
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	if o.Elapsed == nil {
		o.Elapsed = time.Now
	}
	s := &Service{o: o, gate: newGate(), results: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_sign_ins_total",
		Help: "Sign-ins, password changes and passwords asked for beside a change, by result."}, []string{"result"}), asked: prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "dash_token_requests_total", Help: "Requests with an access token, by result."}, []string{"result"})}
	s.on.Store(o.On)
	pool := o.DB.MaxConns()
	s.attempts = newPlaces(pool, attemptsWaiting)
	// Of the places for questions about sessions a quarter is for those that are remembered.
	n := int(min(max(pool/4, 1), maxPlaces))
	again := max(n/4, 1)
	asks := newTurns(max(n-again, 1), again)
	s.lookups = asks.first
	s.perAddress = newLanes(s.attempts)
	clock := o.Now
	if clock == nil {
		clock = o.Elapsed
	}
	s.accounts = &accounts{m: map[[32]byte]uuid.UUID{}}
	s.refusals = &refusals{now: clock, m: map[[32]byte]refusal{}}
	s.vouched = &places{c: make(chan struct{}, max(cap(s.attempts.c)/4, 1)), most: attemptsWaiting}
	s.perDevice = &lanes{each: 1, most: deviceWaiting, m: map[laneKey]*lane{}}
	s.perAccount = &lanes{each: accountAttempts, most: accountWaiting, m: map[laneKey]*lane{}}
	s.doubtful = &places{c: make(chan struct{}, max(cap(s.attempts.c)/4, 1)), most: attemptsWaiting}
	s.sessions = newMemory(o.Elapsed, "session_lookup", s.warn, asks, s.lookSession, s.touchSession)
	s.newTokens(pool)
	if o.Registerer != nil {
		for _, c := range []prometheus.Collector{s.results, s.asked} {
			if err := o.Registerer.Register(c); err != nil {
				return nil, fmt.Errorf("auth: metrics: %w", err)
			}
		}
	}
	return s, nil
}

// Proxies is the setting the service was made with.
func (s *Service) Proxies() Proxies { return s.o.Proxies }

// Token is a cookie's value as the server reads it: 32 random bytes in base64url.
type Token struct {
	hash [32]byte
	ok   bool
}

// ParseToken reads a cookie's value. Any other value is a token nobody has.
func ParseToken(v string) Token {
	b, err := base64.RawURLEncoding.Strict().DecodeString(v)
	if err != nil || len(b) != 32 {
		return Token{}
	}
	return Token{hash: sha256.Sum256(b), ok: true}
}

// newToken makes a cookie's value and its hash, which alone is stored.
func newToken() (string, [32]byte, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", [32]byte{}, fmt.Errorf("auth: random id: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), sha256.Sum256(b), nil
}

// SignIn is a request to sign in. New is an own password, read only when Password is a temporary one. Session is
// the session the browser already has; it ends, and its id is never used for the new one.
type SignIn struct {
	Email, Password, New string
	Address              netip.Addr
	Device               Device
	Session              Token
	RequestID            string
}

// SignedIn is an opened session: the values of the two cookies. Device is what the browser had,
// tagged for the user, or a new one.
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
	device   Device
	places   *places // of its transactions
	counters []counted
}

// now is the counters' clock, in the database's precision.
func (s *Service) now(ctx context.Context, tx *store.OrgTx) (time.Time, error) {
	if s.o.Now != nil {
		return s.o.Now().UTC().Truncate(time.Microsecond), nil
	}
	t, err := tx.AuthClock(ctx)
	return t.UTC(), err
}

// firstTx is the transaction that lets an attempt in or refuses it: in one of its address's places, then in one of
// those for all sign-ins. A doubtful attempt is one that only its device cookie can save, and anybody can make one up:
// all of them together have a quarter of the places.
//
// An attempt with a true tag passes all of that by: it has places of its own (inTurn).
func (s *Service) firstTx(ctx context.Context, a *attempt, addr netip.Addr, vouched, doubtful bool, f func(context.Context, *store.OrgTx) error) error {
	if vouched {
		a.places = s.vouched
		return s.vouched.do(ctx, false, func() error { return s.o.DB.Tx(ctx, s.o.Org, f) })
	}
	run := func() error {
		return s.attempts.do(ctx, false, func() error { return s.o.DB.Tx(ctx, s.o.Org, f) })
	}
	if doubtful {
		all := run
		run = func() error { return s.doubtful.do(ctx, false, all) }
	}
	return s.perAddress.do(ctx, laneKey{addressKey(addr), a.device.ok}, run)
}

// inTurn runs a whole attempt, its password check too. One with a true tag waits for its turn first: one at a time for
// each person on each browser, so that a stolen cookie takes one place however many use it, and two for each person, who can get
// tagged cookies without end by signing in. What its counter refuses needs no turn: begin says so at once. An error
// before the attempt has begun is ErrBusy or ctx's, and is reported here.
func (s *Service) inTurn(ctx context.Context, email string, device Device, addr netip.Addr, requestID string, f func() (SignedIn, error)) (SignedIn, error) {
	if !device.vouched(s.o.DeviceKeys, s.o.Org, email) || s.refusals.wait(countersOf(email, addr, &device.hash)) > 0 {
		return f()
	}
	var out SignedIn
	began := false
	// The browser's turn is the person's own there: people who share it share its value, and one of them who goes on
	// signing in, from wherever, mustn't hold the others' turns.
	err := s.perDevice.do(ctx, laneKey{address: string(device.hash[:]) + email}, func() error {
		return s.perAccount.do(ctx, laneKey{address: email}, func() error {
			began = true
			var err error
			out, err = f()
			return err
		})
	})
	if err != nil && !began {
		return SignedIn{}, s.refused(ctx, err, s.accounts.of(email), "", addr, requestID)
	}
	return out, err
}

// tx is a later transaction of the attempt, in one of the places that its first one had.
func (s *Service) tx(ctx context.Context, a *attempt, f func(context.Context, *store.OrgTx) error) error {
	return a.places.do(ctx, true, func() error { return s.o.DB.Tx(ctx, s.o.Org, f) })
}

// knownDevice says whether the user has signed in on the browser. It always asks the database, also for nobody and
// without a cookie, so that the time doesn't tell who has an account.
func (s *Service) knownDevice(ctx context.Context, tx *store.OrgTx, pw store.PasswordRow, found bool, device Token) (bool, error) {
	user := pw.User
	if !found {
		user = uuid.New()
	}
	s.deviceLooks.Add(1)
	known, err := tx.KnownDevice(ctx, user, device.hash)
	return known && found && pw.Active && device.ok, err
}

// begin counts an attempt before its password is checked, or refuses it with a ThrottledError, which counts
// nothing. An e-mail that nobody has is held to the same counters.
func (s *Service) begin(ctx context.Context, email string, addr netip.Addr, device Device) (*attempt, error) {
	a := &attempt{email: email, device: device, places: s.attempts}
	vouched := device.vouched(s.o.DeviceKeys, s.o.Org, email)
	remembered := s.refusals.wait(countersOf(email, addr, nil))
	own := time.Duration(0)
	if vouched {
		own = s.refusals.wait(countersOf(email, addr, &device.hash))
	}
	switch {
	case own > 0:
		return nil, &ThrottledError{RetryAfter: own}
	case remembered > 0 && !device.ok:
		return nil, &ThrottledError{RetryAfter: remembered}
	}
	err := s.firstTx(ctx, a, addr, vouched, remembered > 0, func(ctx context.Context, tx *store.OrgTx) error {
		var found bool
		var err error
		if a.pw, found, err = tx.Password(ctx, email); err != nil {
			return err
		}
		if found {
			s.accounts.found(email, a.pw.User)
		}
		if a.known, err = s.knownDevice(ctx, tx, a.pw, found, device.Token); err != nil {
			return err
		}
		var dev *[32]byte
		if a.known {
			dev = &device.hash
		}
		a.counters = countersOf(email, addr, dev)
		rows := make([]store.FailureCounter, len(a.counters))
		for i, c := range a.counters {
			rows[i] = c.FailureCounter
		}
		if err := tx.LockFailures(ctx, rows); err != nil {
			return err
		}
		if a.at, err = s.now(ctx, tx); err != nil { // after the locks: others may have counted meanwhile
			return err
		}
		var wait time.Duration
		for i, c := range a.counters {
			if c.failed {
				continue
			}
			w := c.wait(rows[i], a.at)
			if w > 0 && c.hold > 0 {
				w = c.holds(w, rows[i], rows[i+1], a.at)
			}
			if w > 0 {
				s.refusals.add(c.Key, w)
			}
			wait = max(wait, w)
		}
		if wait > 0 {
			if vouched && !a.known { // forgotten or another's by now: its tag gives it no way round the counters
				s.refusals.add(countersOf(email, addr, &device.hash)[0].Key, wait)
			}
			return &ThrottledError{RetryAfter: wait}
		}
		for i, c := range a.counters {
			a.counters[i].FailureCounter = rows[i]
			if !c.failed {
				a.counters[i].FailureCounter = c.count(rows[i], a.at)
			}
			if err := tx.SaveFailure(ctx, a.counters[i].FailureCounter); err != nil {
				return err
			}
		}
		switch {
		case !found:
			a.reason = "unknown"
		case !a.pw.Active:
			a.reason = "disabled"
		case a.pw.TemporaryUntil != nil && !a.at.Before(*a.pw.TemporaryUntil):
			a.reason = "expired"
		default:
			a.usable, a.reason = true, "wrong"
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return a, nil
}

// settle takes the attempt back; a success also clears the counters of this account and address or device, but
// never the totals of the address and of the account.
func (a *attempt) settle(ctx context.Context, tx *store.OrgTx, success bool) error {
	rows := make([]store.FailureCounter, len(a.counters))
	for i, c := range a.counters {
		rows[i] = c.FailureCounter
	}
	if err := tx.LockFailures(ctx, rows); err != nil {
		return err
	}
	for i, c := range a.counters {
		r := rows[i]
		if !c.failed {
			r = c.takeBack(r, c.FailureCounter, a.at)
		}
		if success && c.clears {
			r.Failures = 0
		}
		if err := tx.SaveFailure(ctx, r); err != nil {
			return err
		}
	}
	return nil
}

// takeBack undoes the count of an attempt that wasn't decided. It runs even when the client has gone.
func (s *Service) takeBack(ctx context.Context, a *attempt, success bool) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), dbTimeout)
	defer cancel()
	if err := s.tx(ctx, a, func(ctx context.Context, tx *store.OrgTx) error { return a.settle(ctx, tx, success) }); err != nil {
		s.o.Logger.WarnContext(ctx, "sign_in_counters", "error", err.Error())
	}
}

// failed notes that the password was wrong, where a hold depends on it: the third is for 15 minutes only once three have failed. If that
// can't be written, the attempt counts as failed after undecidedFor. It is the same for an e-mail that nobody has.
func (s *Service) failed(ctx context.Context, a *attempt) {
	i := slices.IndexFunc(a.counters, func(c counted) bool { return c.failed })
	if i < 1 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), dbTimeout)
	defer cancel()
	err := s.tx(ctx, a, func(ctx context.Context, tx *store.OrgTx) error {
		rows := []store.FailureCounter{a.counters[i-1].FailureCounter, a.counters[i].FailureCounter}
		if err := tx.LockFailures(ctx, rows); err != nil {
			return err
		}
		all, failed := rows[0], rows[1]
		if all.First.Equal(a.counters[i-1].First) { // else it was cleared or forgotten since
			if !failed.First.Equal(all.First) {
				failed.Failures = 0
			}
			failed.Failures, failed.First, failed.Next = failed.Failures+1, all.First, all.Next
		}
		if err := tx.SaveFailure(ctx, all); err != nil { // deletes it if LockFailures had to make it
			return err
		}
		return tx.SaveFailure(ctx, failed)
	})
	if err != nil {
		s.o.Logger.WarnContext(ctx, "sign_in_counters", "error", err.Error())
	}
}

// check runs argon2id once, whatever is stored. It takes the attempt back when it can't run.
func (s *Service) check(ctx context.Context, a *attempt, password string) (bool, error) {
	h := dummy()
	usable := a.usable
	if usable {
		stored, err := parsePHC(a.pw.Hash)
		if err != nil {
			s.o.Logger.ErrorContext(ctx, "password_hash_unusable", "user_id", a.pw.User.String())
			usable = false
		} else {
			h = stored
		}
	}
	ok := false
	if err := s.gate.do(ctx, a.known, func() { ok = h.matches(password) }); err != nil {
		s.takeBack(ctx, a, false)
		return false, err
	}
	if !ok || !usable {
		s.failed(ctx, a)
		return false, nil
	}
	return true, nil
}

// hash is a new password's hash, through the gate.
func (s *Service) hash(ctx context.Context, known bool, password string) (string, error) {
	var h string
	var herr error
	if err := s.gate.do(ctx, known, func() { h, herr = hashPassword(password) }); err != nil {
		return "", err
	}
	return h, herr
}

// result counts and logs how an attempt ended: never what was typed. An address is logged with a refusal, so
// that an operator can shut it out.
func (s *Service) result(ctx context.Context, r, reason string, addr netip.Addr, requestID string) {
	s.results.WithLabelValues(r).Inc()
	if r != "ok" {
		s.o.Logger.WarnContext(ctx, "sign_in_refused", "result", r, "reason", reason, "address", addr.String(), "request_id", requestID)
	}
}

// refused reports err's result and returns err. user is whose password it was to be, uuid.Nil for nobody's: the audit log hears of a wrong one, and of an attempt that came too soon.
func (s *Service) refused(ctx context.Context, err error, user uuid.UUID, reason string, addr netip.Addr, requestID string) error {
	r := "error"
	var t *ThrottledError
	var w *WeakError
	switch {
	case errors.As(err, &t):
		r, reason = "throttled", ""
	case errors.Is(err, ErrBusy):
		r, reason = "busy", ""
	case errors.Is(err, ErrSignIn), errors.Is(err, ErrWrongPassword):
		r = "failed"
	case errors.Is(err, ErrChangeRequired):
		r, reason = "change_required", ""
	case errors.As(err, &w):
		r, reason = "weak", w.Rule
	default:
		reason = ""
	}
	if r == "failed" || r == "throttled" {
		s.note("sign_in.refused", r, user, addr)
	}
	s.result(ctx, r, reason, addr, requestID)
	return err
}

// note tells the audit log of a refusal; without server.trusted_proxies with no address, as in every entry.
func (s *Service) note(action, reason string, subject uuid.UUID, addr netip.Addr) {
	if s.o.Refused == nil {
		return
	}
	if !s.o.Proxies.Set() {
		addr = netip.Addr{}
	}
	s.o.Refused(core.Refusal{Action: action, Reason: reason, Subject: subject, Address: addr})
}

// errChanged: the user or the password changed between the check and the write; nothing was written.
var errChanged = errors.New("auth: changed meanwhile")

// SignIn checks the password and opens a session. Its errors are ErrSignIn, ErrChangeRequired, ErrNoProxies,
// ErrBusy, *ThrottledError, *WeakError, or the database's.
func (s *Service) SignIn(ctx context.Context, in SignIn) (SignedIn, error) {
	if !s.o.Proxies.Set() {
		return SignedIn{}, ErrNoProxies
	}
	in.Email = NormalEmail(in.Email)
	return s.inTurn(ctx, in.Email, in.Device, in.Address, in.RequestID, func() (SignedIn, error) { return s.tries(ctx, in) })
}

// tries is SignIn, once more if something changed meanwhile.
func (s *Service) tries(ctx context.Context, in SignIn) (SignedIn, error) {
	for try := 0; ; try++ {
		a, err := s.begin(ctx, in.Email, in.Address, in.Device)
		if err != nil {
			return SignedIn{}, s.refused(ctx, err, s.accounts.of(in.Email), "", in.Address, in.RequestID)
		}
		out, err := s.signIn(ctx, a, in)
		if errors.Is(err, errChanged) {
			if try == 0 { // the password may have been hashed again, or the user disabled: look again
				s.takeBack(ctx, a, false)
				continue
			}
			err = ErrSignIn
		}
		if err != nil {
			return SignedIn{}, s.refused(ctx, err, s.accounts.of(in.Email), a.reason, in.Address, in.RequestID)
		}
		s.result(ctx, "ok", "", in.Address, in.RequestID)
		return out, nil
	}
}

func (s *Service) signIn(ctx context.Context, a *attempt, in SignIn) (SignedIn, error) {
	ok, err := s.check(ctx, a, in.Password)
	if err != nil {
		return SignedIn{}, err
	}
	if !ok {
		return SignedIn{}, ErrSignIn
	}
	actor := core.Actor{Kind: core.ActorUser, ID: a.pw.User, Address: in.Address}
	own := "" // the hash of a new own password
	if a.pw.TemporaryUntil != nil {
		if own, err = s.ownPassword(ctx, a, in.New, in.Password); err != nil {
			return SignedIn{}, err
		}
	}
	var out SignedIn
	err = s.tx(ctx, a, func(ctx context.Context, tx *store.OrgTx) error {
		if err := a.settle(ctx, tx, true); err != nil {
			return err
		}
		version := a.pw.Version
		if own != "" {
			v, ok, err := tx.SetPassword(ctx, a.pw.User, own, nil, version)
			if err != nil {
				return err
			}
			if !ok {
				return errChanged
			}
			version = v
			// An administrator who still sees the temporary password must look again before giving another.
			if err := tx.TouchUser(ctx, a.pw.User); err != nil {
				return err
			}
			if _, err := tx.CloseUserSessions(ctx, a.pw.User); err != nil {
				return err
			}
		}
		if out, err = s.open(ctx, tx, a, version, in.Address); err != nil {
			return err
		}
		if in.Session.ok {
			if _, err := tx.CloseSession(ctx, in.Session.hash); err != nil {
				return err
			}
		}
		if own != "" {
			if err := audit(ctx, tx, actor, "user.password_change", a.pw.User, in.RequestID, nil); err != nil {
				return err
			}
		}
		return audit(ctx, tx, actor, "session.open", a.pw.User, in.RequestID, nil)
	})
	if err != nil {
		if !errors.Is(err, errChanged) {
			s.takeBack(ctx, a, false)
		}
		return SignedIn{}, err
	}
	if in.Session.ok {
		s.sessions.drop(in.Session.hash)
	}
	if own != "" {
		s.dropUser(a.pw.User)
	} else {
		s.rehash(ctx, a, in.Password)
	}
	return out, nil
}

// ownPassword checks and hashes the own password that replaces a temporary one. The temporary one was right, so
// a refusal here doesn't count as a failure.
func (s *Service) ownPassword(ctx context.Context, a *attempt, password, temporary string) (string, error) {
	if password == "" {
		s.takeBack(ctx, a, true)
		return "", ErrChangeRequired
	}
	name, err := s.nameOf(ctx, a)
	if err == nil {
		if password == temporary {
			err = &WeakError{"same"}
		} else {
			err = CheckPassword(password, a.email, name)
		}
	}
	h := ""
	if err == nil {
		h, err = s.hash(ctx, a.known, password)
	}
	if err != nil {
		s.takeBack(ctx, a, true)
		return "", err
	}
	return h, nil
}

func (s *Service) nameOf(ctx context.Context, a *attempt) (string, error) {
	var name string
	err := s.tx(ctx, a, func(ctx context.Context, tx *store.OrgTx) error {
		u, err := tx.UserForUpdate(ctx, a.pw.User)
		name = u.Name
		return err
	})
	return name, err
}

// open opens a session under a new random id and notes the device. A device cookie is kept only when this server
// has given it to somebody here, so nobody can plant one; else there is a new one.
func (s *Service) open(ctx context.Context, tx *store.OrgTx, a *attempt, version int64, addr netip.Addr) (SignedIn, error) {
	user, device := a.pw.User, a.device
	out := SignedIn{User: user}
	var hash [32]byte
	var err error
	if out.Session, hash, err = newToken(); err != nil {
		return SignedIn{}, err
	}
	ok, err := tx.OpenSession(ctx, store.NewSession{User: user, PasswordVersion: version, SIDHash: hash, IP: addr})
	if err != nil {
		return SignedIn{}, err
	}
	if !ok {
		return SignedIn{}, errChanged
	}
	keep := false
	if device.ok {
		if keep, err = tx.IssuedDevice(ctx, device.hash); err != nil {
			return SignedIn{}, err
		}
	}
	dev, value := device.hash, device.value
	if !keep {
		if value, dev, err = newToken(); err != nil {
			return SignedIn{}, err
		}
	}
	out.Device = device.tagged(value, s.o.DeviceKeys, s.o.Org, a.email)
	return out, tx.SaveKnownDevice(ctx, user, dev)
}

// rehash replaces a hash that costs less than new ones do. It is best effort: the next sign-in tries again.
func (s *Service) rehash(ctx context.Context, a *attempt, password string) {
	stored, err := parsePHC(a.pw.Hash)
	if err != nil || !stored.weak() {
		return
	}
	h, err := s.hash(ctx, a.known, password)
	if err == nil {
		err = s.tx(ctx, a, func(ctx context.Context, tx *store.OrgTx) error {
			_, _, err := tx.SetPassword(ctx, a.pw.User, h, nil, a.pw.Version)
			return err
		})
	}
	if err != nil {
		s.o.Logger.WarnContext(ctx, "password_rehash", "user_id", a.pw.User.String(), "error", err.Error())
	}
}

// ErrWrongPassword: the current password given for a change is wrong.
var ErrWrongPassword = errors.New("auth: the current password is wrong")

// Change is a signed-in user's new password.
type Change struct {
	Session      *Session
	Current, New string
	Address      netip.Addr
	Device       Device
	RequestID    string
}

// ChangePassword sets the user's own password, ends all their sessions and opens a new one for this browser. A wrong
// current password counts as a failed sign-in does. Its errors are ErrWrongPassword, ErrNoSession and those of
// SignIn but ErrSignIn and ErrChangeRequired.
func (s *Service) ChangePassword(ctx context.Context, in Change) (SignedIn, error) {
	if !s.o.Proxies.Set() {
		return SignedIn{}, ErrNoProxies
	}
	return s.inTurn(ctx, in.Session.Email, in.Device, in.Address, in.RequestID, func() (SignedIn, error) { return s.changeOnce(ctx, in) })
}

func (s *Service) changeOnce(ctx context.Context, in Change) (SignedIn, error) {
	a, err := s.begin(ctx, in.Session.Email, in.Address, in.Device)
	if err != nil {
		return SignedIn{}, s.refused(ctx, err, in.Session.User, "", in.Address, in.RequestID)
	}
	out, err := s.change(ctx, a, in)
	if errors.Is(err, errChanged) {
		err = ErrNoSession // disabled, or the password was changed elsewhere, which ended this session
	}
	if err != nil {
		return SignedIn{}, s.refused(ctx, err, in.Session.User, a.reason, in.Address, in.RequestID)
	}
	s.result(ctx, "ok", "", in.Address, in.RequestID)
	return out, nil
}

func (s *Service) change(ctx context.Context, a *attempt, in Change) (SignedIn, error) {
	ok, err := s.check(ctx, a, in.Current)
	if err != nil {
		return SignedIn{}, err
	}
	if !ok || a.pw.User != in.Session.User {
		return SignedIn{}, ErrWrongPassword
	}
	own, err := s.ownPassword(ctx, a, in.New, in.Current)
	if errors.Is(err, ErrChangeRequired) {
		err = &WeakError{"length"}
	}
	if err != nil {
		return SignedIn{}, err
	}
	var out SignedIn
	err = s.tx(ctx, a, func(ctx context.Context, tx *store.OrgTx) error {
		if err := a.settle(ctx, tx, true); err != nil {
			return err
		}
		version, ok, err := tx.SetPassword(ctx, a.pw.User, own, nil, a.pw.Version)
		if err != nil {
			return err
		}
		if !ok {
			return errChanged
		}
		if _, err := tx.CloseUserSessions(ctx, a.pw.User); err != nil {
			return err
		}
		if out, err = s.open(ctx, tx, a, version, in.Address); err != nil {
			return err
		}
		return audit(ctx, tx, core.Actor{Kind: core.ActorUser, ID: a.pw.User, Address: in.Address}, "user.password_change", a.pw.User, in.RequestID, nil)
	})
	if err != nil {
		s.takeBack(ctx, a, false)
		return SignedIn{}, err
	}
	s.dropUser(a.pw.User)
	return out, nil
}

// SignOut ends the session, or with everywhere every session of its user. There may be none: then nothing is done. from is the address for the
// audit log, the zero Addr while it isn't known.
func (s *Service) SignOut(ctx context.Context, t Token, everywhere bool, from netip.Addr, requestID string) error {
	if !t.ok {
		return nil
	}
	var row *store.SessionRow
	err := s.lookups.do(ctx, false, func() error {
		var err error
		if row, err = s.o.DB.LookupSession(ctx, t.hash); err != nil {
			return err
		}
		return s.closeSession(ctx, t, row, everywhere, from, requestID)
	})
	if err != nil {
		return err
	}
	s.sessions.drop(t.hash)
	if everywhere && row != nil {
		s.dropUser(row.User)
	}
	return nil
}

func (s *Service) closeSession(ctx context.Context, t Token, row *store.SessionRow, everywhere bool, from netip.Addr, requestID string) error {
	return s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		closed, err := tx.CloseSession(ctx, t.hash)
		if err != nil || row == nil || row.Org != s.o.Org || !closed {
			return err
		}
		if everywhere {
			if _, err := tx.CloseUserSessions(ctx, row.User); err != nil {
				return err
			}
		}
		return audit(ctx, tx, core.Actor{Kind: core.ActorUser, ID: row.User, Address: from}, "session.close", row.User, requestID, map[string]any{"everywhere": everywhere})
	})
}

// Ready says whether there is an active administrator who could sign in.
func (s *Service) Ready(ctx context.Context) (bool, error) {
	var ok bool
	err := s.lookups.do(ctx, false, func() error {
		return s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			ok, err = tx.HasActiveAdmin(ctx)
			return err
		})
	})
	return ok, err
}

// Prune deletes what has run out, now and then every hour until ctx ends. Every node does it.
func (s *Service) Prune(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		s.sessions.sweep()
		s.tokens.sweep()
		pctx, cancel := context.WithTimeout(ctx, time.Minute)
		n, err := s.o.DB.PruneAuth(pctx)
		cancel()
		switch {
		case ctx.Err() != nil:
			return
		case err != nil:
			s.o.Logger.WarnContext(ctx, "sign_in_prune_failed", "error", err.Error())
		default:
			s.o.Logger.DebugContext(ctx, "sign-in pruned", "sessions", n.Sessions, "failures", n.Failures, "devices", n.Devices)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
