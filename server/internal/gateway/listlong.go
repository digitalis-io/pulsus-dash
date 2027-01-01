package gateway

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The long reads of the lists (T07-041): searches among the values of a label, and the names of all metrics or labels once they took
// over ten seconds. Together they have half of the places that these routes have in a tenant's budget, and each needs an ordinary one too.

// errNoLongPlace: a read took long, and there is no place for it to go on by itself.
var errNoLongPlace = errors.New("no place for another long read")

// longPlaces are those of a tenant.
type longPlaces struct {
	mu      sync.Mutex
	free    int
	waiting []chan struct{} // searches, the first one first; closed: it has the place
	only    bool            // there is one, which is for people
	alone   bool            // one goes on by itself
	names   int             // reads of all metrics under way, which may come to need one
}

func (q *promAsk) longPlaces() *longPlaces { return q.p.a.longPlaces(q.rc.Tenant.Binding.ID) }

func (a *analysisRoutes) longPlaces(binding uuid.UUID) *longPlaces {
	v, ok := a.prom.lists.long.Load(binding)
	if !ok {
		v, _ = a.prom.lists.long.LoadOrStore(binding, &longPlaces{free: max(1, a.budget()/2), only: a.budget() < 4})
	}
	return v.(*longPlaces)
}

// take waits for a place, in turn.
func (l *longPlaces) take(ctx context.Context, wait time.Duration) error {
	l.mu.Lock()
	if l.free > 0 && len(l.waiting) == 0 {
		l.free--
		l.mu.Unlock()
		return nil
	}
	mine := make(chan struct{})
	l.waiting = append(l.waiting, mine)
	l.mu.Unlock()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	err := error(pulsusdb.NewError(pulsusdb.KindBusy))
	select {
	case <-mine:
		return nil
	case <-timer.C:
	case <-ctx.Done():
		err = ctx.Err()
	}
	l.mu.Lock()
	i := slices.Index(l.waiting, mine)
	if i >= 0 {
		l.waiting = slices.Delete(l.waiting, i, i+1)
	}
	l.mu.Unlock()
	if i < 0 { // it got the place just then
		l.give()
	}
	return err
}

func (l *longPlaces) give() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.waiting) == 0 {
		l.free++
		return
	}
	close(l.waiting[0])
	l.waiting = l.waiting[1:]
}

// goOn gives a place to a read that goes on by itself: to one at a time, to metrics before labels, and only if nobody waits for it.
func (l *longPlaces) goOn(names bool) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.only || l.free == 0 || len(l.waiting) > 0 || l.alone || !names && l.names > 0 {
		return false
	}
	l.free--
	l.alone = true
	return true
}

func (l *longPlaces) ends() {
	l.mu.Lock()
	l.alone = false
	l.mu.Unlock()
	l.give()
}

func (l *longPlaces) reads(n int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.names += n
}

// goingOn runs a read in the place that it has. When it isn't done after listSlow, those who wait are told, and it goes on by itself for
// up to a minute in all, if it gets a long place too.
func (q *promAsk) goingOn(ctx context.Context, key string, names bool, read func(context.Context) error) error {
	places := q.longPlaces()
	if names {
		places.reads(1)
		defer places.reads(-1)
	}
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
	if !places.goOn(names) {
		cancel()
		if err := <-done; err == nil { // it was done just then
			return nil
		}
		return errNoLongPlace
	}
	defer places.ends()
	q.p.a.flights.goOn(key)
	return <-done
}

// searching runs a search among values: in a long place, which it waits for, and then to its end, whoever waits. Two texts that were late
// close the label to all others for a while (way.label).
func (q *promAsk) searching(ctx context.Context, key string, way listWay, read func(context.Context) error) error {
	places := q.longPlaces()
	if err := places.take(ctx, q.p.lists.wait); err != nil {
		return err
	}
	defer places.give()
	q.p.a.flights.stay(key)
	return q.t.read(ctx, func() error {
		if err := q.tryLabel(way.label); err != nil {
			return err
		}
		err := errors.New("panic")
		defer func() {
			q.learnLabel(ctx, way.label, way.text, err)
			q.p.lists.pages.ends(way.label)
		}()
		err = read(ctx)
		return err
	})
}

// labelPause is the pause of a label that holds now; nil: none.
func (q *promAsk) labelPause(key string) error {
	if v, _, ok := q.p.lists.pauses.get(key, 3*pauseLast); ok && q.holds(v.(*paused)) {
		return v.(*paused)
	}
	return nil
}

// tryLabel is labelPause for a search that is about to begin; learnLabel follows. In a label where a text was late lately only one is tried at a time.
func (q *promAsk) tryLabel(key string) error {
	r := &q.p.lists
	now := r.pauses.now()
	r.pages.mu.Lock()
	defer r.pages.mu.Unlock()
	if err := q.labelPause(key); err != nil {
		return err
	}
	if v, _, ok := r.pauses.get(key, 3*pauseLast); ok {
		p := *v.(*paused)
		if p.text != "" && r.pages.running[key] > 0 {
			return &paused{why: api.ListReasonSlow, until: now.Add(listFind), err: pulsusdb.NewError(pulsusdb.KindTimeout)}
		}
		if now.Before(p.until) { // somebody tries again by hand
			p.tried = now
			r.pauses.put(q.rc.Tenant.Binding.ID, key, found{v: &p})
		}
	}
	if r.pages.running == nil {
		r.pages.running = map[string]int{}
	}
	r.pages.running[key]++
	return nil
}

// learnLabel remembers how a search ended: the first text that was late, and a pause from the second one on. A good one ends that; a lost
// connection or a busy source says nothing. Reads of numbers go by it too, with the label in place of the text.
func (q *promAsk) learnLabel(ctx context.Context, key, text string, err error) {
	r := &q.p.lists
	now := r.pauses.now()
	r.pages.mu.Lock()
	defer r.pages.mu.Unlock()
	var unsent *paused
	late := ctx.Err() == nil && !errors.As(err, &unsent) && kindOf(err) == pulsusdb.KindTimeout
	if err != nil && !late {
		return
	}
	p := paused{}
	v, _, ok := r.pauses.get(key, 3*pauseLast)
	if ok && late {
		p = *v.(*paused)
	}
	switch {
	case !late && !ok: // as it mostly is
		return
	case late && p.text == "":
		p.text = text
	case late && (p.times > 0 || p.text != text):
		p.why, p.err, p.tried = api.ListReasonSlow, err, now
		p.until = now.Add(min(pauseFirst<<min(p.times, 10), pauseLast))
		p.times++
	}
	r.pauses.put(q.rc.Tenant.Binding.ID, key, found{v: &p})
}

// ends is for a search that tryLabel has let begin.
func (p *pageTurns) ends(label string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.running[label]--; p.running[label] == 0 {
		delete(p.running, label)
	}
}

// pageTurns let each page have one search among values at a time (by who asks and the page's own text). While it runs only the
// newest text of the page waits, and is next; one that it replaces is superseded. Without a page nobody replaces anybody.
type pageTurns struct {
	mu      sync.Mutex
	m       map[string]*pageTurn
	running map[string]int // searches in a label (listWay.label)
}

type pageTurn struct {
	text string
	n    int // requests for that text
	next *nextTurn
}

type nextTurn struct {
	text string
	n    int           // requests that wait for it
	over chan struct{} // closed: it is its turn, or there is a newer one
	late bool          // the latter
}

func superseded() error {
	return &pulsusdb.Error{Kind: pulsusdb.KindBusy, Reason: "superseded", RetryAfter: "1", Message: "a newer search of the same page took its turn"}
}

// take waits for the turn of text. give must be called when its read is over.
func (p *pageTurns) take(ctx context.Context, page, text string, wait time.Duration) (give func(), err error) {
	give = func() { p.give(page) }
	p.mu.Lock()
	t := p.m[page]
	switch {
	case t == nil:
		if p.m == nil {
			p.m = map[string]*pageTurn{}
		}
		p.m[page] = &pageTurn{text: text, n: 1}
		p.mu.Unlock()
		return give, nil
	case t.text == text:
		t.n++
		p.mu.Unlock()
		return give, nil
	}
	mine := t.next
	if mine == nil || mine.text != text {
		if mine != nil {
			mine.late = true
			close(mine.over)
		}
		mine = &nextTurn{text: text, over: make(chan struct{})}
		t.next = mine
	}
	mine.n++
	p.mu.Unlock()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-mine.over:
		if mine.late {
			return nil, superseded()
		}
		return give, nil
	case <-timer.C:
		err = pulsusdb.NewError(pulsusdb.KindBusy)
	case <-ctx.Done():
		err = ctx.Err()
	}
	p.mu.Lock()
	came := t.next != mine && !mine.late // just then
	if mine.n--; mine.n == 0 && t.next == mine {
		t.next = nil
	}
	p.mu.Unlock()
	if came {
		give()
	}
	return nil, err
}

func (p *pageTurns) give(page string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	t := p.m[page]
	if t.n--; t.n > 0 {
		return
	}
	if t.next == nil {
		delete(p.m, page)
		return
	}
	t.text, t.n = t.next.text, t.next.n
	close(t.next.over)
	t.next = nil
}

// turn waits until the page of q, if it has one, may run the search under key. What it gives ends the turn, or has the run
// end it, which may outlast the request.
func (q *listAsk) turn(ctx context.Context, run string) (end func(), err error) {
	if q.page == "" {
		return func() {}, nil
	}
	who := key(q.rc, "page", q.rc.Principal.ID, q.rc.Actor.ID.String(), q.rc.Actor.Token.String(), q.page)
	give, err := q.p.lists.pages.take(ctx, who, run, q.p.lists.wait)
	if err != nil {
		return nil, err
	}
	return func() {
		over := q.p.a.flights.over(run)
		if over == nil {
			give()
			return
		}
		go func() {
			<-over
			give()
		}()
	}, nil
}
