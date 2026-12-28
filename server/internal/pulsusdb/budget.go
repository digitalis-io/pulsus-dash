package pulsusdb

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// class is the scheduling class of a call (T06 §4.10, T16-010): the alerting class (rule ticks and
// the alert source's metric types) has its own per-binding lane and retry budget, so a tick never
// queues behind board queries and board retries never use up its budget. Every other priority is
// interactive (boards, Explore, metric types; backtests until their own class).
type class uint8

const (
	classInteractive class = iota
	classAlerting
	// classAlertingProbe is the reserved probe slot of a binding's alerting lane (#593, T16-010):
	// capacity 1, runtimeinfo only, on the alerting transport and retry budget. Rule queries never
	// take it and probes never take a rule slot.
	classAlertingProbe
	// classToken is no class of its own calls: a call with an access token holds one of its places beside an interactive one (#60),
	// so all tokens together get half of a tenant's and a program in a loop can't keep the boards waiting.
	classToken
)

// classOf is the class of a request's priority.
func classOf(p core.Priority) class {
	switch p {
	case core.PriorityAlerting:
		return classAlerting
	case core.PriorityAlertingProbe:
		return classAlertingProbe
	}
	return classInteractive
}

// alerting reports whether c is served on the alerting transport and retry budget.
func (c class) alerting() bool { return c == classAlerting || c == classAlertingProbe }

// String is the class's name, also the log's class=.
func (c class) String() string {
	switch c {
	case classAlerting:
		return "alerting"
	case classAlertingProbe:
		return "alerting_probe"
	case classToken:
		return "token"
	}
	return "interactive"
}

// budgetKey is the retry budget of one class against one cluster: the probe slot shares the
// alerting class's budget.
func budgetKey(cluster string, c class) string {
	if c.alerting() {
		c = classAlerting
	}
	return cluster + "\x00" + c.String()
}

// retryBudget allows a retry only while retries stay within 10 % of the requests of the last
// 10 s, per cluster and class (T06-009, T16-010). Every attempt is a request; every retry is also a
// retry.
type retryBudget struct {
	mu       sync.Mutex
	clusters map[string]*[budgetBuckets]bucket
}

const budgetBuckets = 10 // one-second buckets

type bucket struct {
	sec           int64
	requests, ret int
}

func newRetryBudget() *retryBudget {
	return &retryBudget{clusters: map[string]*[budgetBuckets]bucket{}}
}

// record counts one attempt (and one retry if retry) at now.
func (b *retryBudget) record(cluster string, now time.Time, retry bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	w := b.clusters[cluster]
	if w == nil {
		w = &[budgetBuckets]bucket{}
		b.clusters[cluster] = w
	}
	sec := now.Unix()
	bk := &w[sec%budgetBuckets]
	if bk.sec != sec {
		*bk = bucket{sec: sec}
	}
	bk.requests++
	if retry {
		bk.ret++
	}
}

// allow reports whether one more retry fits: retries + 1 ≤ ⌊0.1 × (requests + 1)⌋ over the
// window, counting the retry itself in both.
func (b *retryBudget) allow(cluster string, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	w := b.clusters[cluster]
	requests, retries := 0, 0
	if w != nil {
		sec := now.Unix()
		for _, bk := range w {
			if bk.sec > sec-budgetBuckets && bk.sec <= sec {
				requests += bk.requests
				retries += bk.ret
			}
		}
	}
	return (retries+1)*10 <= requests+1
}

// slotWait is how long an interactive call waits for a tenant slot before KindBusy.
const slotWait = 50 * time.Millisecond

// laneKey is one class's lane of one binding.
type laneKey struct {
	id uuid.UUID
	c  class
}

// tenantLimiter bounds the calls in flight per tenant binding and class (T06 §4.10): n
// interactive slots, alerting alerting slots and one probe slot, in separate channels.
type tenantLimiter struct {
	n, alerting int
	slots       sync.Map // laneKey → chan struct{} with the class's capacity
}

// acquireFor takes the slots of a request's call: for one with an access token a token's first, then an interactive one.
func (l *tenantLimiter) acquireFor(ctx context.Context, id uuid.UUID, rc *core.RequestCtx) (func(), error) {
	c := classOf(rc.Priority)
	if c != classInteractive || rc.Actor.Token == uuid.Nil {
		return l.acquire(ctx, id, c)
	}
	token, err := l.acquire(ctx, id, classToken)
	if err != nil {
		return nil, err
	}
	shared, err := l.acquire(ctx, id, c)
	if err != nil {
		token()
		return nil, err
	}
	return func() { shared(); token() }, nil
}

// acquire takes a slot of binding id in class c; the returned func frees it once. An interactive
// call waits at most 50 ms (then KindBusy); an alerting call or a probe waits until ctx ends, never
// shed (its caller maps the ctx error: KindTimeout at the deadline).
func (l *tenantLimiter) acquire(ctx context.Context, id uuid.UUID, c class) (func(), error) {
	k := laneKey{id, c}
	v, ok := l.slots.Load(k)
	if !ok {
		n := l.n
		switch c {
		case classAlerting:
			n = l.alerting
		case classAlertingProbe:
			n = 1
		case classToken:
			n = max(1, l.n/2)
		}
		v, _ = l.slots.LoadOrStore(k, make(chan struct{}, n))
	}
	ch := v.(chan struct{})
	release := sync.OnceFunc(func() { <-ch })
	select {
	case ch <- struct{}{}:
		return release, nil
	default:
	}
	if c.alerting() {
		select {
		case ch <- struct{}{}:
			return release, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	t := time.NewTimer(slotWait)
	defer t.Stop()
	select {
	case ch <- struct{}{}:
		return release, nil
	case <-t.C:
		return nil, newError(KindBusy)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
