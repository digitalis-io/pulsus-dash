package feed

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The WebSocket close codes the hub ends a session with (§3.2).
const (
	CloseNormal       = 1000
	CloseGoingAway    = 1001 // the replica shuts down
	ClosePolicy       = 1008 // a bad message, or none for 60 s
	CloseTooBig       = 1009 // a message over 4 KiB
	CloseSlowConsumer = 4001 // over 32 MiB queued, or a snapshot unread past its wait (T06 §4.10)
	CloseSignedOut    = 4401 // the user's session ended, or sign-in was turned on or off (#60)
)

// CloseReason is why a session ended: the WebSocket close code and its text.
type CloseReason struct {
	Code int
	Text string
}

// errBadMessage is a client message the protocol does not allow (close 1008).
var errBadMessage = errors.New("feed: bad message")

// subPattern is a subscription id; uidPattern a rule uid.
var (
	subPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	uidPattern = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
)

// subscribeTimeout bounds the resolution of a subscription's rule uids.
const subscribeTimeout = 5 * time.Second

// Session is one socket's state: its subscriptions and its queue of server messages. The queue
// is the session's own (deliver never blocks); a pump hands its messages to Out in order.
type Session struct {
	h   *Hub
	rc  *core.RequestCtx
	ctx context.Context
	end context.CancelFunc

	// regMu orders a subscription's registration against the end of the one that had its id
	// (Hub.finish). Lock order: regMu, then a subscription's send lock, then Hub.mu, then mu.
	regMu  sync.Mutex
	mu     sync.Mutex
	q      [][]byte
	queued int
	peak   int
	signal chan struct{}
	closed bool
	reason CloseReason
	subs   map[string]*sub
	// snapTime is the wall time of the completed snapshots' live rows, first read to last frame
	// queued; snapWaited is the backpressure waits within it (#670 §3.5).
	snapTime   time.Duration
	snapWaited time.Duration
	snapCount  int // completed snapshots timed

	out  chan []byte
	done chan struct{}
}

func newSession(h *Hub, rc *core.RequestCtx, parent context.Context) *Session {
	ctx, cancel := context.WithCancel(parent)
	s := &Session{h: h, rc: rc, ctx: ctx, end: cancel, signal: make(chan struct{}, 1), subs: map[string]*sub{},
		out: make(chan []byte), done: make(chan struct{})}
	go s.pump()
	return s
}

// pump hands the queued messages to Out, in order, until the session ends.
func (s *Session) pump() {
	for {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return
		}
		if len(s.q) == 0 {
			s.mu.Unlock()
			select {
			case <-s.signal:
				continue
			case <-s.done:
				return
			}
		}
		b := s.q[0]
		s.mu.Unlock()
		select {
		case s.out <- b:
		case <-s.done:
			return
		}
		// The message counts as queued until it is taken (§4.3 backpressure).
		s.mu.Lock()
		if !s.closed && len(s.q) > 0 {
			s.q[0] = nil
			s.q = s.q[1:]
			s.queued -= len(b)
		}
		s.mu.Unlock()
	}
}

// Out is the session's server messages, in order.
func (s *Session) Out() <-chan []byte { return s.out }

// Done is closed when the session ends.
func (s *Session) Done() <-chan struct{} { return s.done }

// Reason is why the session ended (zero while it runs).
func (s *Session) Reason() CloseReason {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reason
}

// Close ends the session: the socket closed (code 1000).
func (s *Session) Close() { s.End(CloseReason{Code: CloseNormal}) }

// End ends the session with r: its subscriptions stop, Done closes and Reason is r. Only the first
// End counts.
func (s *Session) End(r CloseReason) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed, s.reason = true, r
	s.q, s.queued = nil, 0
	s.mu.Unlock()
	s.end()
	close(s.done)
	s.h.forget(s, r.Code)
}

// deliver queues one server message; it never blocks. A queue over the limit ends the session
// with 4001 (T06 §4.10).
func (s *Session) deliver(b []byte) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.q = append(s.q, b)
	s.queued += len(b)
	s.peak = max(s.peak, s.queued)
	over := s.queued > s.h.lim.queueMax
	s.mu.Unlock()
	if over {
		s.End(CloseReason{Code: CloseSlowConsumer, Text: "slow consumer"})
		return
	}
	select {
	case s.signal <- struct{}{}:
	default:
	}
}

// queuedBytes is the bytes waiting in the queue.
func (s *Session) queuedBytes() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.queued
}

// peakQueued is the most bytes the session ever held queued.
func (s *Session) peakQueued() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.peak
}

// snapshotTime is the wall time of the session's completed snapshots' live rows, from the first
// read to the last frame queued (reads, encoding and any backpressure wait). It is recorded before
// the last frame is queued, so a client holding that frame reads it complete.
func (s *Session) snapshotTime() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapTime
}

// snapshotWaited is the time the session's snapshots waited for room (the sendFrame waits; #670).
// It is within snapshotTime, never subtracted from it.
func (s *Session) snapshotWaited() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapWaited
}

func (s *Session) addSnapWaited(d time.Duration) {
	s.mu.Lock()
	s.snapWaited += d
	s.mu.Unlock()
}

// snapshotCount is the number of completed snapshots whose time is in snapshotTime.
func (s *Session) snapshotCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapCount
}

func (s *Session) addSnapTime(d time.Duration) {
	s.mu.Lock()
	s.snapCount++
	s.snapTime += d
	s.mu.Unlock()
}

func (s *Session) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

// clientMsg is any client message (§3.2).
type clientMsg struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	Filter *struct {
		RuleUIDs []string `json:"ruleUids"`
	} `json:"filter"`
	ResumeSeq *int64 `json:"resumeSeq"`
}

// Handle applies one client message; an error closes the socket with 1008. Failures that end one
// subscription (an invalid filter, an unknown rule, a store failure) are alerts.error messages,
// not errors.
func (s *Session) Handle(ctx context.Context, msg []byte) error {
	var m clientMsg
	if err := json.Unmarshal(msg, &m); err != nil {
		return fmt.Errorf("%w: %w", errBadMessage, err)
	}
	switch m.Type {
	case "ping":
		s.deliver([]byte(`{"type":"pong"}`))
		return nil
	case "alerts.unsubscribe":
		if !subPattern.MatchString(m.ID) {
			return fmt.Errorf("%w: unsubscribe id", errBadMessage)
		}
		s.h.unsubscribe(s, m.ID)
		return nil
	case "alerts.subscribe":
		s.subscribe(ctx, m)
		return nil
	case "incidents.subscribe":
		s.isubscribe(m)
		return nil
	}
	return fmt.Errorf("%w: type %q", errBadMessage, m.Type)
}

// subscribe validates and resolves a subscription, registers it BUFFERING and starts its snapshot
// (§4.3).
func (s *Session) subscribe(ctx context.Context, m clientMsg) {
	invalid := func(why string) { s.deliver(errorFrame(m.ID, codeSubscribeInvalid, why)) }
	if !subPattern.MatchString(m.ID) {
		s.deliver(errorFrame("", codeSubscribeInvalid, "the subscription id is invalid"))
		return
	}
	// An error with an id ends that subscription (§3.2): an id in use ends the subscription that
	// has it before anything else is checked, so no id-bearing error leaves it running. The
	// client may subscribe with the id again.
	s.mu.Lock()
	old := s.subs[m.ID]
	s.mu.Unlock()
	if old != nil && s.h.finish(old, errorFrame(m.ID, codeDuplicate, "the subscription id was in use: that subscription ended")) {
		return
	}
	var uids []string
	if m.Filter != nil {
		uids = m.Filter.RuleUIDs
	}
	if len(uids) > s.h.lim.uids {
		invalid(fmt.Sprintf("at most %d rule uids", s.h.lim.uids))
		return
	}
	for _, u := range uids {
		if !uidPattern.MatchString(u) {
			invalid("a rule uid is invalid")
			return
		}
	}
	s.mu.Lock()
	n := len(s.subs)
	s.mu.Unlock()
	if n >= s.h.lim.subs {
		s.deliver(errorFrame(m.ID, codeTooManySubs, fmt.Sprintf("at most %d subscriptions per socket", s.h.lim.subs)))
		return
	}
	var rules map[uuid.UUID]string
	if len(uids) > 0 {
		rctx, cancel := context.WithTimeout(ctx, subscribeTimeout)
		resolved, err := s.h.resolve(rctx, s.rc, uids)
		cancel()
		if err != nil {
			s.deliver(errorFrame(m.ID, reasonOf(err), "the subscription could not be resolved"))
			return
		}
		if resolved == nil {
			s.deliver(errorFrame(m.ID, codeNotFound, "a rule is unknown or not readable"))
			return
		}
		rules = resolved
	}
	sb := &sub{id: m.ID, sess: s, all: len(uids) == 0, rules: rules, buf: map[core.InstanceKey]time.Time{}}
	sb.ctx, sb.cancel = context.WithCancel(s.ctx)
	s.regMu.Lock()
	s.mu.Lock()
	if s.closed || s.subs[m.ID] != nil || len(s.subs) >= s.h.lim.subs {
		s.mu.Unlock()
		s.regMu.Unlock()
		invalid("the subscription id is in use")
		return
	}
	s.subs[m.ID] = sb
	s.mu.Unlock()
	s.h.register(sb, m.ResumeSeq)
	s.regMu.Unlock()
}

// isubscribe registers an incident subscription (#695 §4.2), BUFFERING, and starts its snapshot:
// the alert subscriptions' id space, cap and duplicate rule; no filter.
func (s *Session) isubscribe(m clientMsg) {
	if !subPattern.MatchString(m.ID) {
		s.deliver(errorFrame("", codeSubscribeInvalid, "the subscription id is invalid"))
		return
	}
	s.mu.Lock()
	old := s.subs[m.ID]
	s.mu.Unlock()
	if old != nil && s.h.finish(old, errorFrame(m.ID, codeDuplicate, "the subscription id was in use: that subscription ended")) {
		return
	}
	if m.Filter != nil || m.ResumeSeq != nil {
		s.deliver(errorFrame(m.ID, codeSubscribeInvalid, "an incident subscription takes no filter and no resumeSeq"))
		return
	}
	s.mu.Lock()
	n := len(s.subs)
	s.mu.Unlock()
	if n >= s.h.lim.subs {
		s.deliver(errorFrame(m.ID, codeTooManySubs, fmt.Sprintf("at most %d subscriptions per socket", s.h.lim.subs)))
		return
	}
	sb := &sub{id: m.ID, sess: s, all: true, buf: map[core.InstanceKey]time.Time{}, inc: newIncState()}
	sb.ctx, sb.cancel = context.WithCancel(s.ctx)
	s.regMu.Lock()
	s.mu.Lock()
	if s.closed || s.subs[m.ID] != nil || len(s.subs) >= s.h.lim.subs {
		s.mu.Unlock()
		s.regMu.Unlock()
		s.deliver(errorFrame(m.ID, codeSubscribeInvalid, "the subscription id is in use"))
		return
	}
	s.subs[m.ID] = sb
	s.mu.Unlock()
	s.h.register(sb, nil)
	s.regMu.Unlock()
}
