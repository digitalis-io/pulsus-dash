//go:build itest

package dispatch

import (
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:resume-told-at-once: a tick that was due just before its rule was resumed, and reads the rule after that, is the first one after
// the resume. An alert that it finds firing is told then, not a whole interval later; one that was told before the pause isn't told again.
func TestResumeToldAtOnce(t *testing.T) {
	for name, tc := range map[string]struct {
		before, pausedTick bool // it was firing before the pause; a tick ran while the rule was paused
		history            string
	}{
		"no tick while paused":     {history: "normal>firing"},
		"paused, then firing":      {pausedTick: true, history: "normal>paused paused>firing"},
		"firing, no paused tick":   {before: true, history: "normal>firing"},
		"firing, paused, the same": {before: true, pausedTick: true, history: "normal>firing firing>paused paused>firing"},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				b := newBack(t, c, time.Second)
				waitFor(t, 20*time.Second, "the first tick", func() bool { return b.lastEval() != 0 })
				if tc.before {
					b.src.set(b.rule, true)
					b.tick()
					b.rc.Wait(t, 1, 20*time.Second)
				}
				if _, err := b.svc.SetPaused(itestCtx(t), b.who, b.uid, b.etag(), core.PauseOn); err != nil {
					t.Fatal(err)
				}
				if tc.pausedTick {
					b.tick()
				}
				b.resume()
				b.src.set(b.rule, true)
				// The next tick is due, the rule is resumed 50 ms later, and the tick reads it 50 ms after that. The clock then stands
				// still: there is no second tick.
				due := time.UnixMilli(b.lastEval() + 30_000)
				storetest.Exec(t, b.tdb.SuperURL, "UPDATE rule_pause_spans SET paused_at = least(paused_at, $2::timestamptz), resumed_at = $2 WHERE rule_id = $1", b.rule,
					due.Add(50*time.Millisecond+300*time.Microsecond))
				b.ev.Set(due.Add(100 * time.Millisecond))
				waitFor(t, 20*time.Second, "the tick after the resume", func() bool { return b.lastEval() >= due.UnixMilli() })
				b.rc.Wait(t, 1, 10*time.Second)
				b.settle()
				if n := b.rc.Count(); n != 1 {
					t.Errorf("%d messages, want 1", n)
				}
				if got := b.q("SELECT string_agg(from_state || '>' || to_state, ' ' ORDER BY at, id) FROM alert_transitions WHERE rule_id = $1", b.rule); got != tc.history {
					t.Errorf("history %s, want %s", got, tc.history)
				}
				if got := b.q(`SELECT coalesce(string_agg((s.settled_at = r.last_eval_at AND s.settled_at > s.resumed_at)::text, ' '), '') FROM rule_pause_spans s
					JOIN alert_rules r ON r.id = s.rule_id WHERE r.id = $1`, b.rule); got != "true" {
					t.Errorf("the pause is settled by the tick: %q", got)
				}
				if n := b.n64("SELECT coalesce(sum(missed), 0) FROM rule_eval_stats WHERE rule_id = $1", b.rule); n != 0 {
					t.Errorf("%d missed ticks", n)
				}
				// The next tick is on the rule's grid again, and tells nothing new; the resolution is told once.
				b.ev.Set(due.Add(30 * time.Second))
				waitFor(t, 20*time.Second, "the next tick", func() bool { return b.lastEval() == due.UnixMilli()+30_000 })
				b.settle()
				if n := b.rc.Count(); n != 1 {
					t.Errorf("%d messages after the next tick, want 1", n)
				}
				b.src.set(b.rule, false)
				b.ev.Set(due.Add(60 * time.Second))
				b.rc.Wait(t, 2, 20*time.Second)
				b.settle()
				if n, open := b.rc.Count(), b.n64("SELECT count(*) FROM notify_alerts WHERE ends_at IS NULL"); n != 2 || open != 0 {
					t.Errorf("after it cleared: %d messages, %d open alerts; want 2, 0", n, open)
				}
			})
		}
	}
}

// lastEval is the rule's last tick in ms, 0 before the first.
func (b *back) lastEval() int64 {
	return b.n64("SELECT coalesce((extract(epoch FROM last_eval_at) * 1000)::bigint, 0) FROM alert_rules WHERE id = $1", b.rule)
}
