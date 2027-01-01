package gateway

import (
	"cmp"
	"context"
	"errors"
	"strconv"
	"sync"
	"time"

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
	pausesKept  = 4096 // of a tenant; as many labels are known to have very many values
	manyAge     = 6 * time.Hour
	goesOnLater = 5 * time.Second
	listFind    = 20 * time.Second // of a search among the values of a label
	listWait    = 20 * time.Second // for its turn
	listQuick   = 2 * time.Second  // of a read that only adds a number, or looks into one of many labels
	listBrisk   = time.Second      // one that took longer is the last for a while
)

// listRules are the times above, which tests make shorter, and what is remembered of late reads, of labels with very many values
// (listlabels.go), and of long reads (listlong.go).
type listRules struct {
	slow, longest, dear, find, wait, quick, brisk time.Duration
	pauses, many                                  keptReads
	built                                         keptReads // the newest lists, for who goes through their pages; what they are made from is kept with the other reads
	long                                          sync.Map  // binding ID → *longPlaces
	pages                                         pageTurns
}

func newListRules(now func() time.Time) listRules {
	memory := func(oldest time.Duration) keptReads {
		return keptReads{now: now, one: keptOfTenant, all: keptOfAll, most: pausesKept, oldest: oldest}
	}
	return listRules{slow: listSlow, longest: listLongest, dear: listDear, find: listFind, wait: listWait, quick: listQuick, brisk: listBrisk,
		pauses: memory(3 * pauseLast), many: memory(manyAge),
		built: keptReads{now: now, one: keptOfTenant, all: 2 * keptOfTenant, most: keptMost}}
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
	err   error  // of the source
	text  string // of a label whose searches are counted: the one that was late first
}

func (p *paused) Error() string { return "the source was " + string(p.why) }

// Unwrap is for the routes that share a read with the lists, and don't know of pauses.
func (p *paused) Unwrap() error { return p.err }

// errNotRead: it would take a read, and the one who asks doesn't wait for one.
var errNotRead = errors.New("not read yet")

// pause is the pause that holds for key now; nil: none. A person may end it, once in a minute for everybody.
func (q *promAsk) pause(key string) error {
	r := &q.p.lists
	v, _, ok := r.pauses.get(key, r.pauses.oldest)
	if !ok {
		return nil
	}
	if p := v.(*paused); q.holds(p) {
		return p
	}
	return nil
}

func (q *promAsk) holds(p *paused) bool {
	now := q.p.lists.pauses.now()
	return now.Before(p.until) && (!q.retry || now.Sub(p.tried) < pauseFirst)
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
// What a list can do without (spare) rests for a moment after any other failure, too, and everybody does without it.
func (q *promAsk) learn(ctx context.Context, key string, spare bool, err error) error {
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
	case spare:
		p.why, p.times, p.until = api.ListReasonReading, p.times-1, now.Add(promPartialAge)
	default:
		return err
	}
	if p.until.IsZero() {
		p.until = now.Add(min(pauseFirst<<min(p.times-1, 10), pauseLast))
	}
	r.pauses.put(q.rc.Tenant.Binding.ID, key, found{v: &p})
	return &p
}

// restKey is the key of the pause after a late or refused read, of any page or language: of what is asked and its parts, a text that is looked for
// among them, and not of its exact time. So asking again a moment later is the same question, while a time of another length, or one that
// ends on another day, is another: what is slow for somebody who looks at last week isn't for who looks at now.
func (q *promAsk) restKey(s stretch, what string, parts ...string) string {
	long, step := time.Duration(s.to-s.from)*time.Millisecond, 5*time.Minute
	if long >= 24*time.Hour {
		step = 24 * time.Hour
	} else if long >= time.Hour {
		step = time.Hour
	}
	ends := "now"
	if s.to < q.p.a.q.now().Add(-time.Hour).UnixMilli() {
		ends = strconv.FormatInt((s.to-1)/dayMs, 10)
	}
	return key(q.rc, "rest", append([]string{what, long.Truncate(step).String(), ends}, parts...)...)
}

// resting is a read that rests under a restKey after it was late or refused. Who calls it has looked at pause before.
func (q *promAsk) resting(ctx context.Context, rest string, f func(context.Context) (found, error)) (found, error) {
	if err := q.begins(rest); err != nil {
		return found{}, err
	}
	x, err := f(ctx)
	return x, q.learn(ctx, rest, false, tooLateOr(ctx, err))
}

// restingText is resting for one of many texts, or other choices of a person. Each rests by itself; two different ones that were late close them
// all for a while, by labelPause under the key all.
func (q *promAsk) restingText(ctx context.Context, rest, all, text string, f func(context.Context) (found, error)) (found, error) {
	if err := q.tryLabel(all); err != nil {
		return found{}, err
	}
	defer q.p.lists.pages.ends(all)
	return q.resting(ctx, rest, func(ctx context.Context) (found, error) {
		x, err := f(ctx)
		q.learnLabel(ctx, all, text, tooLateOr(ctx, err))
		return x, err
	})
}

// listWay is how a read of the lists goes.
type listWay struct {
	outside bool   // it isn't the database's work, and needs no place
	spare   bool   // a list can do without it
	anew    bool   // what is kept isn't good enough
	long    bool   // it may go on by itself
	names   bool   // of those that may: it goes before others
	label   string // it is a search among the values of a label, and this is the key of the label's pauses
	text    string // that it looks for
	soon    bool   // what it finds is kept for the time asked for and no longer, whatever it cost
	rest    string // the key of its pauses, where that isn't the key of the read: a restKey
	keptAs  string // the key of what it finds, where that isn't the key of the read and its pauses
}

// listRead is onceIn for the lists.
func (q *promAsk) listRead(ctx context.Context, k *keptReads, key string, age time.Duration, way listWay, f func(context.Context) (found, error)) (any, time.Time, error) {
	as, rest := cmp.Or(way.keptAs, key), cmp.Or(way.rest, key)
	if v, at, ok := k.get(as, age); ok && !way.anew {
		return v, at, nil
	}
	if err := q.pause(rest); err != nil {
		return nil, time.Time{}, err
	}
	a, rules := q.p.a, &q.p.lists
	within := a.within
	switch {
	case way.long:
		within = a.wait + rules.longest + time.Second
	case way.label != "":
		within = rules.wait + a.wait + rules.find + time.Second
	}
	r, err := a.runWithin(ctx, within, key, func(ctx context.Context) (any, error) {
		if v, at, ok := k.get(as, age); ok && !way.anew { // by a run that ended just now
			return timed{v, at}, nil
		}
		var out timed
		var x found
		var lasts time.Duration
		read := func(ctx context.Context) (err error) {
			if err := q.begins(rest); err != nil { // it began while this one waited for its place
				return err
			}
			out.at = k.now()
			began := time.Now()
			if x, err = f(ctx); time.Since(began) > rules.dear && !way.soon {
				lasts = listDearAge
			}
			return err
		}
		var err error
		switch {
		case way.outside:
			err = read(ctx)
		case way.long:
			err = q.t.read(ctx, func() error { return q.goingOn(ctx, key, way.names, read) })
		case way.label != "":
			err = q.searching(ctx, key, way, read)
		default:
			err = q.t.read(ctx, func() error { return read(ctx) })
		}
		if err = q.learn(ctx, rest, way.spare, err); err != nil {
			return nil, err
		}
		if x.brief { // the last good one stays
			if v, at, ok := k.get(as, promStartOldest); ok && !k.isBrief(as) {
				return timed{v, at}, nil
			}
		}
		out.v = x.v
		k.putAt(q.rc.Tenant.Binding.ID, as, x, out.at, lasts)
		return out, nil
	})
	if err != nil {
		return nil, time.Time{}, tooLateOr(ctx, err)
	}
	return r.(timed).v, r.(timed).at, nil
}

// current is listRead for a list that is shown as it was, for up to an hour, while it is read anew.
func (q *listAsk) current(ctx context.Context, k *keptReads, key string, way listWay, f func(context.Context) (found, error)) (any, time.Time, error) {
	if v, at, ok := k.get(key, promStartOldest); ok {
		if q.wait && !k.has(key, promListAge) && q.p.mayRenew(key, k.now()) {
			go func() { _, _, _ = q.listRead(context.WithoutCancel(ctx), k, key, promListAge, way, f) }()
		}
		return v, at, nil
	}
	if !q.wait {
		return nil, time.Time{}, cmp.Or(q.pause(key), errNotRead)
	}
	return q.listRead(ctx, k, key, promListAge, way, f)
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
