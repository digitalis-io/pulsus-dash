package leader

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The PulsusDB-partition yield (#593, ADR-0073 §8): a leader that alone has lost PulsusDB hands
// the lease to a standby that still reaches it. The watcher runs once per term; the lease ends the
// term, releases and holds off (lease.Lease.Yield).

// Partition is this process's PulsusDB health (pdbsource.Health).
type Partition interface {
	// Partitioned reports whether no call got headers for the window while one got none, the
	// streak's start and the health generation.
	Partitioned() (since time.Time, gen uint64, ok bool)
	// Still reports whether it is still partitioned with generation gen unchanged.
	Still(gen uint64) bool
}

// PeersDB reads the live, unwedged members with a fresh PulsusDB answer (store.Db).
type PeersDB interface {
	ReachablePeers(ctx context.Context, self uuid.UUID, live, fresh time.Duration) ([]uuid.UUID, error)
}

// YieldParams are the yield watcher's timings: the check interval, the least gap between two
// yields of this process, and a peer's heartbeat (Live) and PulsusDB answer (Fresh) ages. Zero
// fields are 5 s, 5 min, 15 s and 30 s.
type YieldParams struct{ Every, MinGap, Live, Fresh time.Duration }

func (p YieldParams) withDefaults() YieldParams {
	if p.Every <= 0 {
		p.Every = 5 * time.Second
	}
	if p.MinGap <= 0 {
		p.MinGap = 5 * time.Minute
	}
	if p.Live <= 0 {
		p.Live = core.MemberLiveness
	}
	if p.Fresh <= 0 {
		p.Fresh = 30 * time.Second
	}
	return p
}

// peersTimeout bounds one ReachablePeers read.
const peersTimeout = 2 * time.Second

// The skip reasons of alerting_yield_skipped.
const (
	skipMinGap          = "min_gap"
	skipPeersUnreadable = "peers_unreadable"
	skipNoPeer          = "no_peer"
	skipRecovered       = "recovered"
)

// yielder is the lease's Yield (lease.Lease); the watcher's tests replace it.
type yielder interface {
	Yield(f core.Fence, successor uuid.UUID, still func() bool) bool
}

// watch is the yield watcher of term f (#593 §4.4): every Yield.Every while partitioned, unless
// this process yielded within MinGap, it reads the reachable peers and, with one, asks y to yield
// with the health re-check Still(gen) of the generation it saw partitioned: headers received
// since then refuse the yield. A skip is logged once per reason per streak; the streak resets
// when the health is no longer partitioned and after a yield. It returns when ctx (the term) ends.
func (c *Candidate) watch(ctx context.Context, f core.Fence, y yielder) {
	p := c.d.Yield
	t := time.NewTicker(p.Every)
	defer t.Stop()
	lastSkip := ""
	skip := func(reason string) {
		if reason != lastSkip {
			c.log.Info("alerting_yield_skipped", "token", f.Token, "reason", reason)
			lastSkip = reason
		}
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		since, gen, ok := c.d.Partition.Partitioned()
		if !ok {
			lastSkip = ""
			continue
		}
		c.mu.Lock()
		last := c.lastYield
		c.mu.Unlock()
		if !last.IsZero() && c.d.Now().Sub(last) < p.MinGap {
			skip(skipMinGap)
			continue
		}
		pctx, cancel := context.WithTimeout(ctx, peersTimeout)
		peers, err := c.peers.ReachablePeers(pctx, c.d.Self.Instance, p.Live, p.Fresh)
		cancel()
		switch {
		case ctx.Err() != nil:
			return
		case err != nil:
			skip(skipPeersUnreadable)
			continue
		case len(peers) == 0:
			skip(skipNoPeer)
			continue
		}
		part := c.d.Partition
		if !y.Yield(f, peers[0], func() bool { return part.Still(gen) }) {
			skip(skipRecovered) // PulsusDB answered since gen, or the term ended
			continue
		}
		c.mu.Lock()
		c.lastYield = c.d.Now()
		c.mu.Unlock()
		lastSkip = ""
		c.log.Warn("alerting_yield", "token", f.Token, "failing_since", since.UTC().Format(time.RFC3339Nano), "peer", peers[0].String())
	}
}
