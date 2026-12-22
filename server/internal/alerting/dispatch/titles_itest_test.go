//go:build itest

package dispatch

import (
	"context"
	"slices"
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
