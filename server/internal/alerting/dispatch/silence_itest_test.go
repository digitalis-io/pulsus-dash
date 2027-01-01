//go:build itest

package dispatch

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:silence-decisions (ADR-0098): what a webhook and an on-call tool hear of an alert while a silence covers it, and when it
// is over.

const (
	first1  = "first[shop-1:firing|]"
	first12 = "first[shop-1:firing shop-2:firing|]"
	again1  = "unmuted[shop-1:firing|]"
	over1   = "all_resolved[|shop-1:firing]"
)

// TestSilenceDecisions are the cases of a group of one rule, on both paths. The deadlines are at 1, 61, 121 and so on.
func TestSilenceDecisions(t *testing.T) {
	for _, k := range []struct {
		name string
		o    silOptions
		run  func(t *testing.T, x *silEnv)
	}{
		{"fires and ends in the silence", silOptions{}, func(t *testing.T, x *silEnv) {
			x.silence(t, "s", podsScope, 0, 300)
			x.podIs(t, 1, "n1", "firing", 5)
			x.pass(t, 5, 6, 66)
			x.podIs(t, 1, "n1", "resolved", 70)
			x.pass(t, 126, 186, 302, 306)
			x.heard(t, "over", "")
			if n := x.silenced(t); n != 1 {
				t.Errorf("%d decision rows say silenced, want 1", n)
			}
			x.idle(t)
		}},
		{"fires in the silence, still fires at its end", silOptions{}, func(t *testing.T, x *silEnv) {
			x.silence(t, "s", podsScope, 0, 90)
			x.podIs(t, 1, "n1", "firing", 5)
			x.pass(t, 5, 6, 66)
			x.heard(t, "in the silence", "")
			x.pass(t, 92)
			x.heard(t, "after it", "trigger", first1)
			if got := x.startsOf(t, 1); len(got) != 1 || got[0] != 5 {
				t.Errorf("it started at %v, want 5", got)
			}
		}},
		{"told, then no repeats; told again once; then repeats count from it",
			silOptions{timing: Timing{GroupWait: time.Second, GroupInterval: 4 * time.Hour, RepeatInterval: 12 * time.Hour}}, func(t *testing.T, x *silEnv) {
				h := 3600
				x.told(t)
				x.silence(t, "s", podsScope, 10, 14*h)
				x.pass(t, 4*h+1, 8*h+1, 12*h+1, 13*h)
				x.heard(t, "in the silence", "trigger", first1)
				x.pass(t, 14*h+2, 14*h+3, 16*h+1, 20*h+1, 24*h+1)
				x.heard(t, "after it", "trigger,trigger", first1, again1)
				x.pass(t, 28*h+1)
				x.heard(t, "12 h after it", "trigger,trigger,trigger", first1, again1, "repeat[shop-1:firing|]")
				if got := x.incidents(); got != "open" {
					t.Errorf("incidents %s, want the one", got)
				}
				if n := x.silenced(t); n != 1 {
					t.Errorf("%d decision rows say silenced, want 1", n)
				}
			}},
		{"told, ends in the silence", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.pass(t, 61)
			x.podIs(t, 1, "n1", "resolved", 70)
			x.pass(t, 100)
			x.heard(t, "before the regular deadline", "trigger", first1)
			x.pass(t, 121, 181, 1002)
			x.heard(t, "at it", "trigger,resolve", first1, over1)
			x.idle(t)
		}},
		{"ended by hand", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.pass(t, 61)
			x.clock.Set(x.at(70))
			x.end(t, "s")
			x.pass(t, 72, 73)
			x.heard(t, "after the end", "trigger,trigger", first1, again1)
			x.pass(t, 121)
			x.heard(t, "at the regular deadline", "trigger,trigger", first1, again1)
		}},
		{"narrowed", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.pass(t, 61)
			x.clock.Set(x.at(70))
			x.rescope(t, "s", podScope(2))
			x.pass(t, 72, 73)
			x.heard(t, "after the change", "trigger,trigger", first1, again1)
		}},
		{"extended", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 100)
			x.pass(t, 61)
			x.clock.Set(x.at(70))
			x.extend(t, "s", 10)
			x.pass(t, 72, 102, 121, 699)
			x.heard(t, "until the new end", "trigger", first1)
			x.pass(t, 702, 703)
			x.heard(t, "after it", "trigger,trigger", first1, again1)
		}},
		{"ended by hand while another silence goes on", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s1", podsScope, 10, 1000)
			x.silence(t, "s2", podScope(1), 10, 400)
			x.pass(t, 61)
			x.clock.Set(x.at(70))
			x.end(t, "s1")
			x.pass(t, 72, 121, 399)
			x.heard(t, "s2 goes on", "trigger", first1)
			x.pass(t, 402, 403)
			x.heard(t, "after both", "trigger,trigger", first1, again1)
		}},
		{"one of two", silOptions{}, func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.podIs(t, 2, "n2", "firing", 0)
			x.pass(t, 0, 1)
			x.silence(t, "s", podScope(1), 10, 1000)
			x.pass(t, 61)
			x.podIs(t, 3, "n3", "firing", 70)
			x.pass(t, 121)
			more := "new_alerts[shop-2:firing shop-3:firing|]"
			x.heard(t, "another joins", "trigger,trigger", first12, more)
			x.podIs(t, 2, "n2", "resolved", 130)
			x.podIs(t, 3, "n3", "resolved", 130)
			x.pass(t, 181, 241)
			rest := "some_resolved[|shop-2:firing shop-3:firing]"
			x.heard(t, "the others are over", "trigger,trigger", first12, more, rest)
			if got := x.incidents(); got != "open" {
				t.Fatalf("incidents %s, want it open: shop-1 still fires", got)
			}
			x.podIs(t, 1, "n1", "resolved", 250)
			x.pass(t, 301, 361)
			x.heard(t, "all are over", "trigger,trigger,resolve", first12, more, rest, over1)
		}},
		{"turns NoData in the silence, recovers in it", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61, 121)
			x.heard(t, "NoData", "trigger", first1)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.pass(t, 181, 241)
			x.heard(t, "over", "trigger,resolve", first1, over1)
			x.idle(t)
		}},
		{"turns NoData in the silence, which ends", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 130)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61, 121)
			x.heard(t, "NoData", "trigger", first1)
			x.pass(t, 132, 133)
			x.heard(t, "after it", "trigger,trigger", first1, "new_alerts[shop-1:nodata|shop-1:firing]")
			if got := x.incidents(); got != "open" {
				t.Errorf("incidents %s, want the one", got)
			}
		}},
		{"turns NoData, Error and Firing again in the silence", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 250)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61)
			x.podIs(t, 1, "n1", "error", 70)
			x.pass(t, 121)
			x.podIs(t, 1, "n1", "firing", 130)
			x.pass(t, 181, 241)
			x.heard(t, "in the silence", "trigger", first1)
			x.pass(t, 252)
			x.heard(t, "after it", "trigger,trigger", first1, "new_alerts[shop-1:firing|shop-1:firing]")
			if got := x.incidents(); got != "open" {
				t.Errorf("incidents %s, want the one", got)
			}
		}},
		{"turns NoData and Firing again in the silence", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 250)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61)
			x.podIs(t, 1, "n1", "firing", 70)
			x.pass(t, 121, 181, 241)
			x.heard(t, "in the silence", "trigger", first1)
			x.pass(t, 252)
			x.heard(t, "after it", "trigger,trigger", first1, "new_alerts[shop-1:firing|shop-1:firing]")
			if got := x.incidents(); got != "open" {
				t.Errorf("incidents %s, want the one", got)
			}
		}},
		{"turns NoData in the silence and ends without a message", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 250)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61)
			x.podEndsUnseen(t, 1, "n1", "nodata", "normal", 70)
			x.pass(t, 121, 181, 252)
			x.heard(t, "after it", "trigger,resolve", first1)
			x.idle(t)
		}},
		{"is Firing without data in the silence and ends without a message", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 250)
			x.pass(t, 61)
			x.podEndsUnseen(t, 1, "n1", "firing", "normal", 70)
			x.pass(t, 121, 181, 252)
			x.heard(t, "after it", "trigger", first1)
			if got := x.incidents(); got != "open" {
				t.Errorf("incidents %s, want it open", got)
			}
			x.podIs(t, 1, "n1", "normal", 260)
			x.pass(t, 301)
			x.heard(t, "seen fine", "trigger,resolve", first1, "all_resolved[|shop-1:firing]")
			x.idle(t)
		}},
		{"a silence of the firing state only", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", `{"conditions":[{"label":"pulsus_state","op":"is","values":["firing"]}]}`, 10, 1000)
			x.pass(t, 61)
			x.podIs(t, 1, "n1", "nodata", 70)
			x.pass(t, 121)
			x.heard(t, "NoData is told", "trigger,trigger", first1, "new_alerts[shop-1:nodata|shop-1:firing]")
		}},
		{"the contact point is edited, then the alert ends", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.pass(t, 61)
			x.editDefault(t)
			x.pass(t, 121)
			x.heard(t, "edited", "trigger", first1)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.pass(t, 181, 241)
			x.heard(t, "over", "trigger,resolve", first1, over1)
			x.idle(t)
		}},
		{"the contact point is edited, then the silence ends", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 130)
			x.pass(t, 61)
			x.editDefault(t)
			x.pass(t, 121, 132, 133)
			x.settle(t)
			if got := x.incidents(); got != "closed,open" {
				t.Errorf("incidents %s, want the old one closed and a new one", got)
			}
			if got := x.said(t); got != first1+" "+first1 {
				t.Errorf("the webhook heard %s, want the alert again with the new settings", got)
			}
		}},
		{"the contact point is edited while another alert fires", silOptions{}, func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.podIs(t, 2, "n2", "firing", 0)
			x.pass(t, 0, 1)
			x.silence(t, "s", podScope(1), 10, 1000)
			x.pass(t, 61)
			x.editDefault(t)
			x.pass(t, 121)
			x.podIs(t, 2, "n2", "resolved", 130)
			x.pass(t, 181)
			x.settle(t)
			if got := x.incidents(); got != "closed,open" {
				t.Fatalf("incidents %s, want a new one, open while shop-1 fires", got)
			}
			x.podIs(t, 1, "n1", "resolved", 190)
			x.pass(t, 241, 301)
			x.settle(t)
			if got := x.incidents(); got != "closed,closed" {
				t.Errorf("incidents %s, want both closed", got)
			}
			if got, want := x.said(t), first12+" first[shop-2:firing|] some_resolved[|shop-2:firing] "+over1; got != want {
				t.Errorf("the webhook heard %s, want %s", got, want)
			}
		}},
		{"the contact point is edited, one ends and another fires", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podScope(1), 10, 1000)
			x.pass(t, 61)
			x.editDefault(t)
			x.podIs(t, 1, "n1", "resolved", 70)
			x.podIs(t, 2, "n2", "firing", 80)
			x.pass(t, 121)
			x.settle(t)
			if got, want := x.said(t), first1+" first[shop-2:firing|shop-1:firing]"; got != want {
				t.Errorf("the webhook heard %s, want %s", got, want)
			}
			if got := x.incidents(); got != "closed,open" {
				t.Errorf("incidents %s, want the old one closed and a new one", got)
			}
		}},
		{"another contact point becomes the default", silOptions{tree: strings.Replace(silTree(silTiming, "", ""), `"receiver":"oncall",`, "", 1)},
			func(t *testing.T, x *silEnv) {
				x.podIs(t, 1, "n1", "firing", 0)
				x.podIs(t, 2, "n2", "firing", 0)
				x.pass(t, 0, 1)
				x.silence(t, "s", podScope(1), 10, 250)
				x.pass(t, 61)
				x.makeDefault(t, "second")
				x.pass(t, 121)
				js := to(x.sent(t, x.org), "second")
				if got, want := summary(js), "first@second["+x.fpOf(2)+"|]"; got != want {
					t.Fatalf("the new default heard %s, want %s", got, want)
				}
				x.pass(t, 252)
				js = to(x.sent(t, x.org), "second")
				if len(js) != 2 || js[1].N.Reason != "new_alerts" {
					t.Errorf("the new default heard %s, want the silenced alert as a new one at the end", summary(js))
				}
				x.settle(t)
				if got := x.incidents(); got != "closed" {
					t.Errorf("incidents of the old one %s, want it closed", got)
				}
			}},
		{"another contact point becomes the default, the alert ends in the silence",
			silOptions{tree: strings.Replace(silTree(silTiming, "", ""), `"receiver":"oncall",`, "", 1)}, func(t *testing.T, x *silEnv) {
				x.told(t)
				x.silence(t, "s", podsScope, 10, 1000)
				x.pass(t, 61)
				x.makeDefault(t, "second")
				x.pass(t, 121)
				x.heard(t, "in the silence", "trigger", first1)
				x.podIs(t, 1, "n1", "resolved", 130)
				x.pass(t, 181, 241)
				x.settle(t)
				if got, js := x.incidents(), to(x.sent(t, x.org), "second"); got != "closed" || len(js) != 0 {
					t.Errorf("incidents %s and %s, want it closed and nothing at the new one", got, summary(js))
				}
				x.idle(t)
			}},
		{"the rule is deleted", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61)
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", x.pod, x.at(70))
			x.pass(t, 121, 181)
			x.heard(t, "the rule is gone", "trigger,resolve", first1, over1)
			x.idle(t)
		}},
		{"a rule-level Error is not covered by a server's label", silOptions{}, func(t *testing.T, x *silEnv) {
			x.silence(t, "s", `{"conditions":[{"label":"node","op":"is","values":["n1"]}]}`, 0, 1000)
			x.emitL(t, x.org, x.pod, 1, "error", x.at(5), map[string]string{})
			x.pass(t, 5, 6)
			x.heard(t, "the rule fails", "trigger", "first[:error|]")
		}},
		{"acknowledged", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 130)
			storetest.Exec(t, x.tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, body, visible_at)
				VALUES ($1, $2, $3, 'flag', sha256('ack'), $4::text::jsonb, $5)`, uuid.UUID(x.org), x.pod, lhBytes(1),
				`{"v":1,"to":"firing","from":"firing","flags":[],"t":"`+x.at(20).Format(time.RFC3339Nano)+`","labels":{},"actor":{"kind":"local"},"ack":true}`, x.at(20))
			x.pass(t, 61, 121, 132)
			x.heard(t, "after it", "trigger,trigger", first1, again1)
		}},
		{"sendResolved off", silOptions{noResolved: true}, func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.pass(t, 0, 1)
			x.silence(t, "s", podsScope, 10, 130)
			x.pass(t, 61, 121, 132)
			x.heard(t, "after it", "", first1, again1)
			x.podIs(t, 1, "n1", "resolved", 140)
			x.pass(t, 181, 241)
			x.heard(t, "over", "", first1, again1)
			x.idle(t)
		}},
		{"sendResolved off, turns NoData in the silence", silOptions{noResolved: true}, func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.pass(t, 0, 1)
			x.silence(t, "s", podsScope, 10, 130)
			x.pass(t, 61)
			x.podIs(t, 1, "n1", "nodata", 70)
			x.pass(t, 121, 132, 181, 241, 301)
			x.heard(t, "told again once", "", first1, "new_alerts[shop-1:nodata|]")
		}},
		{"no integration at the end, then one", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 130)
			x.pass(t, 61)
			x.disable(t, true)
			x.pass(t, 121, 132, 181)
			x.heard(t, "none is enabled", "trigger", first1)
			x.disable(t, false)
			x.pass(t, 241)
			x.settle(t)
			if got := x.said(t); got != first1+" "+first1 && got != first1+" "+again1 {
				t.Errorf("the webhook heard %s, want the alert again", got)
			}
		}},
		{"the database fails at the read", silOptions{}, func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podScope(1), 10, 130)
			x.pass(t, 61)
			x.podIs(t, 2, "n2", "firing", 70)
			storetest.Exec(t, x.tdb.SuperURL, "REVOKE SELECT ON silence_windows FROM pulsus_app")
			x.pass(t, 121, 122)
			x.heard(t, "nothing can be decided", "trigger", first1)
			storetest.Exec(t, x.tdb.SuperURL, "GRANT SELECT ON silence_windows TO pulsus_app")
			x.pass(t, 123, 124)
			x.heard(t, "it can again", "trigger,trigger", first1, "new_alerts[shop-2:firing|]")
			x.pass(t, 132, 133)
			x.heard(t, "after it", "trigger,trigger,trigger", first1, "new_alerts[shop-2:firing|]", "unmuted[shop-1:firing shop-2:firing|]")
		}},
		{"one silence can't be read", silOptions{}, func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.podIs(t, 2, "n2", "firing", 0)
			x.silence(t, "bad", podScope(1), 0, 1000)
			x.silence(t, "good", podScope(2), 0, 1000)
			storetest.Exec(t, x.tdb.SuperURL, `UPDATE silences SET scope = '{"moonPhase":["full"]}' WHERE uid = 'bad'`)
			x.pass(t, 0, 1, 61)
			x.heard(t, "the good one mutes", "trigger", first1)
			if v := gaugeValue(t, x.reg, "dash_alerting_silences_unreadable"); v != 1 {
				t.Errorf("dash_alerting_silences_unreadable is %v, want 1", v)
			}
			if n := strings.Count(x.logs.String(), "alerting_silence_unreadable"); n != 1 {
				t.Errorf("%d log lines name it, want 1", n)
			}
		}},
		{"a long interval: others wait for the regular deadline", silOptions{timing: Timing{GroupWait: time.Second, GroupInterval: 12 * time.Hour, RepeatInterval: 48 * time.Hour}},
			func(t *testing.T, x *silEnv) {
				h := 3600
				x.podIs(t, 1, "n1", "firing", 0)
				x.podIs(t, 2, "n2", "firing", 0)
				x.silence(t, "s", podScope(1), 0, 30*h)
				x.pass(t, 0, 1)
				f := "first[shop-2:firing|]"
				x.podIs(t, 3, "n3", "firing", 100)
				x.podIs(t, 2, "n2", "resolved", 200)
				for s := 300; s < 12*h; s += 299 {
					x.pass(t, s)
				}
				x.heard(t, "before the regular deadline", "trigger", f)
				if got := x.regular(t); got != fmt.Sprint(12*h+1) {
					t.Fatalf("the regular deadline is %s, want %d", got, 12*h+1)
				}
				x.pass(t, 12*h+1)
				j := "new_alerts[shop-3:firing|shop-2:firing]"
				x.heard(t, "at it", "trigger,trigger", f, j)
				x.pass(t, 24*h+1, 30*h+2, 30*h+3)
				a := "new_alerts[shop-1:firing shop-3:firing|]"
				x.heard(t, "the silence ends", "trigger,trigger,trigger", f, j, a)
				if got := x.regular(t); got != fmt.Sprint(36*h+1) {
					t.Errorf("the regular deadline is %s, want %d", got, 36*h+1)
				}
			}},
		{"a long interval, a short silence", silOptions{timing: Timing{GroupWait: time.Second, GroupInterval: 12 * time.Hour, RepeatInterval: 48 * time.Hour}},
			func(t *testing.T, x *silEnv) {
				h := 3600
				x.told(t)
				x.silence(t, "s", podsScope, 12*h-600, 12*h+3000)
				x.pass(t, 12*h+1, 12*h+300, 12*h+2999)
				x.heard(t, "in the silence", "trigger", first1)
				x.pass(t, 12*h+3002, 12*h+3003)
				x.heard(t, "after it", "trigger,trigger", first1, again1)
				if got := x.regular(t); got != fmt.Sprint(24*h+1) {
					t.Errorf("the regular deadline is %s, want %d", got, 24*h+1)
				}
			}},
		{"the folder is moved out of the scope", silOptions{timing: Timing{GroupWait: time.Second, GroupInterval: 12 * time.Hour, RepeatInterval: 48 * time.Hour}},
			func(t *testing.T, x *silEnv) {
				h := 3600
				storetest.Exec(t, x.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'shop', 'Shop', '/shop')", uuid.UUID(x.org))
				move := func(uid string) {
					storetest.Exec(t, x.tdb.SuperURL, "UPDATE alert_rules SET folder_id = (SELECT id FROM folders WHERE org_id = $1 AND uid = $3) WHERE id = $2", uuid.UUID(x.org), x.pod, uid)
				}
				move("shop")
				x.told(t)
				x.silence(t, "s", `{"folders":["shop"]}`, 10, 100*h)
				x.pass(t, 12*h+1, 12*h+400)
				x.heard(t, "in the scope", "trigger", first1)
				move("root")
				x.pass(t, 12*h+702)
				x.heard(t, "out of it", "trigger,trigger", first1, again1)
			}},
	} {
		t.Run(k.name, func(t *testing.T) {
			t.Parallel()
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				o := k.o
				o.interim = interim
				k.run(t, newSilEnv(t, c, o))
			})
		})
	}
}

// told is the pod shop-1, told as firing at 1 s.
func (x *silEnv) told(t *testing.T) {
	t.Helper()
	x.podIs(t, 1, "n1", "firing", 0)
	x.pass(t, 0, 1)
	x.heard(t, "the pod fails", "trigger", first1)
}

// said is what the oncall webhook heard, whatever its order against PagerDuty.
func (x *silEnv) said(t *testing.T) string {
	t.Helper()
	x.settle(t)
	var out []string
	for _, b := range posted(t, x.rc.Posts()) {
		if b["receiver"] == "oncall" {
			var f, r []string
			for _, a := range alertsOf(b) {
				if a["status"] == "firing" {
					f = append(f, label(a, "pod")+":"+label(a, "pulsus_state"))
				} else {
					r = append(r, label(a, "pod")+":"+label(a, "pulsus_state"))
				}
			}
			slices.Sort(f)
			slices.Sort(r)
			out = append(out, fmt.Sprintf("%v[%s|%s]", b["notificationReason"], strings.Join(f, " "), strings.Join(r, " ")))
		}
	}
	return strings.Join(out, " ")
}

// version is the contact point's version.
func (x *silEnv) version(uid string) int64 {
	var v int64
	_, _ = fmt.Sscan(x.q("SELECT version::text FROM contact_points WHERE org_id = $1 AND uid = $2", uuid.UUID(x.org), uid), &v)
	return v
}

// editDefault adds an integration that nobody listens to, which retires the lineages of oncall.
func (x *silEnv) editDefault(t *testing.T) {
	t.Helper()
	x.pdSave(t, x.pdContacts(), "oncall", x.version("oncall"), true, nil, pdInteg("pd", x.pd.Key), x.hook(), pdInteg("pd2", notifytest.PagerDutyEvents().NewRoute(t, nil).Key))
}

// disable switches the integrations of oncall off or on.
func (x *silEnv) disable(t *testing.T, off bool) {
	t.Helper()
	pd, hook := pdInteg("pd", x.pd.Key), x.hook()
	pd["disabled"], hook["disabled"] = off, off
	x.pdSave(t, x.pdContacts(), "oncall", x.version("oncall"), true, nil, pd, hook)
}

// makeDefault makes uid the default contact point instead of oncall.
func (x *silEnv) makeDefault(t *testing.T, uid string) {
	t.Helper()
	x.setDefault(t, x.org, uuid.MustParse(x.q("SELECT id::text FROM contact_points WHERE uid = 'oncall' AND org_id = $1", uuid.UUID(x.org))), false)
	x.setDefault(t, x.org, uuid.MustParse(x.q("SELECT id::text FROM contact_points WHERE uid = $2 AND org_id = $1", uuid.UUID(x.org), uid)), true)
}

// fpOf is the pod's fingerprint on the path.
func (x *silEnv) fpOf(lh byte) string {
	if x.routed {
		return fp(x.pod, lh)
	}
	return legacyFP(lh)
}

// byState sends NoData to second.
const byState = `{"name":"no data","matchers":[{"name":"pulsus_state","op":"=","value":"nodata"}],"receiver":"second"}`

// TestSilenceDecisionsPolicy are the cases that need a policy: several rules in a group, routes by state, inhibition, a move.
func TestSilenceDecisionsPolicy(t *testing.T) {
	for _, k := range []struct {
		name string
		tree string
		run  func(t *testing.T, x *silEnv)
	}{
		{"NoData has a route of its own, recovers in the silence", silTree(silTiming, byState, ""), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61, 121)
			x.heard(t, "NoData", "trigger", first1)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.pass(t, 181, 241)
			x.heard(t, "over", "trigger,resolve", first1, over1)
			if js := to(x.sent(t, x.org), "second"); len(js) != 0 {
				t.Errorf("the NoData route heard %s, want nothing", summary(js))
			}
			x.idle(t)
		}},
		{"NoData has a route of its own, the silence ends", silTree(silTiming, byState, ""), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 130)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61, 121)
			x.heard(t, "NoData", "trigger", first1)
			x.pass(t, 132, 133)
			x.heard(t, "after it", "trigger,resolve", first1, over1)
			if js := to(x.sent(t, x.org), "second"); len(js) != 1 || js[0].N.Reason != "first" {
				t.Errorf("the NoData route heard %s, want it once", summary(js))
			}
		}},
		{"NoData is inhibited in another group", silTree(silTiming, byState, nodeMutes), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 130)
			x.nodeIs(t, 9, "n1", "firing", 15)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61, 121, 132, 181, 241)
			x.settle(t)
			if got := x.incidents(); got != "open,open" { // the pod's and the node's
				t.Fatalf("incidents %s, want the pod's open while NoData is inhibited", got)
			}
			x.nodeIs(t, 9, "n1", "resolved", 250)
			x.pass(t, 301, 361, 421, 481, 541, 601)
			x.settle(t)
			if got, js := x.incidents(), to(x.sent(t, x.org), "second"); got != "closed,closed" || len(js) != 1 {
				t.Errorf("incidents %s, the NoData route heard %s, want both closed and NoData told once", got, summary(js))
			}
		}},
		{"a silenced source still inhibits", silTree(silTiming, "", nodeMutes), func(t *testing.T, x *silEnv) {
			x.silence(t, "s", `{"rules":["node-down"]}`, 0, 1000)
			x.nodeIs(t, 9, "n1", "firing", 0)
			x.pass(t, 0, 1)
			x.podIs(t, 1, "n1", "firing", 5)
			x.pass(t, 5, 6, 66, 126)
			x.heard(t, "the node is silenced", "")
		}},
		{"silenced and inhibited", silTree(silTiming, "", nodeMutes), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", `{"rules":["pod-not-ready","node-down"]}`, 10, 130)
			x.nodeIs(t, 9, "n1", "firing", 15)
			x.pass(t, 61, 121)
			x.heard(t, "both", "trigger", first1)
			x.silence(t, "s2", `{"rules":["node-down"]}`, 125, 1000)
			x.pass(t, 132, 181)
			x.heard(t, "inhibited only", "trigger", first1)
			x.nodeIs(t, 9, "n1", "resolved", 190)
			x.pass(t, 241, 301)
			x.heard(t, "neither", "trigger,trigger", first1, again1)
		}},
		{"paused in the silence, resumed after it", silTree(silTiming, "", ""), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 130)
			x.pass(t, 61)
			x.pauseAt(t, x.pod, x.at(70))
			x.podIs(t, 1, "n1", "paused", 70)
			x.nodeAlert(t, "firing", 80)
			x.pass(t, 121, 132, 181)
			x.heard(t, "paused", "trigger,trigger", first1, "new_alerts[:firing|]")
			x.nodeAlert(t, "resolved", 190)
			x.pass(t, 241)
			x.resumeAt(t, x.pod, x.at(250))
			x.podIs(t, 1, "n1", "firing", 260)
			x.settleAt(t, x.pod, x.at(260))
			x.pass(t, 301, 361, 421)
			x.settle(t)
			if n := strings.Count(x.said(t), "unmuted["); n != 1 {
				t.Errorf("told again %d times (%s), want once, after the resume", n, x.said(t))
			}
			if got := x.incidents(); got != "open" {
				t.Errorf("incidents %s, want the one", got)
			}
		}},
		{"a policy moves the alert, the silence ends", silTree(silTiming, "", ""), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 250)
			x.pass(t, 61)
			x.clock.Set(x.at(90))
			x.route(t, x.d, x.w, x.org, strings.Replace(silTree(silTiming, "", ""), "oncall", "second", 1))
			x.pass(t, 121, 181, 241)
			x.heard(t, "moved", "trigger", first1)
			x.pass(t, 252, 253)
			x.settle(t)
			if got, js := x.incidents(), to(x.sent(t, x.org), "second"); got != "closed" || len(js) != 1 || js[0].N.Reason != "first" {
				t.Errorf("incidents %s and %s, want the old one closed and a first at the new contact point", got, summary(js))
			}
		}},
		{"a policy moves the alert, which ends in the silence", silTree(silTiming, "", ""), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.pass(t, 61)
			x.clock.Set(x.at(90))
			x.route(t, x.d, x.w, x.org, strings.Replace(silTree(silTiming, "", ""), "oncall", "second", 1))
			x.pass(t, 121)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.pass(t, 181, 241)
			x.settle(t)
			if got, js := x.incidents(), to(x.sent(t, x.org), "second"); got != "closed" || len(js) != 0 {
				t.Errorf("incidents %s and %s, want it closed and nothing at the new contact point", got, summary(js))
			}
			x.idle(t)
		}},
		{"two groups, the rule is deleted", silTree(silTiming, byState, ""), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61)
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", x.pod, x.at(70))
			x.pass(t, 121, 181)
			x.heard(t, "the rule is gone", "trigger,resolve", first1, over1)
			x.idle(t)
		}},
		{"the contact point is edited, a route by state", silTree(silTiming, byState, ""), func(t *testing.T, x *silEnv) {
			x.told(t)
			x.silence(t, "s", podsScope, 10, 1000)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 61)
			x.editDefault(t)
			x.pass(t, 121)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.pass(t, 181, 241)
			x.heard(t, "over", "trigger,resolve", first1, over1)
		}},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(k.name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				k.run(t, newSilEnv(t, c, silOptions{tree: k.tree}))
			})
		}
	}
}

// nodeAlert moves an alert of the node rule in the group of the pods.
func (x *silEnv) nodeAlert(t *testing.T, to string, s int) {
	t.Helper()
	x.emitL(t, x.org, x.node, 9, to, x.at(s), map[string]string{"app": "shop"})
}

// TestSilenceOverdueDeadline: a deadline from before the silence that is decided inside it goes by the time of the decision.
func TestSilenceOverdueDeadline(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, silOptions{interim: interim})
		x.podIs(t, 1, "n1", "firing", 0)
		x.pass(t, 0)
		x.silence(t, "s", podsScope, 20, 100)
		x.pass(t, 30, 61)
		x.heard(t, "in the silence", "")
		x.pass(t, 102)
		x.heard(t, "after it", "trigger", first1)
	})
}

// TestSilenceSaveRace: a save that comes before a deadline has read the silences mutes it; one that comes after waits until it is
// decided, and mutes the next.
func TestSilenceSaveRace(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		for _, before := range []bool{true, false} {
			x := newSilEnv(t, c, silOptions{interim: interim})
			x.podIs(t, 1, "n1", "firing", 0)
			x.pass(t, 0)
			saved := make(chan error, 1)
			point, done := hookSilencesRead, false
			if before {
				point = hookSilencesLock
			}
			x.d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p != point || done {
					return nil
				}
				done = true
				go func() { saved <- x.trySilence(itestCtx(t), "s", podsScope, x.at(0), x.at(1000)) }()
				if before {
					return <-saved
				}
				select {
				case err := <-saved:
					return errors.Join(errors.New("the save didn't wait for the deadline"), err)
				case <-time.After(500 * time.Millisecond):
					return nil
				}
			})
			x.pass(t, 1)
			if !done {
				t.Fatal("the deadline didn't read the silences")
			}
			if before {
				x.heard(t, "saved before the read", "")
				continue
			}
			if err := <-saved; err != nil {
				t.Fatal(err)
			}
			x.podIs(t, 2, "n2", "firing", 10)
			x.pass(t, 61)
			x.heard(t, "saved after the read", "trigger", first1)
		}
	})
}

// TestSilenceFailover: the leader is lost before or after the commit of the decision at the end of a silence, or of the wake after an
// early end: the alert is told once.
func TestSilenceFailover(t *testing.T) {
	for _, step := range []string{"before the commit", "after the commit", "in the wake", "after the wake", "in the silence", "in the marks", "after the marks"} {
		t.Run(step, func(t *testing.T) {
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				x := newSilEnv(t, c, silOptions{interim: interim})
				x.told(t)
				x.silence(t, "s", podsScope, 10, 130)
				x.pass(t, 61)
				crash := func(at hookPoint, reason string) {
					x.d.withHook(func(_ context.Context, p hookPoint, r string) error {
						if p == at && (reason == "" || r == reason) {
							return errCrash
						}
						return nil
					})
				}
				at := 132
				switch step {
				case "before the commit":
					crash(hookFlushAfterNflog, "unmuted")
				case "in the wake":
					x.clock.Set(x.at(100))
					x.end(t, "s")
					crash(hookWakeBeforeCommit, "")
					at = 102
				case "after the wake":
					x.clock.Set(x.at(100))
					x.end(t, "s")
					crash(hookFlushAfterNflog, "unmuted")
					at = 102
				case "in the marks": // each time that the marks are written, and that is no reason to send nothing
					crash(hookMarksBeforeCommit, "")
				case "after the marks": // the pass ends there
					ctx, cancel := context.WithCancel(itestCtx(t))
					x.d.withHook(func(_ context.Context, p hookPoint, _ string) error {
						if p == hookMarksWritten {
							cancel()
						}
						return nil
					})
					x.clock.Set(x.at(at))
					if err := x.d.work(ctx, x.w); err == nil {
						t.Error("the pass went on after its leader was lost")
					}
					x.takeOver(t)
				case "in the silence":
					x.takeOver(t)
					x.pass(t, 100)
					x.takeOver(t)
				}
				x.pass(t, at)
				x.takeOver(t)
				x.pass(t, at+1, at+2, 181, 241)
				x.heard(t, step, "trigger,trigger", first1, again1)
			})
		})
	}
}

// TestSilenceClocks: the leader's clock is 30 s ahead or behind: the windows go by the database's, the alert is told within 5 s of the
// end there, and nothing told by a leader with another clock reads as over.
func TestSilenceClocks(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		for _, skew := range []int{-30, 30} {
			for _, then := range []int{0, -skew} {
				x := newSilEnv(t, c, silOptions{interim: interim})
				x.skew = time.Duration(skew) * time.Second
				x.podIs(t, 1, "n1", "firing", 0)
				x.pass(t, 0, 1)
				// In seconds of the leader's clock; the silence is from 10 to 100 by the database's.
				x.silence(t, "s", podsScope, 10, 100)
				x.pass(t, 45, 61)
				x.podIs(t, 2, "n2", "firing", 62)
				x.pass(t, 99+skew)
				x.heard(t, "in the silence", "trigger", first1)
				if then != 0 { // a new leader, whose clock is off the other way
					x.skew = time.Duration(then) * time.Second
					x.takeOver(t)
				}
				db := func(s int) int { return s + int(x.skew.Seconds()) }
				x.pass(t, db(102), db(103), db(104))
				x.settle(t)
				if got := x.said(t); got != first1+" new_alerts[shop-1:firing shop-2:firing|]" {
					t.Errorf("leader %+d s, then %+d s: the webhook heard %s", skew, then, got)
				}
				if got := x.incidents(); got != "open" {
					t.Errorf("leader %+d s, then %+d s: incidents %s, want the one", skew, then, got)
				}
			}
		}
	})
}

// TestSilenceClockBehindStart: at the end of a silence the clock of a new leader is behind the start of an alert that the last one told: that
// alert doesn't read as over.
func TestSilenceClockBehindStart(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, silOptions{interim: interim})
		x.skew = 30 * time.Second
		x.told(t)
		x.silence(t, "s", podScope(1), 10, 100)
		x.pass(t, 61)
		x.podIs(t, 2, "n2", "firing", 95)
		x.pass(t, 121)
		more := "new_alerts[shop-2:firing|]"
		x.heard(t, "another joins", "trigger,trigger", first1, more)
		x.skew = -30 * time.Second
		x.takeOver(t)
		x.pass(t, 72, 73) // 102 and 103 by the database's clock
		x.heard(t, "after the silence", "trigger,trigger,trigger", first1, more, "unmuted[shop-1:firing shop-2:firing|]")
	})
}

// TestSilenceJobsArrive: a message that was decided before the silence still arrives: one being retried and one in a digest.
func TestSilenceJobsArrive(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, silOptions{interim: interim, env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
		x.podIs(t, 1, "n1", "firing", 0)
		x.pass(t, 0, 1)
		x.silence(t, "s", podsScope, 2, 1000)
		x.pass(t, 61)
		x.startWorker(t, nil)
		x.heard(t, "decided before the silence", "trigger", first1)
	})
}

// TestSilenceDigestArrives: the page waits in a digest when its alert is silenced: the digest tells it, and a later one that it ended.
func TestSilenceDigestArrives(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			e.digestMail(t, srv, 100)
			e.activate(t)
			pod := e.ruleT(t, e.org, "pod-not-ready", "PodNotReady")
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			x := &silEnv{podEnv: &podEnv{henv: e, d: d, w: w, pod: pod, t0: e.clock.Now()}}
			d.o.TestDBNow = x.dbNow
			e.route(t, d, w, e.org, podsTree("mail", ""))
			l := map[string]string{"severity": "SEV4", "series": "A", "app": "shop"}
			e.emitL(t, e.org, pod, 1, "firing", x.at(0), l)
			x.pass(t, 0, 1)
			x.silence(t, "s", podsScope, 10, 1000)
			e.passTimes(t, d, w, x.t0, 61*time.Second, 102*time.Second)
			if got := e.digested(t, pod); got != "A" {
				t.Errorf("the digest tells the pod %q, want that A fires", got)
			}
			e.emitL(t, e.org, pod, 1, "resolved", x.at(110), l)
			e.passTimes(t, d, w, x.t0, 121*time.Second, 222*time.Second, 223*time.Second)
			if got := e.digested(t, pod); got != "A | -A" && got != "-A | A" {
				t.Errorf("the digests tell the pod %q, want one that A fires and one that it ended", got)
			}
		})
	}
}

// TestSilenceNotMeta: the heartbeat, an alert about alerting itself and a test message arrive while everything is silenced.
func TestSilenceNotMeta(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cp := e.cp(t, e.org, "cp-a", true)
			e.hbPoint(t, e.org, "hb")
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.hbDispatcher(t)
			w := e.leader(t)
			x := &silEnv{podEnv: &podEnv{henv: e, d: d, w: w}}
			now := e.pgNow(t)
			if err := x.trySilence(itestCtx(t), "all", `{"everything":true}`, now.Add(-time.Minute), now.Add(time.Hour)); err != nil {
				t.Fatal(err)
			}
			e.emit(t, e.org, r, 1, "firing", now.Add(-time.Minute), time.Time{})
			e.emitHB(t, e.org, now)
			e.pass(t, d, w)
			e.pass(t, d, w)
			// As the watchdog and the test send enqueue theirs.
			err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var js []store.NewDeliveryJob
				for kind, n := range map[string]notify.Notification{
					"notification": {V: 1, GroupKey: notify.MetaGroupKey, Status: "firing", RouteID: notify.MetaGroupKey, Reason: "first",
						RoutePath: []string{notify.MetaGroupKey}, Alerts: []notify.Alert{{Status: "firing", Labels: map[string]string{"alertname": "NoLeader"}, StartsAt: now}}},
					"test": notify.TestNotification("cp-a", "cp-a", now),
				} {
					p, err := json.Marshal(n)
					if err != nil {
						return err
					}
					js = append(js, store.NewDeliveryJob{ID: uuid.New(), IdemKey: sha256.Sum256([]byte(kind)), ContactPointID: cp, IntegrationUID: "hook",
						IntegrationKind: "webhook", Kind: kind, MaxAttempts: 2, TimeoutMs: 5000, Lifetime: time.Hour, Payload: p})
				}
				_, err := tx.EnqueueDeliveryJobs(ctx, js)
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			want := []string{"first", "heartbeat", "test"}
			var got []string
			waitCond(t, "the three messages", func() bool {
				got = nil
				for _, b := range posted(t, e.rc.Posts()) {
					got = append(got, fmt.Sprint(b["notificationReason"]))
				}
				slices.Sort(got)
				return len(slices.Compact(slices.Clone(got))) >= 3
			})
			if got = slices.Compact(got); !slices.Equal(got, want) {
				t.Errorf("messages for %q, want %q: the heartbeat, the pipeline alert and the test", got, want)
			}
			if n := x.silenced(t); n != 1 {
				t.Errorf("%d decision rows say silenced, want 1", n)
			}
		})
	}
}

// TestFlagEventKeepsEpisode: an event with the silenced or the maintenance flag doesn't end the alert.
func TestFlagEventKeepsEpisode(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		for _, flag := range []string{"silenced", "maintenance"} {
			x := newSilEnv(t, c, silOptions{interim: interim})
			r := x.rule(t, x.org, "flagged", nil)
			x.emit(t, x.org, r, 7, "firing", x.at(0), time.Time{})
			x.pass(t, 0, 1)
			x.emit(t, x.org, r, 7, "firing", x.at(20), time.Time{}, flag)
			x.pass(t, 61, 121)
			x.settle(t)
			if got := actions(x.pd.Events()); got != "trigger" {
				t.Errorf("%s: PagerDuty heard %q, want the trigger only", flag, got)
			}
		}
	})
}
