//go:build itest

package history_test

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/overlays"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestEventsForSpan (#793): what a chart's press asks the history for is what the chart shows. In random
// histories, the events of a rule in a span of its overlay, by the span's state, are exactly the runs of
// that state that the span lies over, and there is one; at an onset mark one begins, at a resolved mark one ends.
func TestEventsForSpan(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			seed := uint64(time.Now().UnixNano()) //nolint:gosec // any seed
			t.Logf("seed %d", seed)
			rnd := rand.New(rand.NewPCG(seed, 793)) //nolint:gosec // a test's histories
			now := base
			e.clock.Set(now)
			begin := now.Add(-6 * 24 * time.Hour)
			if m := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(0, -1, 0); begin.Before(m) {
				begin = m
			}
			const nRules = 60
			used := map[int64]bool{}
			var hists []*histBuilder
			runs := map[string][]refEvent{} // by rule
			for k := range nRules {
				id, uid := e.createRule(t, spec(fmt.Sprintf("span-%02d", k)))
				for i := range 1 + rnd.IntN(4) {
					b := newHist(id, lh(uint64(k*100+i)), map[string]string{"n": fmt.Sprintf("%d-%d", k, i)}, begin) //nolint:gosec // small
					randomHist(rnd, b, begin, now, used)
					hists = append(hists, b)
					runs[uid] = append(runs[uid], replay(b, refRule{uid: uid}, begin.Add(-24*time.Hour))...)
				}
			}
			e.write(t, hists...)
			e.evalHours(t, begin)
			for _, table := range []string{"alert_transitions", "alert_instances", "alert_replay_hours"} {
				if _, err := e.super.Rows("ANALYZE " + table); err != nil { // as autovacuum would have
					t.Fatal(err)
				}
			}

			svc := overlays.New(e.db, e.pol, nil)
			var hashes []string
			for _, h := range alertlinks.RefHashes([]alertlinks.Query{{Ref: "A", Lang: "promql", Text: "up"}}) {
				hashes = append(hashes, h)
			}
			from := begin.Add(time.Hour)
			body, err := svc.ExploreOverlays(itestCtx(t), e.rc(), "default", hashes, from, now)
			if err != nil {
				t.Fatal(err)
			}
			var got struct {
				Rules []struct {
					UID   string `json:"uid"`
					Spans []struct {
						From, To *int64
						State    string
					}
					Marks []struct {
						At   int64
						Kind string
					}
				}
			}
			if err := json.Unmarshal(body, &got); err != nil {
				t.Fatal(err)
			}
			if len(got.Rules) != nRules {
				t.Fatalf("%d rules, want %d: %s", len(got.Rules), nRules, body)
			}
			// The events that the history lists, as rule, state and start.
			ask := func(uid, states string, from int64, to *int64) []string {
				path := eventsQ(time.UnixMilli(from), time.Time{}, "rule", uid, "state", states, "limit", "200")
				if to != nil {
					path = eventsQ(time.UnixMilli(from), time.UnixMilli(*to), "rule", uid, "state", states, "limit", "200")
				}
				items, _, _ := eventPages(t, e.h, path)
				out := make([]string, 0, len(items))
				for _, it := range items {
					out = append(out, fmt.Sprintf("%v %v %d %d", it["labels"], it["state"], eventMs(it, "start"), eventMs(it, "end")))
				}
				slices.Sort(out)
				return out
			}
			labels := map[string]string{}
			for _, h := range hists {
				labels[hexOf(h.hash)] = fmt.Sprint(map[string]any{"n": h.labels["n"]})
			}
			text := func(ev refEvent) string {
				end := int64(-1)
				if ev.end != nil {
					end = ev.end.UnixMilli()
				}
				return fmt.Sprintf("%s %s %d %d", labels[ev.hash], ev.state, ev.start.UnixMilli(), end)
			}
			checked, marked := 0, 0
			for _, r := range got.Rules {
				for _, s := range r.Spans {
					state, states := s.State, s.State
					switch s.State {
					case overlays.LaneFiring, overlays.LaneSilenced, overlays.LaneMaintenance:
						state, states = core.StateFiring, "firing,resolved,interrupted"
					case overlays.LaneNoData, overlays.LaneError:
					default:
						continue
					}
					var want []string
					for _, ev := range runs[r.UID] {
						if ev.state == state && (s.To == nil || ev.start.UnixMilli() < *s.To) && (ev.end == nil || ev.end.UnixMilli() > *s.From) {
							want = append(want, text(ev))
						}
					}
					slices.Sort(want)
					if g := ask(r.UID, states, *s.From, s.To); len(want) == 0 || !slices.Equal(g, want) {
						t.Fatalf("%s span %+v:\n got %v\nwant %v", r.UID, s, g, want)
					}
					checked++
				}
				for _, m := range r.Marks {
					to := m.At + 1
					n := 0
					for _, it := range func() []map[string]any {
						items, _, _ := eventPages(t, e.h, eventsQ(time.UnixMilli(m.At-1), time.UnixMilli(to), "rule", r.UID, "state", "firing,resolved,interrupted"))
						return items
					}() {
						if m.Kind == overlays.MarkOnset && eventMs(it, "start") == m.At || m.Kind == overlays.MarkResolved && eventMs(it, "end") == m.At {
							n++
						}
					}
					if n == 0 {
						t.Fatalf("%s: no alert begins or ends at the mark %+v", r.UID, m)
					}
					marked++
				}
			}
			t.Logf("%d spans and %d marks of %d histories", checked, marked, len(hists))
			if checked < 50 || marked < 20 {
				t.Errorf("only %d spans and %d marks: the histories show too little", checked, marked)
			}
		})
	}
}
