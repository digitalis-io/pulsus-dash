package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The check of access tokens (#60, T06-022, T11 §4.2). A token acts as its owner, with the lower of the owner's role now and its
// own. It is checked whether sign-in is on or off.

// APIToken is a live token and its owner. Role is the lower of the two roles.
type APIToken struct {
	ID          uuid.UUID
	Name        string
	Owner       core.Actor
	Email, Role string
	Expires     time.Time
}

// Principal is the owner as a request's caller.
func (t *APIToken) Principal() core.Principal {
	return core.Principal{ID: t.Owner.ID.String(), Name: t.Owner.Name, Email: t.Email, Role: t.Role}
}

// Actor is the owner, with this token, as the author of a write.
func (t *APIToken) Actor() core.Actor {
	a := t.Owner
	a.Token, a.TokenName = t.ID, t.Name
	return a
}

// The refusals of a token; beside them *ThrottledError, ErrBusy and ErrUnavailable. None says anything of a token that isn't in
// the database.
var (
	ErrTokenInvalid = errors.New("auth: no such token")
	ErrTokenExpired = errors.New("auth: the token has expired")
	ErrTokenRevoked = errors.New("auth: the token was revoked, or its owner disabled")
)

const (
	// maxTokenPlaces bounds the first look-ups of tokens.
	maxTokenPlaces = 4
	// tokensWaiting is how many first look-ups of one address may wait, slowWaiting how many once it has tried too often.
	tokensWaiting = 64
	slowWaiting   = 16
	// triesFor is the time in which an address may try maxTries different unknown tokens.
	triesFor = time.Minute
	maxTries = 30
	// maxStrangers bounds the unknown tokens remembered, maxAddresses what is kept by address.
	maxStrangers = 1000
	maxAddresses = 10_000
	// maxRunning is how many requests of one token run at once.
	maxRunning = 20
	// expiringFor is how long before its end the use of a token is logged, once a day.
	expiringFor = 14 * 24 * time.Hour
)

// knownToken is a token as remembered: one that has ended too, so that it goes on being refused for the same reason.
type knownToken struct {
	APIToken
	state core.TokenState
	touch bool
}

func (s *Service) newTokens(pool int32) {
	n := int(min(max(pool/8, 1), maxTokenPlaces))
	t := newTurns(n, 1)
	s.tokens = newMemory(s.o.Elapsed, "token_lookup", s.warn, t, s.lookToken, nil)
	s.strangers = &strangers{now: s.o.Elapsed, unknown: map[[32]byte]time.Time{}, tries: map[string]*tries{},
		perAddress: &lanes{each: int32(max(n/2, 1)), most: tokensWaiting, m: map[laneKey]*lane{}}, // #nosec G115 -- maxTokenPlaces at most
		slow:       &lanes{each: 1, most: slowWaiting, m: map[laneKey]*lane{}}}
	s.running.m = map[uuid.UUID]int{}
	s.refusedTokens = &seldom[string]{now: s.o.Elapsed, every: time.Minute, m: map[string]time.Time{}}
	s.expiring = &seldom[uuid.UUID]{now: s.o.Elapsed, every: 24 * time.Hour, m: map[uuid.UUID]time.Time{}}
}

type addressCtx struct{}

func (s *Service) lookToken(ctx context.Context, hash [32]byte) (knownToken, time.Time, bool, error) {
	r, err := s.o.DB.LookupToken(ctx, hash)
	if err != nil || r == nil || r.Org != s.o.Org {
		return knownToken{}, time.Time{}, false, err
	}
	k := knownToken{APIToken{ID: r.ID, Name: r.Name, Owner: r.Owner, Email: r.OwnerEmail, Role: core.LowerRole(r.OwnerRole, r.Role), Expires: r.Expires}, r.State, r.TouchDue}
	if k.state != core.TokenLive {
		return k, s.o.Elapsed().Add(24 * time.Hour), true, nil
	}
	if k.touch {
		from, _ := ctx.Value(addressCtx{}).(netip.Addr)
		if err := s.o.DB.TouchToken(ctx, hash, from); err != nil {
			s.warn(ctx, "token_touch", err)
		}
	}
	return k, k.Expires, true, nil
}

// Token returns the live token of a request from an address. Its errors are ErrTokenInvalid, ErrTokenExpired, ErrTokenRevoked,
// *ThrottledError, ErrBusy without a turn, and ErrUnavailable when the database doesn't answer and hasn't confirmed the token
// in the last minute.
func (s *Service) Token(ctx context.Context, t Secret, from netip.Addr) (*APIToken, error) {
	if !t.ok || s.strangers.known(t.hash) {
		return nil, ErrTokenInvalid
	}
	k, err := s.tokens.get(context.WithValue(ctx, addressCtx{}, from), t.hash, func(ctx context.Context, ask func() error) error {
		return s.strangers.first(ctx, t.hash, from, ask)
	})
	switch {
	case errors.Is(err, errUnknown):
		return nil, ErrTokenInvalid
	case err != nil:
		return nil, err
	}
	switch k.state {
	case core.TokenLive:
	case core.TokenExpired:
		return &k.APIToken, ErrTokenExpired
	default:
		return &k.APIToken, ErrTokenRevoked
	}
	if left := k.Expires.Sub(s.o.Elapsed()); left < expiringFor && s.expiring.due(k.ID) {
		s.o.Logger.WarnContext(ctx, "token_expiring", "token_id", k.ID.String(), "expires_at", k.Expires.UTC().Format(time.RFC3339),
			"help", "make a second token, deploy it, and revoke this one: docs/operations/access-tokens.md")
	}
	return &k.APIToken, nil
}

// EnterToken takes one of the places of a token's requests; the returned func gives it back. false: 20 are running.
func (s *Service) EnterToken(id uuid.UUID) (func(), bool) { return s.running.enter(id) }

// TokenResult counts a request with a token, and logs a refusal, at most once a minute for each address and reason. id is
// uuid.Nil when the token isn't known.
func (s *Service) TokenResult(ctx context.Context, result string, id uuid.UUID, from netip.Addr, requestID string) {
	s.asked.WithLabelValues(result).Inc()
	if result == "ok" || !s.refusedTokens.due(addressKey(from)+" "+result) {
		return
	}
	kv := []any{"reason", result, "address", from.String(), "request_id", requestID}
	if id != uuid.Nil {
		kv = append(kv, "token_id", id.String())
	}
	s.o.Logger.WarnContext(ctx, "token_refused", kv...)
}

// dropTokensOf forgets every token of an owner who was changed here.
func (s *Service) dropTokensOf(owner uuid.UUID) {
	s.tokens.dropIf(func(k knownToken) bool { return k.Owner.ID == owner })
}

// running counts the requests under way of each token.
type running struct {
	mu sync.Mutex
	m  map[uuid.UUID]int
}

func (r *running) enter(id uuid.UUID) (func(), bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.m[id] >= maxRunning {
		return nil, false
	}
	r.m[id]++
	return sync.OnceFunc(func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.m[id]--; r.m[id] == 0 {
			delete(r.m, id)
		}
	}), true
}

// seldom lets something happen once in a while for each key.
type seldom[K comparable] struct {
	now   func() time.Time
	every time.Duration
	mu    sync.Mutex
	m     map[K]time.Time
}

func (l *seldom[K]) due(k K) bool {
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if at, ok := l.m[k]; ok && now.Sub(at) < l.every {
		return false
	}
	if len(l.m) >= maxAddresses {
		for k, at := range l.m {
			if now.Sub(at) >= l.every {
				delete(l.m, k)
			}
		}
		if len(l.m) >= maxAddresses {
			return false
		}
	}
	l.m[k] = now
	return true
}

// strangers hold back who sends tokens that nobody has. Each costs a look-up, and anybody can make them up.
type strangers struct {
	now              func() time.Time
	perAddress, slow *lanes
	mu               sync.Mutex
	unknown          map[[32]byte]time.Time // until when they are refused without a look-up
	tries            map[string]*tries
}

type tries struct {
	since time.Time
	of    map[[32]byte]struct{}
}

// known reports a token that the database didn't know a moment ago.
func (x *strangers) known(hash [32]byte) bool {
	x.mu.Lock()
	defer x.mu.Unlock()
	until, ok := x.unknown[hash]
	if ok && !x.now().Before(until) {
		delete(x.unknown, hash)
		return false
	}
	return ok
}

// tooMany is how long an address that has tried too many is still held back; 0 for others.
func (x *strangers) tooMany(address string) time.Duration {
	x.mu.Lock()
	defer x.mu.Unlock()
	t := x.tries[address]
	if t == nil {
		return 0
	}
	left := triesFor - x.now().Sub(t.since)
	if left <= 0 {
		delete(x.tries, address)
		return 0
	}
	if len(t.of) < maxTries {
		return 0
	}
	return left
}

func (x *strangers) add(hash [32]byte, address string) {
	now := x.now()
	x.mu.Lock()
	defer x.mu.Unlock()
	if len(x.unknown) >= maxStrangers {
		for h := range x.unknown { // any one: it only costs a look-up more
			delete(x.unknown, h)
			break
		}
	}
	x.unknown[hash] = now.Add(askAgain)
	t := x.tries[address]
	if t == nil || now.Sub(t.since) >= triesFor {
		if t == nil && len(x.tries) >= maxAddresses {
			for a, old := range x.tries {
				if now.Sub(old.since) >= triesFor {
					delete(x.tries, a)
				}
			}
			if len(x.tries) >= maxAddresses {
				return
			}
		}
		t = &tries{since: now, of: map[[32]byte]struct{}{}}
		x.tries[address] = t
	}
	if len(t.of) < maxTries {
		t.of[hash] = struct{}{}
	}
}

// first runs the first look-up of a token. One address holds half of the places at most. One that has tried 30 unknown tokens
// within a minute goes on one at a time, and gets a ThrottledError when that takes too long.
func (x *strangers) first(ctx context.Context, hash [32]byte, from netip.Addr, ask func() error) error {
	address := addressKey(from)
	run := func() error {
		err := x.perAddress.do(ctx, laneKey{address: address}, ask)
		if errors.Is(err, errUnknown) {
			x.add(hash, address)
		}
		return err
	}
	left := x.tooMany(address)
	if left == 0 {
		return run()
	}
	err := x.slow.do(ctx, laneKey{address: address}, run)
	if errors.Is(err, ErrBusy) {
		return &ThrottledError{RetryAfter: left}
	}
	return err
}

// The changes of service accounts and tokens. They are the commands' today (docs/operations/access-tokens.md).

// The refusals of a name.
var (
	ErrAccountName = errors.New("a service account's name has 1 to 100 characters, all of which show")
	ErrTokenName   = errors.New("a token's name has 1 to 80 characters, all of which show")
	ErrTokenExpiry = fmt.Errorf("a token lives 1 to %d days", core.TokenMaxDays)
)

// nameKey is what makes the name of a service account its own: without case, width, how a letter is composed, and how many blanks
// are between the words. The unique index and the look-up both go by it, so a name never means two accounts.
func nameKey(name string) string {
	return norm.NFKC.String(cases.Fold().String(norm.NFKC.String(strings.Join(strings.Fields(name), " "))))
}

// auditToken appends an event about a service account or a token. diff holds no name and nothing of the token.
func auditToken(ctx context.Context, tx *store.OrgTx, by core.Actor, action, kind string, id uuid.UUID, requestID string, diff map[string]any) error {
	ev, err := core.NewID()
	if err != nil {
		return fmt.Errorf("auth: event id: %w", err)
	}
	d, err := json.Marshal(diff)
	if err != nil {
		return fmt.Errorf("auth: audit diff: %w", err)
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: ev, At: time.Now(), Actor: by, Action: action, ResourceKind: kind, ResourceID: id.String(), RequestID: requestID, Diff: d})
	return err
}

// ServiceAccounts lists the service accounts by name.
func (s *Service) ServiceAccounts(ctx context.Context) ([]core.ServiceAccount, error) {
	var out []core.ServiceAccount
	err := s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = tx.ServiceAccounts(ctx)
		return err
	})
	return out, err
}

// ServiceAccountByName finds the one service account that a name can mean (nameKey), or returns core.ErrServiceAccountNotFound.
func (s *Service) ServiceAccountByName(ctx context.Context, name string) (core.ServiceAccount, error) {
	var out core.ServiceAccount
	err := s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = tx.ServiceAccountByKey(ctx, nameKey(name))
		return err
	})
	return out, err
}

// AddServiceAccount adds an active service account. Its refusals are ErrAccountName, ErrRole, core.ErrNotAdmin,
// core.ErrServiceAccountExists and core.ErrServiceAccountMany.
func (s *Service) AddServiceAccount(ctx context.Context, by core.Actor, name, role, requestID string) (core.ServiceAccount, error) {
	name, err := visibleName(name, 100, ErrAccountName)
	if err != nil {
		return core.ServiceAccount{}, err
	}
	if !slices.Contains(core.Roles, role) {
		return core.ServiceAccount{}, ErrRole
	}
	a := core.ServiceAccount{Name: name, Role: role}
	if a.ID, err = core.NewID(); err != nil {
		return core.ServiceAccount{}, fmt.Errorf("auth: service account id: %w", err)
	}
	err = s.changing(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if _, err := admins(ctx, tx, by); err != nil {
			return err
		}
		if err := roomForAccount(ctx, tx); err != nil {
			return err
		}
		if a, err = tx.InsertServiceAccount(ctx, a, nameKey(a.Name)); err != nil {
			return err
		}
		return auditToken(ctx, tx, by, "service_account.create", "service_account", a.ID, requestID, map[string]any{"role": role})
	})
	if err != nil {
		return core.ServiceAccount{}, err
	}
	return a, nil
}

func roomForAccount(ctx context.Context, tx *store.OrgTx) error {
	all, err := tx.ServiceAccounts(ctx)
	if err != nil {
		return err
	}
	active := 0
	for _, a := range all {
		if a.Active {
			active++
		}
	}
	if active >= core.MaxServiceAccounts {
		return core.ErrServiceAccountMany
	}
	return nil
}

// AccountEdit is a change to a service account; what is nil stays.
type AccountEdit struct {
	Role   *string
	Active *bool
}

// EditServiceAccount gives a service account another role, disables it, which revokes its tokens for good, or enables it again.
func (s *Service) EditServiceAccount(ctx context.Context, by core.Actor, id uuid.UUID, e AccountEdit, requestID string) (core.ServiceAccount, error) {
	if e.Role != nil && !slices.Contains(core.Roles, *e.Role) {
		return core.ServiceAccount{}, ErrRole
	}
	var out core.ServiceAccount
	err := s.changing(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if _, err := admins(ctx, tx, by); err != nil {
			return err
		}
		old, err := tx.ServiceAccountForUpdate(ctx, id)
		if err != nil {
			return err
		}
		out = old
		diff := map[string]any{}
		if e.Role != nil && *e.Role != old.Role {
			out.Role = *e.Role
			diff["role"] = []string{old.Role, out.Role}
		}
		if e.Active != nil && *e.Active != old.Active {
			out.Active = *e.Active
			diff["active"] = out.Active
		}
		if len(diff) == 0 {
			return nil
		}
		if out.Active && !old.Active {
			if err := roomForAccount(ctx, tx); err != nil {
				return err
			}
		}
		if err := tx.UpdateServiceAccount(ctx, out, nameKey(out.Name)); err != nil {
			return err
		}
		out.Etag++
		return auditToken(ctx, tx, by, "service_account.update", "service_account", id, requestID, diff)
	})
	if err != nil {
		return core.ServiceAccount{}, err
	}
	s.dropTokensOf(id)
	return out, nil
}

// OldNodesError refuses a token while a live node would ignore it; nothing was written.
type OldNodesError struct{ Names string }

func (e *OldNodesError) Error() string {
	return "these nodes run a release that doesn't check tokens: " + e.Names
}

// AddServiceAccountToken makes a token for a service account, valid for days, and returns its text, this once. Its refusals are
// ErrTokenName, ErrRole, ErrTokenExpiry, core.ErrNotAdmin, *OldNodesError and those of store.OrgTx.AddToken.
func (s *Service) AddServiceAccountToken(ctx context.Context, by core.Actor, account uuid.UUID, name, role string, days int, requestID string) (string, core.TokenView, error) {
	return s.addToken(ctx, by, core.NewToken{ServiceAccount: account, Name: name, Role: role, By: by}, days, requestID)
}

func (s *Service) addToken(ctx context.Context, by core.Actor, n core.NewToken, days int, requestID string) (string, core.TokenView, error) {
	none := core.TokenView{}
	var err error
	if n.Name, err = visibleName(n.Name, 80, ErrTokenName); err != nil {
		return "", none, err
	}
	if !slices.Contains(core.Roles, n.Role) {
		return "", none, ErrRole
	}
	if days < 1 || days > core.TokenMaxDays {
		return "", none, ErrTokenExpiry
	}
	owner, ownerID := core.ActorUser, n.User
	if n.ServiceAccount != uuid.Nil {
		owner, ownerID = core.ActorServiceAccount, n.ServiceAccount
	}
	text, secret, err := newSecret(owner)
	if err != nil {
		return "", none, err
	}
	if n.ID, err = core.NewID(); err != nil {
		return "", none, fmt.Errorf("auth: token id: %w", err)
	}
	n.Hash, n.Last4 = secret.hash, text[len(text)-4:]
	var out core.TokenView
	err = s.changing(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if _, err := admins(ctx, tx, by); err != nil {
			return err
		}
		live, err := tx.LiveMembers(ctx, signInLive, marksSeen)
		if err != nil {
			return err
		}
		if names := Nodes(live).lacking(core.CapTokensV1); names != "" {
			return &OldNodesError{Names: names}
		}
		now, err := tx.AuthClock(ctx)
		if err != nil {
			return err
		}
		n.Expires = now.Add(time.Duration(days) * 24 * time.Hour)
		if err := tx.AddToken(ctx, n); err != nil {
			return err
		}
		if err := auditToken(ctx, tx, by, "token.create", "token", n.ID, requestID,
			map[string]any{"owner_kind": string(owner), "owner_id": ownerID.String(), "role": n.Role, "expires_at": n.Expires.UTC().Format(time.RFC3339)}); err != nil {
			return err
		}
		all, err := tx.Tokens(ctx)
		if err != nil {
			return err
		}
		i := slices.IndexFunc(all, func(v core.TokenView) bool { return v.ID == n.ID })
		if i < 0 {
			return core.ErrTokenNotFound
		}
		out = all[i]
		return nil
	})
	if err != nil {
		return "", none, err
	}
	return text, out, nil
}

// Tokens lists everybody's tokens by expiry, those that ended for 90 days more.
func (s *Service) Tokens(ctx context.Context) ([]core.TokenView, error) {
	var out []core.TokenView
	err := s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = tx.Tokens(ctx)
		return err
	})
	return out, err
}

// MadeFor are the live tokens for service accounts that a user made: a new password for the user doesn't end them.
func MadeFor(all []core.TokenView, user uuid.UUID) []core.TokenView {
	return slices.DeleteFunc(slices.Clone(all), func(v core.TokenView) bool {
		return v.State != core.TokenLive || v.Owner.Kind != core.ActorServiceAccount || v.CreatedBy.Kind != core.ActorUser || v.CreatedBy.ID != user
	})
}

// RevokeToken ends a token for good; false when it had been revoked already. core.ErrTokenNotFound: there is none.
func (s *Service) RevokeToken(ctx context.Context, by core.Actor, id uuid.UUID, requestID string) (bool, error) {
	revoked := false
	err := s.changing(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if _, err := admins(ctx, tx, by); err != nil {
			return err
		}
		var err error
		if revoked, err = tx.RevokeToken(ctx, id); err != nil {
			return err
		}
		if revoked {
			return auditToken(ctx, tx, by, "token.revoke", "token", id, requestID, map[string]any{})
		}
		all, err := tx.Tokens(ctx)
		if err == nil && !slices.ContainsFunc(all, func(v core.TokenView) bool { return v.ID == id }) {
			err = core.ErrTokenNotFound
		}
		return err
	})
	if err != nil {
		return false, err
	}
	s.tokens.dropIf(func(k knownToken) bool { return k.ID == id })
	return revoked, nil
}
