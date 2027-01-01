//go:build itest

package dispatch

import (
	"errors"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:resume-told-at-once: a tick that was due just before its rule was resumed, and reads the rule after that, is the first one after
// the resume. What it finds is told then, not a whole interval later; an alert whose condition must hold for some time is told when it has
// held for that long since the tick; one that was told before the pause isn't told again.
func TestResumeToldAtOnce(t *testing.T) {
	const ok, firing, noData, fails = "ok", "firing", "noData", "error"
	for name, tc := range map[string]struct {
		forDur        string
		before, after string // what the queries find before the pause and from the resume on
		pausedTick    bool   // a tick ran while the rule was paused
		told          int    // the tick that tells it: 0 is the one that was due just before the resume; -1 is none
		history       string
	}{
		"no tick while paused":      {forDur: "0", before: ok, after: firing, history: "normal>firing"},
		"paused, then firing":       {forDur: "0", before: ok, after: firing, pausedTick: true, history: "normal>paused paused>firing"},
		"firing, no paused tick":    {forDur: "0", before: firing, after: firing, told: -1, history: "normal>firing"},
		"firing, paused, the same":  {forDur: "0", before: firing, after: firing, pausedTick: true, told: -1, history: "normal>firing firing>paused paused>firing"},
		"for the interval":          {forDur: "30s", before: ok, after: firing, told: 1, history: "normal>pending pending>firing"},
		"for the interval, paused":  {forDur: "30s", before: ok, after: firing, pausedTick: true, told: 1, history: "normal>paused paused>pending pending>firing"},
		"for two intervals":         {forDur: "1m", before: ok, after: firing, told: 2, history: "normal>pending pending>firing"},
		"for two intervals, paused": {forDur: "1m", before: ok, after: firing, pausedTick: true, told: 2, history: "normal>paused paused>pending pending>firing"},
		"no data":                   {forDur: "1m", before: ok, after: noData, told: 2, history: "normal>nodata"},
		"the second error":          {forDur: "1m", before: fails, after: fails, history: "normal>normal normal>error"},
		"resolved":                  {forDur: "30s", before: firing, after: ok, history: "normal>pending pending>firing firing>resolved"},
		"resolved, paused":          {forDur: "30s", before: firing, after: ok, pausedTick: true, history: "normal>pending pending>firing firing>paused paused>normal"},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				b := newBack(t, c, time.Second)
				waitFor(t, 20*time.Second, "the first tick", func() bool { return b.lastEval() != 0 })
				if tc.forDur != "0" {
					if _, err := b.svc.SaveRule(itestCtx(t), b.who, b.uid, 1, b.spec(tc.forDur)); err != nil {
						t.Fatal(err)
					}
					time.Sleep(time.Second) // the evaluator reads the rule again
				}
				find := func(what string) {
					b.src.set(b.rule, what == firing)
					b.src.setNone(map[string]error{noData: errNoSeries, fails: errors.New("the query failed")}[what])
				}
				find(tc.before)
				b.tick()
				n := 0
				if tc.before == firing {
					if tc.forDur != "0" {
						b.tick()
					}
					b.rc.Wait(t, 1, 20*time.Second)
					n = 1
				}
				if _, err := b.svc.SetPaused(itestCtx(t), b.who, b.uid, b.etag(), core.PauseOn); err != nil {
					t.Fatal(err)
				}
				if tc.pausedTick {
					b.tick()
				}
				b.resume()
				find(tc.after)
				// The next tick is due, the rule is resumed 50 ms later, and the tick reads it 50 ms after that. The clock then stands
				// still: there is no second tick until it is moved.
				due := time.UnixMilli(b.lastEval() + 30_000)
				storetest.Exec(t, b.tdb.SuperURL, "UPDATE rule_pause_spans SET paused_at = least(paused_at, $2::timestamptz), resumed_at = $2 WHERE rule_id = $1", b.rule,
					due.Add(50*time.Millisecond+300*time.Microsecond))
				for i := range max(tc.told, 0) + 2 {
					at := due.Add(time.Duration(i) * 30 * time.Second)
					b.ev.Set(at.Add(100 * time.Millisecond))
					waitFor(t, 20*time.Second, "a tick after the resume", func() bool { return b.lastEval() >= at.UnixMilli() })
					if got := b.lastEval() - at.UnixMilli(); got != 0 {
						t.Errorf("tick %d is %d ms off the rule's grid", i, got)
					}
					if i == tc.told {
						n++
						b.rc.Wait(t, n, 10*time.Second)
					}
					b.settle()
					if got := b.rc.Count(); got != n {
						t.Fatalf("%d messages after tick %d, want %d (%s)", got, i, n, b.events())
					}
					if got := b.q(`SELECT coalesce(string_agg((settled_at > resumed_at AND settled_at < $2)::text, ' '), '') FROM rule_pause_spans WHERE rule_id = $1`,
						b.rule, due.Add(100*time.Millisecond)); got != "true" {
						t.Errorf("after tick %d: the first one settled the pause: %q", i, got)
					}
				}
				if got := b.q("SELECT string_agg(from_state || '>' || to_state, ' ' ORDER BY at, id) FROM alert_transitions WHERE rule_id = $1", b.rule); got != tc.history {
					t.Errorf("history %s, want %s", got, tc.history)
				}
				if n := b.n64("SELECT coalesce(sum(missed), 0) FROM rule_eval_stats WHERE rule_id = $1", b.rule); n != 0 {
					t.Errorf("%d missed ticks", n)
				}
				if tc.after != ok { // the resolution is told once
					find(ok)
					b.tick()
					b.rc.Wait(t, n+1, 20*time.Second)
					b.settle()
					n++
				}
				if got, open := b.rc.Count(), b.n64("SELECT count(*) FROM notify_alerts WHERE ends_at IS NULL"); got != n || open != 0 {
					t.Errorf("after it cleared: %d messages, %d open alerts; want %d, 0", got, open, n)
				}
			})
		}
	}
}

// lastEval is the rule's last tick in ms, 0 before the first.
func (b *back) lastEval() int64 {
	return b.n64("SELECT coalesce((extract(epoch FROM last_eval_at) * 1000)::bigint, 0) FROM alert_rules WHERE id = $1", b.rule)
}
