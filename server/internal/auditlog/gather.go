package auditlog

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

const (
	// gatherEvery is how often refusals are written, writeWithin how long that may take: less, so that one write has ended before the next is due.
	gatherEvery, writeWithin = time.Minute, 30 * time.Second
	// named is how many people or tokens get an entry of their own, for each action and write.
	named = 10
	// keptAddresses is how many are counted of each person or token, shownAddresses how many an entry has.
	keptAddresses, shownAddresses = 32, 10
)

// Gatherer counts refused attempts and now and then writes a few entries that sum them up. Anybody can be refused as often as they like, so a request only counts: the log has
// one lock for the organisation.
//
// Its memory is bounded: by the people and tokens that there are, all others being one, and for each by keptAddresses.
type Gatherer struct {
	org   core.OrgID
	log   *slog.Logger
	every time.Duration
	tx    func(ctx context.Context, fn func(context.Context, *store.OrgTx) error) error

	mu   sync.Mutex // held for a moment only, never while anything is written
	live map[target]*tally

	writing chan struct{} // one Write at a time; it has the two below
	left    map[target]*tally
	open    *batch
}

// target is what refusals are counted by: the user or token that was tried, or of access.refused who was refused.
type target struct {
	action    string
	kind      core.ActorKind
	id, token uuid.UUID
}

// tally is the refusals of one target.
type tally struct {
	count     int64
	from, to  time.Time
	reasons   map[string]int64
	addresses heaviest
}

// batch is a write of which it isn't known whether it was committed; id and at are its first entry's, zero if there was none.
type batch struct {
	tallies map[target]*tally
	id      uuid.UUID
	at      time.Time
}

// NewGatherer gathers for an organisation. Run writes.
func NewGatherer(db *store.Db, org core.OrgID, log *slog.Logger) *Gatherer {
	return &Gatherer{org: org, log: log, every: gatherEvery, live: map[target]*tally{}, writing: make(chan struct{}, 1),
		tx: func(ctx context.Context, fn func(context.Context, *store.OrgTx) error) error {
			return db.Tx(ctx, org, fn)
		}}
}

// Note counts a refusal. It waits for nothing.
func (g *Gatherer) Note(r core.Refusal) {
	k := target{action: r.Action, kind: core.ActorNobody, id: r.Subject}
	if r.Action == "access.refused" {
		k.kind, k.id, k.token = r.Actor.Kind, r.Actor.ID, r.Actor.Token
	}
	now := time.Now().UTC()
	g.mu.Lock()
	defer g.mu.Unlock()
	t := g.live[k]
	if t == nil {
		t = &tally{from: now, reasons: map[string]int64{}}
		g.live[k] = t
	}
	t.count++
	t.to = now
	t.reasons[r.Reason]++
	t.addresses.add(r.Address)
}

// Run writes every minute until ctx ends. What was counted since then is for a last Write.
func (g *Gatherer) Run(ctx context.Context) {
	t := time.NewTicker(g.every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		wctx, cancel := context.WithTimeout(ctx, writeWithin)
		err := g.Write(wctx)
		cancel()
		if err != nil && ctx.Err() == nil {
			g.log.WarnContext(ctx, "audit_refusals_not_written", "error", err.Error(), "help", "they are kept for the next time")
		}
	}
}

// Write writes what was counted, if anything was. After an error nothing is lost: it is in the next one's entries, unless it turns out to be there already, since an error can also
// mean that the answer to the commit got lost.
func (g *Gatherer) Write(ctx context.Context) error {
	select {
	case g.writing <- struct{}{}:
	default:
		select {
		case g.writing <- struct{}{}:
		case <-ctx.Done():
			return fmt.Errorf("auditlog: refusals: %w", ctx.Err())
		}
	}
	defer func() { <-g.writing }()
	if g.open != nil {
		there, err := g.written(ctx, g.open)
		if err != nil {
			return err
		}
		if !there {
			g.left = g.open.tallies
		}
		g.open = nil
	}
	g.mu.Lock()
	now := g.live
	g.live = map[target]*tally{}
	g.mu.Unlock()
	for k, t := range g.left {
		if n := now[k]; n != nil {
			t.merge(n)
		}
		now[k] = t
	}
	g.left = nil
	if len(now) == 0 {
		return nil
	}
	b := &batch{tallies: now}
	if err := g.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error { return g.append(ctx, tx, b) }); err != nil {
		g.open = b
		return fmt.Errorf("auditlog: refusals: %w", err)
	}
	return nil
}

// written looks for the batch. Under the lock, which its transaction held until it ended, the answer is final.
func (g *Gatherer) written(ctx context.Context, b *batch) (bool, error) {
	if b.at.IsZero() {
		return false, nil
	}
	there := false
	err := g.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.LockAudit(ctx); err != nil {
			return err
		}
		row, err := tx.AuditEntry(ctx, b.at)
		if errors.Is(err, core.ErrNotFound) {
			return nil
		}
		there = err == nil && row.ID == b.id
		return err
	})
	if err != nil {
		return false, fmt.Errorf("auditlog: refusals written before: %w", err)
	}
	return there, nil
}

// append writes the entries: of each action those with the most refusals, the most first, and one for all others. What was refused because it
// came too soon counts after all else: it is answered from memory, so anybody can send enough of it to hide somebody behind it.
func (g *Gatherer) append(ctx context.Context, tx *store.OrgTx, b *batch) error {
	for _, a := range core.AuditActions {
		var ks []target
		for k := range b.tallies {
			if k.action == a.Name {
				ks = append(ks, k)
			}
		}
		slices.SortFunc(ks, func(x, y target) int {
			return cmp.Or(cmp.Compare(b.tallies[y].tried(), b.tallies[x].tried()), cmp.Compare(b.tallies[y].count, b.tallies[x].count), cmp.Compare(x.kind, y.kind), slices.Compare(x.id[:], y.id[:]), slices.Compare(x.token[:], y.token[:]))
		})
		for _, k := range ks[:min(len(ks), named)] {
			if err := g.entry(ctx, tx, b, a, k, b.tallies[k], 0); err != nil {
				return err
			}
		}
		if len(ks) <= named {
			continue
		}
		rest := &tally{from: b.tallies[ks[named]].from, reasons: map[string]int64{}}
		for _, k := range ks[named:] {
			rest.merge(b.tallies[k])
		}
		if err := g.entry(ctx, tx, b, a, target{kind: core.ActorNobody}, rest, len(ks)-named); err != nil {
			return err
		}
	}
	return nil
}

func (g *Gatherer) entry(ctx context.Context, tx *store.OrgTx, b *batch, a core.AuditAction, k target, t *tally, others int) error {
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("auditlog: entry id: %w", err)
	}
	says := map[string]any{"count": t.count, "from": t.from.UnixMilli(), "to": t.to.UnixMilli(), "reasons": t.reasons}
	if top := t.addresses.top(); len(top) > 0 {
		says["addresses"], says["moreAddresses"] = top, t.addresses.more || len(t.addresses.cells) > len(top)
	}
	if others > 0 {
		says["others"] = others
	}
	diff, err := json.Marshal(says)
	if err != nil {
		return fmt.Errorf("auditlog: refusals: %w", err)
	}
	ev := core.AuditEvent{ID: id, At: time.Now(), Action: a.Name, ResourceKind: a.Resource, Diff: diff, Actor: core.Actor{Kind: k.kind, Address: t.addresses.only(t.count)}}
	switch {
	case a.Resource == "organisation":
		ev.Actor.ID, ev.Actor.Token, ev.ResourceID = k.id, k.token, g.org.String()
	case k.id != uuid.Nil:
		ev.ResourceID = k.id.String()
	}
	if ev, err = tx.AppendAudit(ctx, ev); err == nil && b.at.IsZero() {
		b.id, b.at = ev.ID, ev.At
	}
	return err
}

// tried is how many of them were an attempt: a password or a token that was looked at, or a role.
func (t *tally) tried() int64 { return t.count - t.reasons["throttled"] - t.reasons["token.throttled"] }

// merge adds what o counted.
func (t *tally) merge(o *tally) {
	t.count += o.count
	if o.from.Before(t.from) {
		t.from = o.from
	}
	if o.to.After(t.to) {
		t.to = o.to
	}
	for _, r := range slices.Sorted(maps.Keys(o.reasons)) {
		t.reasons[r] += o.reasons[r]
	}
	t.addresses.merge(o.addresses)
}

// heaviest counts addresses in a bounded place ("space saving"): a new one takes the place of the lightest, and its count, of which it may have had none (over). So every address
// with more than 1/keptAddresses of all is there, and has had at least count less over. Of two put together it is every one with twice that share.
type heaviest struct {
	cells []cell
	more  bool // than there are cells
}

// cell is an IPv4 address, or the /64 of an IPv6 one, which is one client's, as the limits of the sign-in have it.
type cell struct {
	net         netip.Prefix
	one         netip.Addr // the address, if it was one only
	count, over int64
}

func (h *heaviest) at(net netip.Prefix) int {
	return slices.IndexFunc(h.cells, func(c cell) bool { return c.net == net })
}

// lightest is the place of the least count, if none is free.
func (h *heaviest) lightest() (int, int64) {
	if len(h.cells) < keptAddresses {
		return -1, 0
	}
	i := 0
	for j, c := range h.cells {
		if c.count < h.cells[i].count {
			i = j
		}
	}
	return i, h.cells[i].count
}

func (h *heaviest) add(a netip.Addr) {
	if !a.IsValid() {
		return
	}
	bits := 32
	if a = a.Unmap().WithZone(""); a.Is6() {
		bits = 64
	}
	net := netip.PrefixFrom(a, bits).Masked()
	if i := h.at(net); i >= 0 {
		c := &h.cells[i]
		if c.count++; c.one != a {
			c.one = netip.Addr{}
		}
		return
	}
	i, least := h.lightest()
	c := cell{net: net, one: a, count: least + 1, over: least}
	if i < 0 {
		h.cells = append(h.cells, c)
		return
	}
	h.cells[i], h.more = c, true
}

func (h *heaviest) merge(o heaviest) {
	_, mine := h.lightest()
	_, its := o.lightest()
	// One that the other doesn't have any more may have had as many there as its lightest.
	cells := make([]cell, 0, len(h.cells)+len(o.cells))
	for _, c := range h.cells {
		if i := o.at(c.net); i < 0 {
			c.count, c.over = c.count+its, c.over+its
		} else {
			d := o.cells[i]
			if c.count, c.over = c.count+d.count, c.over+d.over; c.one != d.one {
				c.one = netip.Addr{}
			}
		}
		cells = append(cells, c)
	}
	for _, c := range o.cells {
		if h.at(c.net) < 0 {
			c.count, c.over = c.count+mine, c.over+mine
			cells = append(cells, c)
		}
	}
	slices.SortFunc(cells, byCount)
	h.more = h.more || o.more || len(cells) > keptAddresses
	h.cells = cells[:min(len(cells), keptAddresses)]
}

// byCertain puts those first that the most came from for certain: a late one has the count of the one before it, but hardly any of its own.
func byCertain(x, y cell) int {
	return cmp.Or(cmp.Compare(y.count-y.over, x.count-x.over), byCount(x, y))
}

func byCount(x, y cell) int {
	return cmp.Or(cmp.Compare(y.count, x.count), cmp.Compare(x.over, y.over), x.net.Addr().Compare(y.net.Addr()))
}

// only is the one address that all count refusals came from, else the zero Addr.
func (h *heaviest) only(count int64) netip.Addr {
	if len(h.cells) != 1 || h.more || h.cells[0].count != count {
		return netip.Addr{}
	}
	return h.cells[0].one
}

// topAddress is an address of an entry and how many of the refusals came from it for certain.
type topAddress struct {
	Address string `json:"address"`
	AtLeast int64  `json:"atLeast"`
}

// top is the shownAddresses that the most came from for certain.
func (h *heaviest) top() []topAddress {
	cells := slices.SortedFunc(slices.Values(h.cells), byCertain)
	out := make([]topAddress, 0, shownAddresses)
	for _, c := range cells[:min(len(cells), shownAddresses)] {
		out = append(out, topAddress{Address: strings.TrimSuffix(c.net.String(), "/32"), AtLeast: c.count - c.over})
	}
	return out
}
