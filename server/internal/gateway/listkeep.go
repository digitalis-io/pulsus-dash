package gateway

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// How the lists of the query pages are read (T07-041), beyond the way of all reads in promreads.go: of whole hours, kept the longer
// the more a read costs, less and less often from a source that is late, and on for a while when it takes long.

const (
	listSlow    = 10 * time.Second // then who waits is told, and a read that may goes on by itself
	listLongest = time.Minute      // of such a read
	listDear    = 2 * time.Second  // a read that took longer
	listDearAge = 30 * time.Minute // is kept for so long
	pauseFirst  = time.Minute      // after a late or refused read; then twice as long each time
	pauseLast   = time.Hour
	pausesKept  = 4096 // of a tenant
	goesOnLater = 5 * time.Second
	listFind    = 20 * time.Second // of a search among the values of a label
	listWait    = 20 * time.Second // for its turn
	listQuick   = 2 * time.Second  // of a read that only adds a number, or looks into one of many labels
	listBrisk   = time.Second      // one that took longer is the last for a while
)

// listRules are the times above, which tests make shorter, and what is remembered of late reads.
type listRules struct {
	slow, longest, dear, find, wait, quick, brisk time.Duration
	pauses                                        keptReads
	built                                         keptReads // the newest lists, for who goes through their pages; what they are made from is kept with the other reads
	long                                          sync.Map  // binding ID → chan struct{}, for the one read that goes on by itself
}

func newListRules(now func() time.Time) listRules {
	return listRules{slow: listSlow, longest: listLongest, dear: listDear,
		pauses: keptReads{now: now, one: keptOfTenant, all: keptOfAll, most: pausesKept, oldest: 3 * pauseLast},
		built:  keptReads{now: now, one: keptOfTenant, all: 2 * keptOfTenant, most: keptMost}}
}

// hours is a time range as the lists read it: the source knows of a metric the hours in which it had samples, and nothing finer. So
// it goes out to whole hours, over 7 days to whole days, and everybody who asks within one asks for the same.
func (s stretch) hours() (out stretch, step int64) {
	step = time.Hour.Milliseconds()
	if s.to-s.from > 7*dayMs {
		step = dayMs
	}
	return stretch{s.from / step * step, (s.to + step - 1) / step * step}, step
}

// paused is why a read isn't sent: it was late or refused, and until then the source isn't asked again.
type paused struct {
	why   api.ListReason
	until time.Time
	times int
	tried time.Time
	err   error // of the source
}

func (p *paused) Error() string { return "the source was " + string(p.why) }

// Unwrap is for the routes that share a read with the lists, and don't know of pauses.
func (p *paused) Unwrap() error { return p.err }

// errNotRead: it would take a read, and the one who asks doesn't wait for one.
var errNotRead = errors.New("not read yet")

// errNoLongPlace: a read took long, and another one is going on by itself already.
var errNoLongPlace = errors.New("no place for another long read")

// pause is the pause that holds for key now; nil: none. A person may end it, once in a minute for everybody.
func (q *promAsk) pause(key string) error {
	r := &q.p.lists
	v, _, ok := r.pauses.get(key, r.pauses.oldest)
	if !ok {
		return nil
	}
	p, now := v.(*paused), r.pauses.now()
	if !now.Before(p.until) || q.retry && now.Sub(p.tried) >= pauseFirst {
		return nil
	}
	return p
}

// begins is pause for a read that is about to be sent. One that a person tries during a pause counts from now, whether they wait for it or not.
func (q *promAsk) begins(key string) error {
	r := &q.p.lists
	q.p.mu.Lock()
	defer q.p.mu.Unlock()
	if err := q.pause(key); err != nil {
		return err
	}
	if v, _, ok := r.pauses.get(key, r.pauses.oldest); ok && r.pauses.now().Before(v.(*paused).until) {
		trying := *v.(*paused)
		trying.tried = r.pauses.now()
		r.pauses.put(q.rc.Tenant.Binding.ID, key, found{v: &trying})
	}
	return nil
}

// learn remembers how a read ended, and gives the pause that it makes in place of its error. Only what the source itself was too
// slow for, or called too broad, makes one: never a lost connection, a source that is busy, or a read that nobody waited for.
func (q *promAsk) learn(ctx context.Context, key string, err error) error {
	var before *paused
	if errors.As(err, &before) { // it wasn't sent
		return err
	}
	r := &q.p.lists
	now := r.pauses.now()
	p := paused{times: 1, tried: now, err: err}
	if v, _, ok := r.pauses.get(key, r.pauses.oldest); ok {
		before := v.(*paused).times
		if err == nil && before > 0 {
			r.pauses.put(q.rc.Tenant.Binding.ID, key, found{v: &paused{}})
		}
		p.times += before
	}
	switch {
	case err == nil, ctx.Err() != nil:
		return err
	case errors.Is(err, errNoLongPlace): // not the source's fault, so that it isn't put off further
		p.why, p.times, p.err = api.ListReasonSlow, max(1, p.times-1), pulsusdb.NewError(pulsusdb.KindTimeout)
		p.until = now.Add(pauseFirst)
	case kindOf(err) == pulsusdb.KindTimeout:
		p.why = api.ListReasonSlow
	case kindOf(err) == pulsusdb.KindTooBroad:
		p.why = api.ListReasonRefused
	default:
		return err
	}
	if p.until.IsZero() {
		p.until = now.Add(min(pauseFirst<<min(p.times-1, 10), pauseLast))
	}
	r.pauses.put(q.rc.Tenant.Binding.ID, key, found{v: &p})
	return &p
}

// listRead is onceIn for the lists. long: the read may go on by itself.
func (q *promAsk) listRead(ctx context.Context, k *keptReads, key string, age time.Duration, inPlace, long bool, f func(context.Context) (found, error)) (any, time.Time, error) {
	if v, at, ok := k.get(key, age); ok {
		return v, at, nil
	}
	if err := q.pause(key); err != nil {
		return nil, time.Time{}, err
	}
	a, rules := q.p.a, &q.p.lists
	within := a.within
	if long {
		within = a.wait + rules.longest + time.Second
	}
	r, err := a.runWithin(ctx, within, key, func(ctx context.Context) (any, error) {
		if v, at, ok := k.get(key, age); ok { // by a run that ended just now
			return timed{v, at}, nil
		}
		var out timed
		var x found
		var lasts time.Duration
		read := func(ctx context.Context) (err error) {
			if err := q.begins(key); err != nil { // it began while this one waited for its place
				return err
			}
			out.at = k.now()
			began := time.Now()
			if x, err = f(ctx); time.Since(began) > rules.dear {
				lasts = listDearAge
			}
			return err
		}
		var err error
		switch {
		case !inPlace:
			err = read(ctx)
		case long:
			err = q.t.read(ctx, func() error { return q.goingOn(ctx, key, read) })
		default:
			err = q.t.read(ctx, func() error { return read(ctx) })
		}
		if err = q.learn(ctx, key, err); err != nil {
			return nil, err
		}
		if x.brief { // the last good one stays
			if v, at, ok := k.get(key, promStartOldest); ok && !k.isBrief(key) {
				return timed{v, at}, nil
			}
		}
		out.v = x.v
		k.putAt(q.rc.Tenant.Binding.ID, key, x, out.at, lasts)
		return out, nil
	})
	if err != nil {
		return nil, time.Time{}, tooLateOr(ctx, err)
	}
	return r.(timed).v, r.(timed).at, nil
}

// goingOn runs a read in the place that it has. When it isn't done after listSlow, those who wait are told, and it goes on by itself for
// up to a minute in all, if no other one of the tenant does.
func (q *promAsk) goingOn(ctx context.Context, key string, read func(context.Context) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- q.p.a.caught(ctx, func() error { return read(ctx) }) }()
	slow := time.NewTimer(q.p.lists.slow)
	defer slow.Stop()
	select {
	case err := <-done:
		return err
	case <-slow.C:
	}
	lane := q.p.lists.lane(q.rc.Tenant.Binding.ID)
	select {
	case lane <- struct{}{}:
		defer func() { <-lane }()
	default:
		cancel()
		if err := <-done; err == nil { // it was done just then
			return nil
		}
		return errNoLongPlace
	}
	q.p.a.flights.goOn(key)
	return <-done
}

func (r *listRules) lane(binding uuid.UUID) chan struct{} {
	v, ok := r.long.Load(binding)
	if !ok {
		v, _ = r.long.LoadOrStore(binding, make(chan struct{}, 1))
	}
	return v.(chan struct{})
}

// whyNot tells a list that isn't there, or is a part, from a failure: the source was late or refused, and when it may be asked again.
// False: any other error.
func (q *promAsk) whyNot(err error) (why api.ListReason, again time.Time, ok bool) {
	var p *paused
	switch {
	case errors.As(err, &p):
		return p.why, p.until, true
	case errors.Is(err, errNotRead):
		return api.ListReasonReading, time.Time{}, true
	case errors.Is(err, errGoesOn):
		return api.ListReasonSlow, q.p.a.q.now().Add(goesOnLater), true
	}
	return "", time.Time{}, false
}
