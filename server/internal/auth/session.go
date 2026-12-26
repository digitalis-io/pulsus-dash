package auth

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/singleflight"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Session is a live session and its user.
type Session struct {
	User              uuid.UUID
	Name, Email, Role string
}

// Principal is the user as a request's caller; its id is the user's.
func (s *Session) Principal() core.Principal { return *new(core.Principal) }

// Actor is the user as the author of a write.
func (s *Session) Actor() core.Actor { return *new(core.Actor) }

const (
	// freshFor is how long an answer about a session or the switch is used without asking again: within it, a
	// sign-out, a disabling or a new role on another node holds here too.
	freshFor = 2 * time.Second
	// staleFor is how long a session is taken for live while the database doesn't answer.
	staleFor = time.Minute
	// retryAfter is the pause between two questions the database didn't answer.
	retryAfter = time.Second
	// dbTimeout bounds one question.
	dbTimeout = 2 * time.Second
)

type entry struct {
	s        Session
	absolute time.Time
	at       time.Time // when the question was asked
}

// cache holds what the process knows about sessions and the switch. One question is in flight for each session.
type cache struct {
	db     *store.Db
	org    core.OrgID
	now    func() time.Time
	warn   func(ctx context.Context, what string, err error)
	flight singleflight.Group

	mu       sync.Mutex
	sessions map[[32]byte]entry
	gen      uint64    // counts the drops: an answer asked for before one is neither used nor kept after it
	failed   time.Time // the last question about a session that wasn't answered
	on       bool
	onAt     time.Time // when the switch was last asked, answered or not
}

func newCache(Options) *cache { return &cache{} }

// On reports whether sign-in is required. The answer is at most 2 s old; while the database doesn't answer it
// stays what it was, and never falls back to off.
func (s *Service) On(ctx context.Context) bool { return *new(bool) }

func (c *cache) switchOn(ctx context.Context) bool { return *new(bool) }

// Session returns the live session of a cookie, ErrNoSession, or ErrUnavailable when the database doesn't answer
// and hasn't confirmed the session in the last minute.
func (s *Service) Session(ctx context.Context, t Token) (*Session, error) {
	return nil, ErrNoSession
}

func (c *cache) session(ctx context.Context, t Token) (*Session, error) {
	return *new(*Session), *new(error)
}

// ask looks the session up and moves its idle expiry when due. It runs for everyone who waits, so it doesn't end
// with the request that started it.
func (c *cache) ask(ctx context.Context, t Token, gen uint64) (*Session, error) {
	return *new(*Session), *new(error)
}

// drop forgets a session that ended here.
func (c *cache) drop(hash [32]byte) {}

// dropUser forgets every session of a user who was changed here.
func (c *cache) dropUser(user uuid.UUID) {}

// sweep forgets what is too old to be used.
func (c *cache) sweep() {}
