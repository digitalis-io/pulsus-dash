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

// AuditCheck implements core.AuditLog. The entries and the head are of one snapshot, and every writer changes both together, so what is written meanwhile is no fault.
func (s *Service) AuditCheck(ctx context.Context, rc *core.RequestCtx, after time.Time) (core.AuditCheck, error) {
	var c chain
	err := s.read(ctx, rc, func(ctx context.Context, tx *store.OrgTx) error {
		floor, err := tx.AuditFloor(ctx)
		if err != nil {
			return err
		}
		// What was checked may be too old by now. Then the oldest that is left begins anew.
		c = chain{org: rc.Org, limits: s.part, until: time.Now().Add(s.part.time)}
		from, id := floor, uuid.Nil
		if !after.IsZero() && !after.Before(floor) {
			c.anchor, from = after, after
		}
		for !c.full && c.out.Broken == nil {
			n, err := tx.AuditLinks(ctx, from, id, c.limits.chunk, exportBytes, c.add)
			if err != nil {
				return err
			}
			if n == 0 {
				return c.end(ctx, tx)
			}
			if c.last != nil {
				from, id = c.last.At, c.last.ID
			}
		}
		return nil
	})
	if err != nil {
		return core.AuditCheck{}, err
	}
	if c.start == nil && (c.last != nil || c.out.Broken != nil) {
		return c.out, nil // it went on, or the oldest entry itself was changed
	}
	return s.start(ctx, rc, c)
}

// start looks at what the oldest entry follows on from, or, if none is left, at whether all that was written is only too old.
func (s *Service) start(ctx context.Context, rc *core.RequestCtx, c chain) (core.AuditCheck, error) {
	var at time.Time
	if c.start != nil {
		at = c.start.At
	}
	before, head, err := s.db.AuditBefore(ctx, rc.Org, at)
	if err != nil {
		if store.IsTimeout(err) {
			err = fmt.Errorf("auditlog: %w: %w", core.ErrAuditSlow, err)
		}
		return core.AuditCheck{}, err
	}
	switch {
	case c.start == nil && bytes.Equal(before, head):
		return core.AuditCheck{Hash: head}, nil
	case c.start == nil:
		return core.AuditCheck{Broken: &core.AuditBreak{Why: core.AuditEnd}}, nil
	case !bytes.Equal(before, c.start.Prev):
		return core.AuditCheck{Broken: &core.AuditBreak{Why: core.AuditGap, At: at}}, nil
	}
	c.out.Start = core.AuditContinues
	if before == nil {
		c.out.Start = core.AuditFirst
	}
	return c.out, nil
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
	out    core.AuditCheck
}

// add looks at the next entry. It says false when this part is over.
func (c *chain) add(l store.AuditLink) (bool, error) {
	if c.last == nil && !c.anchor.IsZero() && !l.At.Equal(c.anchor) {
		return false, core.ErrAuditAfter
	}
	hash, err := store.AuditHash(l.Prev, c.org, l.AuditEvent)
	if err != nil {
		return false, err
	}
	l.Diff = nil // it may be large
	if l.Odd || !bytes.Equal(hash[:], l.Hash) {
		return false, c.broken(core.AuditChanged, l.At)
	}
	switch {
	case c.last != nil:
		if !bytes.Equal(l.Prev, c.last.Hash) {
			return false, c.broken(core.AuditGap, l.At)
		}
	case c.anchor.IsZero():
		c.start = &l
	default:
		c.last, c.out.Hash = &l, l.Hash
		return true, nil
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
func (c *chain) end(ctx context.Context, tx *store.OrgTx) error {
	if c.last == nil {
		if !c.anchor.IsZero() {
			return core.ErrAuditAfter
		}
		return nil // start tells
	}
	head, err := tx.AuditHead(ctx)
	if err == nil && !bytes.Equal(head, c.last.Hash) {
		c.out.Broken = &core.AuditBreak{Why: core.AuditEnd, At: c.last.At}
	}
	return err
}

// AuditCheckAll checks the whole log, part after part, and puts them together.
func (s *Service) AuditCheckAll(ctx context.Context, rc *core.RequestCtx) (core.AuditCheck, error) {
	all, err := s.AuditCheck(ctx, rc, time.Time{})
	for err == nil && !all.Next.IsZero() {
		var part core.AuditCheck
		part, err = s.AuditCheck(ctx, rc, all.Next)
		if part.Checked > 0 {
			all.To, all.Hash = part.To, part.Hash
		}
		all.Checked += part.Checked
		all.Next, all.Broken = part.Next, part.Broken
	}
	return all, err
}
