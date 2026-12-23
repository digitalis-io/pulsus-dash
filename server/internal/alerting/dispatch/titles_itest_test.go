//go:build itest

package dispatch

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestTitlesOfOneGroup (#776): three rules in one group that is not by alert name. Every message's
// default title names the rules that fire, and the resolved one names what the last firing one did,
// though one rule had resolved in between.
func TestTitlesOfOneGroup(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b, z := e.ruleT(t, e.org, "a", "Disk full"), e.ruleT(t, e.org, "b", "Pod restarts"), e.ruleT(t, e.org, "z", "API errors")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"groupWait":"5s","groupInterval":"1m","repeatInterval":"1h","routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.emitL(t, e.org, b, 1, "firing", t0.Add(time.Second), x)
			e.emitL(t, e.org, z, 1, "firing", t0.Add(2*time.Second), x)
			e.passTimes(t, d, w, t0, 2*time.Second, 5*time.Second)
			e.emitL(t, e.org, a, 1, "resolved", t0.Add(20*time.Second), x)
			e.passAt(t, d, w, t0.Add(66*time.Second))
			e.emitL(t, e.org, b, 1, "resolved", t0.Add(80*time.Second), x)
			e.emitL(t, e.org, z, 1, "resolved", t0.Add(90*time.Second), x)
			e.passAt(t, d, w, t0.Add(127*time.Second))

			var got []string
			for _, j := range e.jobs(t, e.org) {
				out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "webhook", N: &j.Payload, Receiver: "cp-a"}, redact.Default())
				if err != nil {
					t.Fatal(err)
				}
				got = append(got, j.Payload.Reason+" "+out.Title)
			}
			want := []string{"first ● Firing (3): Disk full + 2 more", "some_resolved ● Firing (2): Pod restarts + 1 more",
				"all_resolved ✓ Resolved: Pod restarts + 1 more"}
			if !slices.Equal(got, want) {
				t.Errorf("titles\n got %q\nwant %q", got, want)
			}
		})
	}
}

// TestTitleOfRenamedRule (#776): a rule renamed while it fires, in a group by alertname: the resolved
// title keeps the firing one's name, the group's.
func TestTitleOfRenamedRule(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a := e.ruleT(t, e.org, "a", "Disk full")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["alertname"],"groupWait":"5s","groupInterval":"1m","repeatInterval":"1h","routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 5*time.Second)
			release := make(chan struct{})
			close(release)
			if err := e.renameRule(t, a, 2, "Volume full", make(chan struct{}), release); err != nil {
				t.Fatal(err)
			}
			e.emitL(t, e.org, a, 1, "resolved", t0.Add(20*time.Second), x)
			e.passAt(t, d, w, t0.Add(66*time.Second))
			var got []string
			for _, j := range e.jobs(t, e.org) {
				out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "webhook", N: &j.Payload, Receiver: "cp-a"}, redact.Default())
				if err != nil {
					t.Fatal(err)
				}
				got = append(got, out.Title)
			}
			if want := []string{"● Firing (1): Disk full", "✓ Resolved: Disk full"}; !slices.Equal(got, want) {
				t.Errorf("titles %q, want %q", got, want)
			}
		})
	}
}

// TestTitleWithPausedRule (#776): A fires, has its message and is paused; then B fires in the same group.
// The second message, which B caused, is named after B and its push opens B, though A started first and is
// still listed as firing. Once A is resumed and both resolve, A leads again (documented).
//
// It reads the messages as the dispatcher queues them, so no worker runs: one would mark B as new in the
// stored payload (#783), at a moment of its own, and a new alert leads whether or not A is held.
// TestNewPausedAndInhibited has the message as it is delivered.
func TestTitleWithPausedRule(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "Disk full"), e.ruleT(t, e.org, "b", "API errors")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.pauseAt(t, a, f.Add(time.Minute))
			e.emitL(t, e.org, a, 1, "paused", f.Add(time.Minute), x)
			e.emitL(t, e.org, b, 1, "firing", f.Add(2*time.Minute), x)
			e.passAt(t, d, w, f.Add(5*time.Minute))
			e.resumeAt(t, a, f.Add(6*time.Minute))
			e.emitL(t, e.org, a, 1, "firing", f.Add(6*time.Minute), x)
			e.settleAt(t, a, f.Add(6*time.Minute))
			e.emitL(t, e.org, a, 1, "resolved", f.Add(7*time.Minute), x)
			e.emitL(t, e.org, b, 1, "resolved", f.Add(7*time.Minute), x)
			e.passAt(t, d, w, f.Add(10*time.Minute))

			const base = "https://dash.example.test"
			var titles, links []string
			held := 0
			for _, j := range e.jobs(t, e.org) {
				for _, al := range j.Payload.Alerts {
					if al.HeldRuleID != nil {
						held++
					}
				}
				out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "push", N: &j.Payload, Receiver: "cp-a", PushBase: base,
					At: e.clock.Now()}, redact.Default())
				if err != nil {
					t.Fatal(err)
				}
				titles = append(titles, j.Payload.Reason+" "+out.Title)
				link := out.Push[strings.LastIndex(out.Push, " "+base)+1+len(base):]
				links = append(links, link[:len("/a/x/")])
			}
			if held != 1 {
				t.Fatalf("%d held alerts in the payloads, want 1 (%q)", held, titles)
			}
			if want := []string{"first ● Firing (1): Disk full", "new_alerts ● Firing (2): API errors + 1 more",
				"all_resolved ✓ Resolved: Disk full + 1 more"}; !slices.Equal(titles, want) {
				t.Errorf("titles\n got %q\nwant %q", titles, want)
			}
			if want := []string{"/a/a/", "/a/b/", "/a/a/"}; !slices.Equal(links, want) {
				t.Errorf("push links %q, want %q", links, want)
			}
		})
	}
}
