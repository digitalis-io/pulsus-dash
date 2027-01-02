package auditlog

import (
	"bytes"
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// checkLimits bounds one part of a check: its entries, its time, and how many it reads at once.
type checkLimits struct {
	entries, chunk int
	time           time.Duration
}

var checkPart = checkLimits{entries: 20_000, chunk: 500, time: 2 * time.Second}

// lateAfter is for how long after the first entry of the new form one of the old form needs no explaining: servers are updated one after the other, and one may step back to the release before.
const lateAfter = 7 * 24 * time.Hour

// AuditCheck implements core.AuditLog. The entries and the head are of one snapshot, and every writer changes both together, so what is written meanwhile is no fault.
func (s *Service) AuditCheck(ctx context.Context, rc *core.RequestCtx, q core.AuditCheckQuery) (core.AuditCheck, error) {
	c, err := s.follow(ctx, rc, q, time.Time{})
	return c.out, err
}

// follow is AuditCheck; since is when the entries of the new form began, as far as the parts before know.
func (s *Service) follow(ctx context.Context, rc *core.RequestCtx, q core.AuditCheckQuery, since time.Time) (chain, error) {
	for try := 1; ; try++ {
		c, err := s.links(ctx, rc, q, since)
		if err != nil || c.start == nil && (c.last != nil || c.out.Broken != nil) {
			return c, err // it went on, or the oldest entry itself was changed
		}
		if s.between != nil {
			s.between()
		}
		// What was the oldest entry may be dropped by now, or the first one written. Then it begins anew; a cut that is too late for any other reason is a fault.
		again, err := s.begins(ctx, rc, &c)
		if err != nil {
			return chain{}, err
		}
		if !again || try == 3 {
			return c, nil
		}
	}
}

// links follows the entries of one part.
func (s *Service) links(ctx context.Context, rc *core.RequestCtx, q core.AuditCheckQuery, since time.Time) (chain, error) {
	var c chain
	err := s.read(ctx, rc, func(ctx context.Context, tx *store.OrgTx) error {
		floor, err := tx.AuditFloor(ctx)
		if err != nil {
			return err
		}
		head, err := tx.AuditHead(ctx)
		if err != nil {
			return err
		}
		c = chain{org: rc.Org, limits: s.part, until: time.Now().Add(s.part.time), expect: q.Expect, head: head.Hash, since: since}
		c.began(head.NewSince)
		// What was checked may be too old by now. Then the oldest that is left begins anew.
		from, id := floor, uuid.Nil
		if !q.After.IsZero() && !q.After.Before(floor) {
			c.anchor, from = q.After, q.After
		}
		for !c.full && c.out.Broken == nil {
			n, err := tx.AuditLinks(ctx, from, id, c.limits.chunk, exportBytes, c.add)
			if err != nil {
				return err
			}
			if n == 0 {
				return c.end()
			}
			if c.last != nil {
				from, id = c.last.At, c.last.ID
			}
		}
		return nil
	})
	if err != nil {
		return chain{}, err
	}
	return c, nil
}

// begins looks at what the oldest entry follows on from, or, if none is left, at whether all that was written is only too old. It says true if something has come or gone since the entries were read,
// so that only another look can tell; c has the fault that it would be otherwise.
func (s *Service) begins(ctx context.Context, rc *core.RequestCtx, c *chain) (again bool, err error) {
	var at time.Time
	if c.start != nil {
		at = c.start.At
	}
	b, err := s.db.AuditBefore(ctx, rc.Org, at)
	if err != nil {
		if store.IsTimeout(err) {
			err = fmt.Errorf("auditlog: %w: %w", core.ErrAuditSlow, err)
		}
		return false, err
	}
	// Nothing goes before it is too old to be seen, whatever the cut or the head say.
	seen := func(t time.Time) bool { return !t.Before(b.Floor) }
	if c.start == nil {
		switch {
		case !bytes.Equal(b.Hash, b.Head.Hash) || b.Head.Hash != nil && seen(b.Head.At) || b.Cut && seen(b.At):
			c.out = core.AuditCheck{Broken: &core.AuditBreak{Why: core.AuditEnd}}
			return b.Hash != nil && !b.Cut && seen(b.At), nil
		default:
			c.out = core.AuditCheck{Hash: b.Head.Hash}
			if c.expect != nil && bytes.Equal(c.expect, b.Head.Hash) {
				c.out.Expected = b.Head.At
			}
			return false, nil
		}
	}
	if !bytes.Equal(b.Hash, c.start.Prev) || b.Cut && seen(b.At) {
		c.out = core.AuditCheck{Broken: &core.AuditBreak{Why: core.AuditGap, At: at}}
		return b.Cut && !b.At.Before(at), nil
	}
	c.out.Start = core.AuditContinues
	if b.Hash == nil {
		c.out.Start = core.AuditFirst
	}
	return false, nil
}

// chain follows the entries of one part.
type chain struct {
	org    core.OrgID
	limits checkLimits
	until  time.Time
	anchor time.Time // of the entry after which to go on: it was checked with the part before, and is read again for its hash
	start  *store.AuditLink
	last   *store.AuditLink // without its diff
	full   bool
	expect []byte    // a hash that somebody kept
	head   []byte    // the hash of the last entry that was written
	since  time.Time // of the first entry of the new form, zero if there is none
	out    core.AuditCheck
}

// began takes a time at which there was an entry of the new form. What the log itself has for the first one can be wrong; an entry can't.
func (c *chain) began(at time.Time) {
	if !at.IsZero() && (c.since.IsZero() || at.Before(c.since)) {
		c.since = at
	}
}

// add looks at the next entry. It says false when this part is over.
func (c *chain) add(l store.AuditLink) (bool, error) {
	if c.last == nil && !c.anchor.IsZero() && !l.At.Equal(c.anchor) {
		return false, core.ErrAuditAfter
	}
	match, err := store.AuditMatchOf(l.Hash, l.Prev, c.org, l.AuditEvent)
	if err != nil {
		return false, err
	}
	l.Diff = nil // it may be large
	if l.Odd || match == store.AuditDiffers {
		return false, c.broken(core.AuditChanged, l.At)
	}
	if store.AuditNewForm(l.Hash) {
		c.began(l.At)
	}
	switch {
	case c.last != nil:
		if !bytes.Equal(l.Prev, c.last.Hash) {
			return false, c.broken(core.AuditGap, l.At)
		}
	case c.anchor.IsZero():
		c.start = &l
	default: // it counted in the part before
		c.last, c.out.Hash = &l, l.Hash
		return true, nil
	}
	if !store.AuditNewForm(l.Hash) && !c.since.IsZero() && l.At.Sub(c.since) > lateAfter {
		c.out.Late.Add(l.At)
	}
	if match == store.AuditUnclear {
		c.out.Unclear.Add(l.At)
	}
	if c.expect != nil && bytes.Equal(c.expect, l.Hash) {
		c.out.Expected = l.At
	}
	if c.out.Checked == 0 {
		c.out.From = l.At
	}
	c.last, c.out.To, c.out.Hash = &l, l.At, l.Hash
	c.out.Checked++
	if c.full = c.out.Checked >= c.limits.entries || time.Now().After(c.until); c.full {
		c.out.Next = l.At
	}
	return !c.full, nil
}

func (c *chain) broken(why core.AuditFault, at time.Time) error {
	c.out.Broken = &core.AuditBreak{Why: why, At: at}
	if c.last != nil {
		c.out.Broken.After = c.last.At
	}
	return nil
}

// end is after the last entry: it must be the last that was written.
func (c *chain) end() error {
	if c.last == nil {
		if !c.anchor.IsZero() {
			return core.ErrAuditAfter
		}
		return nil // begins tells
	}
	if !bytes.Equal(c.head, c.last.Hash) {
		c.out.Broken = &core.AuditBreak{Why: core.AuditEnd, At: c.last.At}
	}
	return nil
}

// AuditCheckAll checks the whole log, part after part, and puts them together; expect is as in core.AuditCheckQuery.
func (s *Service) AuditCheckAll(ctx context.Context, rc *core.RequestCtx, expect []byte) (core.AuditCheck, error) {
	c, err := s.follow(ctx, rc, core.AuditCheckQuery{Expect: expect}, time.Time{})
	all := c.out
	for err == nil && !all.Next.IsZero() {
		if c, err = s.follow(ctx, rc, core.AuditCheckQuery{After: all.Next, Expect: expect}, c.since); err != nil {
			break
		}
		part := c.out
		if part.Start != "" { // what was checked is too old by now: it began anew
			all = part
			continue
		}
		if part.Checked > 0 {
			all.To, all.Hash = part.To, part.Hash
		}
		all.Checked += part.Checked
		all.Next, all.Broken = part.Next, part.Broken
		for _, x := range []struct{ all, part *core.AuditSome }{{&all.Unclear, &part.Unclear}, {&all.Late, &part.Late}} {
			for _, at := range x.part.At {
				x.all.Add(at)
			}
			x.all.Count += x.part.Count - len(x.part.At)
		}
		if !part.Expected.IsZero() {
			all.Expected = part.Expected
		}
	}
	return all, err
}
