//go:build itest

package history_test

import (
	"fmt"
	"math/rand/v2"
	"net/http"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// refEvent is an event of the naive replay.
type refEvent struct {
	rule, hash string
	state      string
	start      time.Time
	end        *time.Time
	endedBy    string
	acked      *time.Time
	silenced   bool
	pruned     bool // ended, its start below the floor
}

type refRule struct {
	uid       string
	deletions []([2]time.Time) // deleted, restored (zero: still deleted)
}

// replay lists an instance's events from all of its rows, and what the floor leaves of them.
func replay(h *histBuilder, rule refRule, floor time.Time) []refEvent {
	var out []refEvent
	for i, r := range h.rows {
		if r.Kind != "state" || !active(r.To) {
			continue
		}
		ev := refEvent{rule: rule.uid, hash: hexOf(h.hash), state: r.To, start: r.At}
		flags := r.After
		for _, n := range h.rows[i+1:] {
			if n.Kind == "state" {
				at := n.At
				ev.end, ev.endedBy, flags = &at, n.To, n.Before
				break
			}
			flags = n.After
		}
		ev.silenced = flags&2 != 0
		for _, d := range rule.deletions {
			if !d[1].IsZero() && !d[1].After(r.At) {
				continue
			}
			at := d[0]
			if at.Before(r.At) {
				at = r.At
			}
			if ev.end == nil || at.Before(*ev.end) {
				ev.end, ev.endedBy = &at, core.EndRuleDeleted
			}
		}
		for _, n := range h.rows {
			// The instance's own row still knows the ack of the run that it is in.
			if n.Human && n.FromSince.Equal(r.At) && (!n.At.Before(floor) || i == lastState(h)) {
				ev.acked = nil
				if n.After&1 != 0 {
					at := n.At
					ev.acked = &at
				}
			}
		}
		if r.At.Before(floor) {
			if ev.end != nil && !ev.end.After(floor) {
				continue
			}
			// The instance's own row still knows the start of the run that it is in.
			ev.pruned = i != lastState(h)
		}
		out = append(out, ev)
	}
	return out
}

func lastState(h *histBuilder) int {
	for i := len(h.rows) - 1; i >= 0; i-- {
		if h.rows[i].Kind == "state" {
			return i
		}
	}
	return -1
}

func (ev refEvent) in(state string) bool {
	switch state {
	case core.EventFiring:
		return ev.state == core.StateFiring && ev.end == nil
	case core.EventResolved:
		return ev.state == core.StateFiring && ev.end != nil && (ev.endedBy == core.StateResolved || ev.endedBy == core.StateNormal)
	case core.EventInterrupted:
		return ev.state == core.StateFiring && ev.end != nil && ev.endedBy != core.StateResolved && ev.endedBy != core.StateNormal
	}
	return ev.state == state
}

func (ev refEvent) String() string {
	start := fmt.Sprint(ev.start.UnixMilli())
	if ev.pruned {
		start = "before"
	}
	end, acked := "-", "-"
	if ev.end != nil {
		end = fmt.Sprint(ev.end.UnixMilli())
	}
	if ev.acked != nil {
		acked = fmt.Sprint(ev.acked.UnixMilli())
	}
	return fmt.Sprintf("%s/%s %s %s %s %s acked %s silenced %v", ev.rule, ev.hash, ev.state, start, end, ev.endedBy, acked, ev.silenced)
}

// TestEventsMatchReference (#792 §5, review 1 finding 5): 500 random histories, with flag rows,
// acks, pauses, deletions, restores and starts past retention. Any window and state gives exactly
// the naive replay's events, once each and newest start first. Named: a rule deleted while an alert
// fires, begun before the range; and the same restored, with the range after the deletion.
func TestEventsMatchReference(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			seed := uint64(time.Now().UnixNano()) //nolint:gosec // any seed
			t.Logf("seed %d", seed)
			rnd := rand.New(rand.NewPCG(seed, 792)) //nolint:gosec // a test's histories
			now := base
			e.clock.Set(now)
			// The floor moves with the database's clock: no row lies near it.
			floor, err := time.Parse(time.RFC3339Nano, storetest.BoundQueryString(t, e.tdb.AppURL, e.org,
				`SELECT to_char(pulsus_floor('alert_history') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`))
			if err != nil {
				t.Fatal(err)
			}
			begin := floor.Add(-5 * 24 * time.Hour)
			if m := time.Date(floor.Year(), floor.Month(), 1, 0, 0, 0, 0, time.UTC); begin.Before(m) {
				begin = m // the oldest leaf
			}
			used := map[int64]bool{}
			rules := map[uuid.UUID]refRule{}
			var hists []*histBuilder
			inst := map[string]string{} // instance id → hash, learnt from the answers' labels
			for k := range 20 {
				id, uid := e.createRule(t, spec(fmt.Sprintf("ref-%02d", k)))
				rr := refRule{uid: uid}
				end := now
				var restored *time.Time
				if k%4 == 0 {
					// Deleted at a random time; every other one is restored.
					d := begin.Add(time.Duration(rnd.Int64N(int64(now.Sub(begin))))).Truncate(time.Millisecond)
					end = d
					span := [2]time.Time{d, {}}
					if k%8 == 0 {
						back := d.Add(time.Duration(1+rnd.IntN(200)) * time.Hour)
						if back.After(now.Add(-time.Hour)) {
							back = now.Add(-time.Hour)
						}
						if back.After(d) {
							span[1], restored = back, &back
						}
					}
					rr.deletions = append(rr.deletions, span)
					e.setDeleted(t, id, d, restored)
				}
				rules[id] = rr
				for i := range 25 {
					b := newHist(id, lh(uint64(k*1000+i)), map[string]string{"n": fmt.Sprintf("%d-%d", k, i)}, begin) //nolint:gosec // small
					randomHist(rnd, b, begin.Add(time.Duration(rnd.Int64N(int64(now.Sub(begin))))).Truncate(time.Millisecond), end, used)
					if restored != nil && b.state != core.StatePaused {
						at := restored.Add(time.Duration(1+rnd.IntN(3_000_000)) * time.Millisecond)
						for used[at.UnixMilli()] {
							at = at.Add(time.Millisecond)
						}
						used[at.UnixMilli()] = true
						b.to(at, core.StatePaused)
					}
					hists = append(hists, b)
				}
			}
			near := func(h *histBuilder) bool {
				return slices.ContainsFunc(h.rows, func(r histRow) bool { return r.At.Sub(floor).Abs() < 2*time.Hour })
			}
			hists = slices.DeleteFunc(hists, near)
			e.write(t, hists...)
			e.evalHours(t, begin)
			var all []refEvent
			for _, h := range hists {
				all = append(all, replay(h, rules[h.rule], floor)...)
				inst[h.labels["n"]] = hexOf(h.hash)
			}
			t.Logf("%d histories, %d events", len(hists), len(all))

			check := func(name string, from, to time.Time, states []string, limit int) {
				t.Helper()
				lo := from
				if floor.After(lo) {
					lo = floor
				}
				hi := now
				if !to.IsZero() {
					hi = to
				}
				var inRange, before, unknown []refEvent
				for _, ev := range all {
					if states != nil && !slices.ContainsFunc(states, ev.in) {
						continue
					}
					switch {
					case ev.pruned:
						if hi.After(lo) && ev.end.After(lo) {
							unknown = append(unknown, ev)
						}
					case !ev.start.Before(hi):
					case !ev.start.Before(lo):
						inRange = append(inRange, ev)
					case ev.end == nil || ev.end.After(lo):
						before = append(before, ev)
					}
				}
				byStart := func(xs []refEvent) { sort.Slice(xs, func(i, j int) bool { return xs[i].start.After(xs[j].start) }) }
				byStart(inRange)
				byStart(before)
				var want []string
				for _, ev := range append(append(inRange, before...), unknown...) {
					want = append(want, ev.String())
				}
				path := eventsQ(from, to, "limit", fmt.Sprint(limit))
				if states != nil {
					path += "&state=" + strings.Join(states, ",")
				}
				items, first, _ := eventPages(t, e.h, path)
				var got []string
				for _, it := range items {
					rule, _ := it["rule"].(map[string]any)
					labels, _ := it["labels"].(map[string]any)
					ev := refEvent{rule: fmt.Sprint(rule["uid"]), hash: inst[fmt.Sprint(labels["n"])], state: fmt.Sprint(it["state"]),
						start: time.UnixMilli(eventMs(it, "start")), pruned: it["startsBefore"] == true, silenced: it["silenced"] == true}
					if v := eventMs(it, "end"); v >= 0 {
						at := time.UnixMilli(v)
						ev.end, ev.endedBy = &at, fmt.Sprint(it["endedBy"])
					}
					if v := eventMs(it, "ackedAt"); v >= 0 {
						at := time.UnixMilli(v)
						ev.acked = &at
					}
					// Its address lies inside it.
					at := eventMs(it, "at")
					switch {
					case ev.pruned && (at != ev.end.UnixMilli()-1 || at < floor.UnixMilli() || eventMs(it, "start") > at):
						t.Errorf("%s: %s: at %d, start %d", name, ev, at, eventMs(it, "start"))
					case !ev.pruned && at != eventMs(it, "start"):
						t.Errorf("%s: %s: at %d, want its start", name, ev, at)
					}
					got = append(got, ev.String())
				}
				n := len(inRange) + len(before)
				if len(got) >= n && len(want) >= n {
					sort.Strings(got[n:])
					sort.Strings(want[n:])
				}
				if !slices.Equal(got, want) {
					t.Errorf("%s: %s: %d events, want %d", name, path, len(got), len(want))
					for i := range max(len(got), len(want)) {
						g, w := "", ""
						if i < len(got) {
							g = got[i]
						}
						if i < len(want) {
							w = want[i]
						}
						if g != w {
							t.Fatalf("first difference at %d:\n got %s\nwant %s", i, g, w)
						}
					}
				}
				firing := 0
				for _, ev := range all {
					if ev.in(core.EventFiring) {
						firing++
					}
				}
				if n := eventMs(first.body, "firingNow"); n != int64(firing) {
					t.Errorf("%s: firingNow %d, want %d", name, n, firing)
				}
			}

			oldest := now.Add(-399 * 24 * time.Hour)
			check("everything", oldest, time.Time{}, nil, 200)
			// Every listed event opens by its own address, and says the same (review 1 finding 5).
			listed, _, _ := eventPages(t, e.h, eventsQ(oldest, time.Time{}, "limit", "200"))
			rnd.Shuffle(len(listed), func(i, j int) { listed[i], listed[j] = listed[j], listed[i] })
			slices.SortStableFunc(listed, func(a, b map[string]any) int { // those with a pruned start first
				return strings.Compare(fmt.Sprint(b["startsBefore"]), fmt.Sprint(a["startsBefore"]))
			})
			for _, it := range listed[:min(len(listed), 600)] {
				rule, _ := it["rule"].(map[string]any)
				path := fmt.Sprintf("%s/%v/%v/%d", eventsRoute, rule["uid"], it["instance"], eventMs(it, "at"))
				r := get(t, e.h, path)
				for k, v := range it {
					if fmt.Sprint(r.body[k]) != fmt.Sprint(v) {
						t.Fatalf("%s: %d: %s %v, listed as %v", path, r.status, k, r.body[k], v)
					}
				}
			}
			check("firing", oldest, time.Time{}, []string{core.EventFiring}, 7)
			for i := range 60 {
				from := oldest.Add(time.Duration(rnd.Int64N(int64(now.Sub(oldest) - time.Hour)))).Truncate(time.Millisecond)
				to := time.Time{}
				if rnd.IntN(3) > 0 {
					to = from.Add(time.Minute + time.Duration(rnd.Int64N(int64(now.Sub(from))))).Truncate(time.Millisecond)
					if to.After(now) {
						to = now
					}
				}
				var states []string
				for _, s := range core.EventStates {
					if rnd.IntN(3) == 0 {
						states = append(states, s)
					}
				}
				check(fmt.Sprintf("window %d", i), from, to, states, 1+rnd.IntN(60))
			}

			// The named cases, on rules of their own.
			for _, back := range []bool{false, true} {
				id, uid := e.createRule(t, spec(fmt.Sprintf("deleted while firing, restored %v", back)))
				b := newHist(id, lh(90_001), map[string]string{"n": "named"}, now.Add(-30*time.Hour)).to(now.Add(-24*time.Hour), core.StateFiring)
				del, res := now.Add(-10*time.Hour), now.Add(-5*time.Hour)
				if back {
					e.setDeleted(t, id, del, &res)
					b.to(res.Add(time.Minute), core.StatePaused)
				} else {
					e.setDeleted(t, id, del, nil)
				}
				e.write(t, b)
				for _, w := range []struct {
					from time.Duration
					n    int
				}{{-12 * time.Hour, 1}, {-9 * time.Hour, 0}, {-48 * time.Hour, 1}} {
					r := get(t, e.h, eventsQ(now.Add(w.from), time.Time{}, "rule", uid))
					if r.status != http.StatusOK || len(r.items()) != w.n {
						t.Errorf("restored %v, from %v: %d %s, want %d events", back, w.from, r.status, r.raw, w.n)
						continue
					}
					if w.n == 1 && (r.items()[0]["endedBy"] != core.EndRuleDeleted || eventMs(r.items()[0], "end") != del.UnixMilli()) {
						t.Errorf("restored %v: %s, want it ended by the deletion", back, r.raw)
					}
				}
			}
		})
	}
}
