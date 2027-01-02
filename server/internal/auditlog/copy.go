package auditlog

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/otlplogs"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The optional copy of the audit log at a PulsusDB (ENT-019, docs/server/audit-log.md#the-copy). Every server runs a Copier; one at a time has the claim and sends one batch. Nothing waits for it: no
// transaction is open and no lock is held while it sends.

// copyLimits are how the copy goes on; the tests have quicker ones.
type copyLimits struct {
	every   time.Duration // a look at whether there is something to send
	pace    time.Duration // one batch for all servers
	claim   time.Duration // for how long a server has the copy to itself
	send    time.Duration // one request
	stop    time.Duration // what is under way when the server stops
	count   time.Duration // the counting of what is too old
	again   time.Duration // the first wait after a failure, doubled each time
	entries int           // of a batch
	diffs   int           // bytes of diffs read for it, as they are stored
	body    int           // bytes of its lines
}

var copyPart = copyLimits{every: 5 * time.Second, pace: time.Second, claim: time.Minute, send: 10 * time.Second, stop: 3 * time.Second, count: store.AuditReadTimeout, again: 5 * time.Second, entries: 500, diffs: 1 << 20, body: 512 << 10}

const (
	copyWait    = 5 * time.Minute  // the longest wait that is ours, and that after an answer that only an operator can mend
	copyAsked   = 15 * time.Minute // the longest that the source may ask for
	copyTx      = 20 * time.Second // one transaction; a statement that reads entries has AuditReadTimeout
	copyAhead   = time.Minute      // an entry may be so far ahead of the database's clock and keep its time
	copyCounted = 100_000          // entries that were too old are counted up to here
	copyQuiet   = time.Hour        // how long the same isn't said again
	copyTried   = 10               // entries tried one by one after one that is refused
)

// errCopyMask: what can't be masked now would be missing in the copy for good, so the entry waits, and all after it.
func errCopyMask(at time.Time) error {
	return fmt.Errorf("the entry %s can't be masked: the redaction policy can't be used, or a newer release wrote the entry", entryID(at))
}

// errCopyStops: the server stops between two requests.
var errCopyStops = errors.New("the server stops")

// doubt is what is known of the entries after the mark while the source refuses them, so that the next round goes on from there. It is this server's alone: another one that takes over begins anew.
type doubt struct {
	at      time.Time // the first entry
	n       int       // so many are to be sent next, 0: as many as fit
	refusal error     // the first was refused by itself, and the one at next is to be tried, which is 1 for the one after it
	next    int
	taken   bool     // it was taken, so those before it are tried once more
	again   int      // from this one on
	ids     []string // those that were refused again
}

// Copier sends a copy of the audit log.
type Copier struct {
	s                  *Service
	org                core.OrgID
	to                 *otlplogs.Sender
	maxAge             time.Duration
	log                *slog.Logger
	part               copyLimits
	entries, requests  *prometheus.CounterVec
	started            bool
	size               int // bytes of the lines of a request, since one was too large; 0: no such
	doubt              doubt
	ending             <-chan struct{} // closed when the server stops
	failing            bool
	saidWait, saidTime time.Time

	mu     sync.Mutex // what follows
	behind time.Duration
	readAt time.Time
	unread bool
}

// Copier returns the sender of the organisation's log; nothing is sent before Run. What is older than maxAge never is.
func (s *Service) Copier(org core.OrgID, to *otlplogs.Sender, maxAge time.Duration, l *slog.Logger, reg prometheus.Registerer) (*Copier, error) {
	c := &Copier{s: s, org: org, to: to, maxAge: maxAge, log: l, part: copyPart, readAt: time.Now(),
		entries: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_audit_copy_entries_total",
			Help: "Entries of the audit log by what became of their copy (sent, skipped)."}, []string{"result"}),
		requests: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_audit_copy_requests_total",
			Help: "Requests with the copy of the audit log by their outcome (taken, partly, refused, unavailable, misconfigured), and attempts that came to none (failed)."}, []string{"result"})}
	for _, r := range []string{"sent", "skipped"} {
		c.entries.WithLabelValues(r)
	}
	for _, r := range []string{"taken", "partly", "refused", "unavailable", "misconfigured", "failed"} {
		c.requests.WithLabelValues(r)
	}
	for _, m := range []prometheus.Collector{c.entries, c.requests, prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "dash_audit_copy_behind_seconds",
		Help: "How long the oldest entry of the audit log that isn't copied has waited; 0 if none waits."}, func() float64 { return c.behindNow().Seconds() })} {
		if err := reg.Register(m); err != nil {
			return nil, fmt.Errorf("audit copy metrics: %w", err)
		}
	}
	return c, nil
}

// Run sends until ctx ends. A batch under way then has a moment to come to its end, so that it isn't sent twice.
func (c *Copier) Run(ctx context.Context) {
	c.ending = ctx.Done()
	work, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	defer context.AfterFunc(ctx, func() { time.AfterFunc(c.part.stop, cancel) })()
	for {
		wait := c.round(work)
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// behindNow is the gauge. While nobody can tell, it may be as much more as that has lasted.
func (c *Copier) behindNow() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.unread {
		return c.behind + time.Since(c.readAt)
	}
	return c.behind
}

func (c *Copier) tx(ctx context.Context, fn func(ctx context.Context, tx *store.OrgTx) error) error {
	ctx, cancel := context.WithTimeout(ctx, copyTx)
	defer cancel()
	return c.s.db.Tx(ctx, c.org, fn)
}

// state reads how far the copy is, and begins it first if this server hasn't yet.
func (c *Copier) state(ctx context.Context) (st store.AuditCopyState, err error) {
	err = c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if !c.started {
			if err := tx.StartAuditCopy(ctx); err != nil {
				return err
			}
		}
		st, err = tx.AuditCopyState(ctx)
		return err
	})
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.unread = err != nil; c.unread {
		return st, err
	}
	c.started, c.readAt, c.behind = true, time.Now(), 0
	if !st.Oldest.IsZero() {
		c.behind = max(0, st.Now.Sub(st.Oldest))
		if !st.FailingSince.IsZero() { // that of an entry from a clock that is ahead says nothing
			c.behind = max(c.behind, st.Now.Sub(st.FailingSince))
		}
	}
	return st, nil
}

// round sends a batch if there is something to send and nobody else does, and says when to look again.
func (c *Copier) round(ctx context.Context) time.Duration {
	st, err := c.state(ctx)
	if err != nil {
		c.failed(ctx, err)
		return c.part.every
	}
	if c.failing && st.FailingSince.IsZero() {
		c.failing = false
		c.log.InfoContext(ctx, "audit_copy_sent", "help", "the copy of the audit log goes on")
	}
	if st.Oldest.IsZero() {
		c.size = 0
	}
	if st.Oldest.IsZero() || st.Busy {
		return c.part.every
	}
	claim := uuid.New()
	var cur store.AuditCopyCursor
	var ok bool
	if err := c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) (err error) {
		cur, ok, err = tx.ClaimAuditCopy(ctx, claim, c.part.claim)
		return err
	}); err != nil || !ok {
		if err != nil {
			c.failed(ctx, err)
		}
		return c.part.every
	}
	err = c.batch(ctx, claim, cur, st.Now.Sub(st.Oldest) > c.maxAge)
	if err == nil {
		return c.part.pace
	}
	if errors.Is(err, core.ErrFenced) { // another server goes on
		return c.part.every
	}
	if errors.Is(err, errCopyStops) { // the claim ends now
		_ = c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
			_, err := tx.RenewAuditCopy(ctx, claim, 0)
			return err
		})
		return c.part.every
	}
	c.failed(ctx, err)
	if err := c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		return tx.FailAuditCopy(ctx, claim, c.waitAfter(err, cur.Failures), err.Error())
	}); err != nil && !errors.Is(err, core.ErrFenced) && ctx.Err() == nil {
		c.log.WarnContext(ctx, "audit_copy_not_noted", "error", err.Error())
	}
	return c.part.every
}

// waitAfter is for how long no server tries again.
func (c *Copier) waitAfter(err error, failures int64) time.Duration {
	var away otlplogs.Unavailable
	var wrong otlplogs.Misconfigured
	switch {
	case errors.As(err, &wrong):
		return copyWait
	case errors.As(err, &away) && away.RetryAfter > 0:
		return min(max(away.RetryAfter, c.part.again), copyAsked)
	}
	return min(c.part.again<<min(failures, 16), copyWait)
}

// failed says that the copy waits, and counts what never became a request.
func (c *Copier) failed(ctx context.Context, err error) {
	if ctx.Err() != nil {
		return // the server stops
	}
	if outcome(err) == "failed" {
		c.requests.WithLabelValues("failed").Inc()
	}
	if !c.failing && (c.saidWait.IsZero() || time.Since(c.saidWait) >= copyQuiet) {
		c.failing, c.saidWait = true, time.Now()
		c.log.WarnContext(ctx, "audit_copy_waits", "error", err.Error(), "help", "the copy of the audit log isn't sent; it goes on trying and says no more of it until it is")
	}
}

// outcome is how a request counts.
func outcome(err error) string {
	var partly otlplogs.Partly
	var refused otlplogs.Refused
	var away otlplogs.Unavailable
	var wrong otlplogs.Misconfigured
	switch {
	case err == nil:
		return "taken"
	case errors.As(err, &partly):
		return "partly"
	case errors.As(err, &refused):
		return "refused"
	case errors.As(err, &away):
		return "unavailable"
	case errors.As(err, &wrong):
		return "misconfigured"
	}
	return "failed"
}

// entryLine is a line with the entry that it is of.
type entryLine struct {
	at   time.Time
	id   uuid.UUID
	body string
}

// batch sends the entries after the mark and moves it, or returns why it can't; old: the first of them are too old.
func (c *Copier) batch(ctx context.Context, claim uuid.UUID, cur store.AuditCopyCursor, old bool) (err error) {
	// A fault in an entry must never end the server.
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("auditlog: copy: %v", r)
		}
	}()
	if old {
		to, err := c.skipOld(ctx, claim)
		if err != nil {
			return err
		}
		if !to.IsZero() {
			cur.At = to
		}
	}
	lines, err := c.read(ctx, cur.At)
	if err != nil {
		return err
	}
	if len(lines) == 0 {
		return c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error { return tx.ReleaseAuditCopy(ctx, claim) })
	}
	if !c.doubt.at.Equal(lines[0].at) {
		c.doubt = doubt{at: lines[0].at}
	}
	if c.doubt.refusal != nil {
		return c.pass(ctx, claim, lines)
	}
	n := fitting(lines, cmp.Or(c.size, c.part.body))
	if c.doubt.n > 0 {
		n = min(n, c.doubt.n)
	}
	for {
		err = c.send(ctx, claim, lines[:n])
		var refused otlplogs.Refused
		if !errors.As(err, &refused) {
			break
		}
		if n == 1 {
			c.doubt.refusal, c.doubt.next = err, 1
			return c.pass(ctx, claim, lines)
		}
		if refused.Status == http.StatusRequestEntityTooLarge {
			c.size = bytesOf(lines[:n]) / 2 // also for the next ones
			n = min(n-1, fitting(lines, c.size))
		} else {
			n /= 2
		}
		c.doubt.n = n
		if err := c.pause(ctx); err != nil {
			return err
		}
	}
	var partly otlplogs.Partly
	if err != nil && !errors.As(err, &partly) {
		return err
	}
	if c.size *= 2; c.size >= c.part.body { // and more again from one to the next
		c.size = 0
	}
	first, last := lines[0], lines[n-1]
	c.entries.WithLabelValues("sent").Add(float64(n - partly.Rejected))
	if partly.Rejected > 0 {
		c.skipped(ctx, partly.Rejected, "refused", first.at, last.at, "first_id", entryID(first.at), "last_id", entryID(last.at))
	}
	// The claim runs on for the pace, which so holds for all servers.
	return c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		return tx.AdvanceAuditCopy(ctx, claim, last.at, last.id, partly.Rejected, c.part.pace)
	})
}

// pass gets past the first line, which is refused alone. Those after it are tried in order, one by one: once one is taken it was for the lines before that one, and those that are refused again are
// skipped. If none is, it may be the source, or what is in front of it, and nothing is skipped; nor is the newest line of the log before there is another.
func (c *Copier) pass(ctx context.Context, claim uuid.UUID, lines []entryLine) error {
	d := &c.doubt
	var refused otlplogs.Refused
	// there is whether the log has line i; large changes are read one at a time, so more may have to be read.
	there := func(i int) (bool, error) {
		for i >= len(lines) {
			more, err := c.read(ctx, lines[len(lines)-1].at)
			if err != nil || len(more) == 0 {
				return false, err
			}
			lines = append(lines, more...)
		}
		return true, nil
	}
	one := func(i int) error {
		if err := c.pause(ctx); err != nil {
			return err
		}
		return c.send(ctx, claim, lines[i:i+1])
	}
	if ok, err := there(d.next); err != nil {
		return err
	} else if !ok {
		return c.alone()
	}
	for !d.taken {
		err := one(d.next)
		if d.taken = err == nil; d.taken {
			break
		}
		if !errors.As(err, &refused) {
			return err
		}
		d.next++
		if ok, err := there(d.next); err != nil {
			return err
		} else if !ok || d.next > copyTried {
			return c.alone()
		}
	}
	c.size = 0 // a line that is too large by itself says nothing of the others
	// Once more, in case the source has only just come to its senses.
	for ; d.again < d.next; d.again++ {
		if err := one(d.again); errors.As(err, &refused) {
			d.ids = append(d.ids, entryID(lines[d.again].at))
		} else if err != nil {
			return err
		}
	}
	last := lines[d.next]
	if err := c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		return tx.AdvanceAuditCopy(ctx, claim, last.at, last.id, len(d.ids), c.part.pace)
	}); err != nil {
		return err
	}
	c.entries.WithLabelValues("sent").Add(float64(d.next + 1 - len(d.ids)))
	if len(d.ids) > 0 {
		c.skipped(ctx, len(d.ids), "refused", lines[0].at, lines[d.next-1].at, "ids", d.ids, "error", d.refusal.Error())
	}
	return nil
}

// alone: nothing tells the first line from the others, so the next round begins with that one by itself.
func (c *Copier) alone() error {
	err := c.doubt.refusal
	c.doubt = doubt{at: c.doubt.at, n: 1}
	return err
}

// pause keeps the pace between two requests of a round.
func (c *Copier) pause(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.ending:
		return errCopyStops
	case <-time.After(c.part.pace):
		return nil
	}
}

// fitting is how many of the lines have at most so many bytes, and at least 1.
func fitting(lines []entryLine, bytes int) int {
	n := 1
	for size := len(lines[0].body); n < len(lines) && size+len(lines[n].body) <= bytes; n++ {
		size += len(lines[n].body)
	}
	return n
}

func bytesOf(lines []entryLine) (n int) {
	for _, l := range lines {
		n += len(l.body)
	}
	return n
}

// skipped counts entries that are never sent, and says so.
func (c *Copier) skipped(ctx context.Context, n int, why string, from, to time.Time, more ...any) {
	c.entries.WithLabelValues("skipped").Add(float64(n))
	c.log.WarnContext(ctx, "audit_copy_skipped", append([]any{"count", n, "why", why, "from", from, "to", to}, more...)...)
}

// skipOld passes the entries that the source would drop without a word, and returns the time of the last one.
func (c *Copier) skipOld(ctx context.Context, claim uuid.UUID) (time.Time, error) {
	var old store.AuditSkipped
	if err := c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) (err error) {
		old, err = tx.SkipOldAudit(ctx, claim, c.maxAge, copyCounted, c.part.count)
		return err
	}); err != nil || old.Count == 0 {
		return time.Time{}, err
	}
	var more []any
	if old.OrMore {
		more = []any{"or_more", true}
	}
	c.skipped(ctx, old.Count, "max_age", old.From, old.To, more...)
	return old.To, nil
}

// read makes the lines of the next entries, with the names of this moment.
func (c *Copier) read(ctx context.Context, after time.Time) ([]entryLine, error) {
	ctx, cancel := context.WithTimeout(ctx, copyTx)
	defer cancel()
	var out []entryLine
	err := c.s.read(ctx, &core.RequestCtx{Org: c.org}, func(ctx context.Context, tx *store.OrgTx) error {
		var rows []store.AuditRow
		var hashes [][]byte
		// No two entries have one time.
		if _, err := tx.AuditLinks(ctx, after.Add(time.Microsecond), uuid.Nil, c.part.entries, c.part.diffs, func(l store.AuditLink) (bool, error) {
			rows, hashes = append(rows, store.AuditRow{AuditEvent: l.AuditEvent, HasDiff: l.Diff != nil}), append(hashes, l.Hash)
			return true, nil
		}); err != nil {
			return err
		}
		if pol, err := c.s.policy(ctx, tx, rows); err != nil {
			return err
		} else if i := slices.IndexFunc(rows, func(r store.AuditRow) bool { return masked(r.ResourceKind) }); pol == nil && i >= 0 {
			return errCopyMask(rows[i].At)
		}
		vs, err := c.s.views(ctx, tx, rows)
		if err != nil {
			return err
		}
		for i, v := range vs {
			if v.Withheld {
				return errCopyMask(v.At)
			}
			body, err := copyLine(v, c.org, hashes[i])
			if err != nil {
				return err
			}
			out = append(out, entryLine{v.At, v.ID, body})
		}
		return nil
	})
	return out, err
}

// send is one request, with the claim renewed for it.
func (c *Copier) send(ctx context.Context, claim uuid.UUID, lines []entryLine) error {
	var now time.Time
	if err := c.tx(ctx, func(ctx context.Context, tx *store.OrgTx) (err error) {
		now, err = tx.RenewAuditCopy(ctx, claim, c.part.claim)
		return err
	}); err != nil {
		return err
	}
	rs := make([]otlplogs.Record, len(lines))
	var ahead time.Duration
	for i, l := range lines {
		rs[i] = otlplogs.Record{At: l.at, Body: l.body}
		if d := l.at.Sub(now); d > copyAhead { // no rule would see it, and the source may drop it
			rs[i].At, ahead = now.Add(time.Duration(i)*time.Microsecond), max(ahead, d)
		}
	}
	if ahead > 0 && (c.saidTime.IsZero() || time.Since(c.saidTime) >= copyQuiet) {
		c.saidTime = time.Now()
		c.log.WarnContext(ctx, "audit_copy_clock", "ahead", ahead.Round(time.Second).String(), "help", "entries are of a time to come, by the clock of a server; their lines have the time of sending, and their own in \"at\"")
	}
	ctx, cancel := context.WithTimeout(ctx, c.part.send)
	defer cancel()
	err := c.to.Send(ctx, rs)
	c.requests.WithLabelValues(outcome(err)).Inc()
	return err
}
