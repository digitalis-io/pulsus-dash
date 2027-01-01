//go:build itest

package dispatch

import (
	"errors"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:data-gone-page: an alert fires, its data stops, and after an hour it ends here. Nobody saw it fine, so its incident at PagerDuty stays
// open until the data is back and fine, or a person closes it; whatever is done meanwhile. What fires again does so in the same incident.
func TestDataGoneKeepsPage(t *testing.T) {
	type env struct {
		*back
		pd *notifytest.EventsRoute
	}
	fine := func(b *env) { b.src.setNone(nil); b.src.set(b.rule, false); b.tick() }
	bad := func(b *env) { b.src.setNone(nil); b.tick() }
	pause := func(b *env, p core.Pause) {
		b.t.Helper()
		if _, err := b.svc.SetPaused(itestCtx(b.t), b.who, b.uid, b.etag(), p); err != nil {
			b.t.Fatal(err)
		}
	}
	for name, tc := range map[string]struct {
		then func(b *env)
		want string // what PagerDuty got in all
	}{
		"back and fine":        {fine, "trigger,resolve"},
		"back, bad, then fine": {func(b *env) { bad(b); waitEvents(b.t, b.pd, 2, "firing again"); fine(b) }, "trigger,trigger,resolve"},
		"gone again at once": {func(b *env) {
			bad(b)
			waitEvents(b.t, b.pd, 2, "firing again")
			b.src.setNone(errNoSeries)
			b.tick()
			b.ev.Add(time.Hour)
			b.tick()
			b.tick()
			b.settle()
			if got := actions(b.pd.Events()); got != "trigger,trigger" {
				b.t.Errorf("gone for a second hour: PagerDuty got %s, want no more", got)
			}
			fine(b)
		}, "trigger,trigger,resolve"},
		"failed queries, then fine": {func(b *env) {
			b.src.setNone(errors.New("the store is away"))
			b.tick()
			b.tick()
			waitEvents(b.t, b.pd, 2, "the error")
			b.src.setNone(errNoSeries)
			b.tick()
			b.settle()
			if got := actions(b.pd.Events()); got != "trigger,trigger" {
				b.t.Errorf("the query works and finds nothing: PagerDuty got %s, want no more", got)
			}
			fine(b)
		}, "trigger,trigger,resolve"},
		"paused and resumed meanwhile": {func(b *env) {
			pause(b, core.PauseOn)
			b.tick()
			b.resume()
			b.tick()
			b.settle()
			if got := actions(b.pd.Events()); got != "trigger" {
				b.t.Errorf("resumed without data: PagerDuty got %s, want no more", got)
			}
			fine(b)
		}, "trigger,resolve"},
		"edited meanwhile": {func(b *env) { b.saveNoData("alert"); b.saveNoData(""); b.tick(); fine(b) }, "trigger,resolve"},
		"another leader, back and fine": {func(b *env) {
			b.node.crash()
			b.node = b.startNode(b.t, pnodeOpts{name: "b", src: &evaltest.FakeSource{Fn: b.src.fn}, evalClock: b.ev.Now,
				timing: Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Hour}})
			waitFor(b.t, 40*time.Second, "another leader", b.node.leading)
			b.tick()
			b.settle()
			fine(b)
		}, "trigger,resolve"},
		"deleted":                        {func(b *env) { b.remove() }, "trigger,resolve"},
		"deleted and back at once, fine": {func(b *env) { b.remove(); b.create("0", false); fine(b) }, "trigger,resolve"},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				b := &env{back: newBack(t, c, time.Second)}
				b.saveNoData("")
				b.pd = b.pagerDuty()
				b.src.set(b.rule, true)
				waitEvents(t, b.pd, 1, "the trigger")
				b.src.setNone(errNoSeries)
				b.tick()
				b.ev.Add(time.Hour)
				b.tick()
				b.tick()
				b.settle()
				if got := actions(b.pd.Events()); got != "trigger" || b.state() != "normal" || b.history() != "normal>firing firing>normal" {
					t.Errorf("after the hour: PagerDuty got %s, %s, %s; want the trigger alone, normal, and its end in the history", got, b.state(), b.history())
				}
				tc.then(b)
				waitCond(t, "the end", func() bool { return b.n64("SELECT count(*) FROM notify_groups") == 0 })
				b.settle()
				if got := actions(b.pd.Events()); got != tc.want || len(b.pd.Incidents()) != 1 {
					t.Errorf("PagerDuty got %s in %d incidents, want %s in one (%s)", got, len(b.pd.Incidents()), tc.want, b.events())
				}
				if n := b.n64("SELECT count(*) FROM notify_alerts"); n != 0 {
					t.Errorf("%d alerts are left", n)
				}
			})
		}
	}
}
