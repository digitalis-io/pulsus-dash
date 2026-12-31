//go:build itest

package dispatch

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Silenced alerts that move to another group, which exists and has been decided (ADR-0098): the new group tells the alert no later
// than the old one tells its end, and both within seconds of the end of the silence, however far off their deadlines are.

const hour = 3600

// podTo sends the pods to second, by name.
func podTo(pods ...string) string {
	return fmt.Sprintf(`{"name":"moved","matchers":[{"name":"pod","op":"=~","value":"%s"}],"receiver":"second"}`, strings.Join(pods, "|"))
}

// messages are the messages to the webhooks from the n-th on, in the order in which they were decided.
func (x *silEnv) messages(t *testing.T, n int) []string {
	t.Helper()
	cps := x.cpUIDs(t)
	rows, err := x.super.Rows(`SELECT contact_point_id::text, payload::text FROM delivery_jobs WHERE org_id = $1 AND kind = 'notification'
		AND integration_kind = 'webhook' ORDER BY created_at, id OFFSET $2`, uuid.UUID(x.org), n)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, r := range rows {
		var m notify.Notification
		if err := json.Unmarshal([]byte(r[1]), &m); err != nil {
			t.Fatal(err)
		}
		by := map[string][]string{}
		for _, a := range m.Alerts {
			by[a.Status] = append(by[a.Status], a.Labels["pod"]+":"+a.Labels["pulsus_state"])
		}
		slices.Sort(by["firing"])
		slices.Sort(by["resolved"])
		out = append(out, fmt.Sprintf("%s %s[%s|%s]", cps[r[0]], m.Reason, strings.Join(by["firing"], " "), strings.Join(by["resolved"], " ")))
	}
	return out
}

// moveTiming: the deadlines of the pods' group are at 1 s and 12 h 1 s, those of second's at 1 h 1 s and 13 h 1 s; the silence is over at
// 12 h 30 min, so only the first group has a deadline in it.
const (
	moveFrom, moveUntil = hour + 100, 12*hour + 1800
	moveFirst           = 12*hour + 1
)

type moveCase struct {
	name string
	tree string
	run  func(t *testing.T, x *silEnv)
	want []string // after the two first messages
}

func moveCases() []moveCase {
	silence := func(t *testing.T, x *silEnv) { x.silence(t, "s", podScope(1), moveFrom, moveUntil) }
	state := silTree(longTiming, byState, "")
	stay, move := silTree(longTiming, podTo("shop-2"), ""), silTree(longTiming, podTo("shop-1", "shop-2"), "")
	policy := func(t *testing.T, x *silEnv, s int, tree string) {
		t.Helper()
		x.clock.Set(x.at(s))
		x.route(t, x.d, x.w, x.org, tree)
	}
	noData := func(t *testing.T, x *silEnv, s int) {
		t.Helper()
		x.podIs(t, 1, "n1", "nodata", s)
		x.pass(t, s)
	}
	over := "oncall " + over1
	toldThere := "second new_alerts[shop-1:nodata shop-2:nodata|]"
	movedThere := "second new_alerts[shop-1:firing shop-2:nodata|]"
	return []moveCase{
		{"by its state, before a deadline of the old group", state, func(t *testing.T, x *silEnv) {
			silence(t, x)
			noData(t, x, 5*hour)
			x.pass(t, moveFirst)
		}, []string{toldThere, over}},
		{"by its state, after it", state, func(t *testing.T, x *silEnv) {
			silence(t, x)
			x.pass(t, moveFirst)
			noData(t, x, moveFirst+60)
		}, []string{toldThere, over}},
		{"by its state, before the silence", state, func(t *testing.T, x *silEnv) {
			noData(t, x, moveFrom-50)
			silence(t, x)
			x.pass(t, moveFirst)
		}, []string{toldThere, over}},
		{"by its state, and back", state, func(t *testing.T, x *silEnv) {
			silence(t, x)
			x.pass(t, moveFirst)
			noData(t, x, moveFirst+60)
			x.podIs(t, 1, "n1", "firing", moveFirst+120)
			x.pass(t, moveFirst+120)
		}, []string{"oncall new_alerts[shop-1:firing|shop-1:firing]"}},
		{"by its state, twice", silTree(longTiming, byState+`,{"name":"errors","matchers":[{"name":"pulsus_state","op":"=","value":"error"}],"receiver":"third"}`, ""),
			func(t *testing.T, x *silEnv) {
				x.podIs(t, 3, "n3", "error", moveFrom-50)
				x.pass(t, moveFrom-50, moveFrom-49)
				silence(t, x)
				x.pass(t, moveFirst)
				noData(t, x, moveFirst+60)
				x.podIs(t, 1, "n1", "error", moveFirst+120)
				x.pass(t, moveFirst+120)
			}, []string{"third first[shop-3:error|]", "third new_alerts[shop-1:error shop-3:error|]", over}},
		{"by the policy, before a deadline of the old group", stay, func(t *testing.T, x *silEnv) {
			silence(t, x)
			policy(t, x, 5*hour, move)
			x.pass(t, moveFirst)
		}, []string{movedThere, "closed"}},
		{"by the policy, after it", stay, func(t *testing.T, x *silEnv) {
			silence(t, x)
			x.pass(t, moveFirst)
			policy(t, x, moveFirst+60, move)
		}, []string{movedThere, "closed"}},
		{"by the policy, and back", stay, func(t *testing.T, x *silEnv) {
			silence(t, x)
			x.pass(t, moveFirst)
			policy(t, x, moveFirst+60, move)
			policy(t, x, moveFirst+120, stay)
		}, []string{"oncall " + again1, "open"}},
		{"by the policy, another stays", stay, func(t *testing.T, x *silEnv) {
			x.podIs(t, 3, "n3", "firing", moveFrom-50)
			silence(t, x)
			x.pass(t, moveFirst)
			policy(t, x, moveFirst+60, move)
		}, []string{"oncall new_alerts[shop-3:firing|]", movedThere, "open"}},
		{"the silence covers one state only", state, func(t *testing.T, x *silEnv) {
			x.silence(t, "s", `{"conditions":[{"label":"pod","op":"is","values":["shop-1"]},{"label":"pulsus_state","op":"is","values":["firing"]}]}`, moveFrom, 40*hour)
			x.pass(t, moveFirst)
			noData(t, x, moveFirst+60)
			x.pass(t, moveFirst+62, moveFirst+63)
			if got := x.messages(t, 2); !slices.Equal(got, []string{toldThere}) {
				t.Errorf("within 3 s the webhooks heard %q, want NoData in its group", got)
			}
			x.pass(t, moveFirst+301, moveFirst+310)
		}, []string{toldThere, over}},
	}
}

// moved is an environment in which both groups were told once.
func moved(t *testing.T, c storetest.Cluster, k moveCase) *silEnv {
	t.Helper()
	x := newSilEnv(t, c, silOptions{timing: longTiming, tree: silTree(longTiming, "", ""), env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
	x.cp(t, x.org, "third", false)
	x.route(t, x.d, x.w, x.org, k.tree)
	x.podIs(t, 1, "n1", "firing", 0)
	x.pass(t, 0, 1)
	x.podIs(t, 2, "n2", "nodata", hour)
	x.pass(t, hour, hour+1)
	if got := x.messages(t, 0); !slices.Equal(got, []string{"oncall " + first1, "second first[shop-2:nodata|]"}) {
		t.Fatalf("before the silence the webhooks heard %q", got)
	}
	return x
}

// openPages is the number of incidents that the jobs leave open.
func (x *silEnv) openPages(t *testing.T) int {
	t.Helper()
	return x.n(t, `SELECT count(*) FROM (SELECT DISTINCT ON (payload->>'thread') payload->>'status' AS s FROM delivery_jobs WHERE org_id = $1
		AND integration_kind = 'pagerduty' ORDER BY payload->>'thread', created_at DESC, id DESC) j WHERE s = 'firing'`, uuid.UUID(x.org))
}

// wants compares what was heard after the two first messages: the messages in their order, then what became of the first incident.
func (x *silEnv) wants(t *testing.T, want []string) {
	t.Helper()
	incidents := map[string]int{"open": 1, "closed": 0}
	if n := len(want); n > 0 {
		if open, ok := incidents[want[n-1]]; ok {
			if got := x.openPages(t); got != open {
				t.Errorf("%d incidents are open, want the first one %s", got, want[n-1])
			}
			want = want[:n-1]
		}
	}
	if got := x.messages(t, 2); !slices.Equal(got, want) {
		t.Errorf("the webhooks heard\n%q, want\n%q", got, want)
	}
}

// TestSilencedMove: within 10 s of the end of the silence the alert is told in the group where it is now, and then its end in the one
// where it was; the regular deadlines stay.
func TestSilencedMove(t *testing.T) {
	for _, k := range moveCases() {
		for _, c := range storetest.Clusters(t) {
			t.Run(k.name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				x := moved(t, c, k)
				k.run(t, x)
				for s := range 10 {
					x.pass(t, moveUntil+2+s)
				}
				x.wants(t, k.want)
				next := x.q("SELECT count(*)::text FROM notify_groups WHERE org_id = $1 AND next_flush_at = $2", uuid.UUID(x.org), x.at(13*hour+1))
				if next != "1" {
					t.Errorf("the regular deadline of second's group has moved: %s", x.regular(t))
				}
			})
		}
	}
}

// TestSilencedMoveNeverTold: an alert that began in the silence and moves to a group that has no deadline in it is told at its end, also when
// it changed its state in its first group before that, with no deadline in between.
func TestSilencedMoveNeverTold(t *testing.T) {
	state := silTree(longTiming, byState, "")
	stay, move := silTree(longTiming, podTo("shop-2"), ""), silTree(longTiming, podTo("shop-2", "shop-3"), "")
	for _, k := range []struct {
		name, tree string
		run        func(t *testing.T, x *silEnv)
		want       string
	}{
		{"by its state", state, func(t *testing.T, x *silEnv) {
			x.podIs(t, 3, "n3", "nodata", moveFirst+60)
			x.pass(t, moveFirst+60)
		}, "second new_alerts[shop-2:nodata shop-3:nodata|]"},
		{"by its state, after another change", state, func(t *testing.T, x *silEnv) {
			x.podIs(t, 3, "n3", "error", moveFirst+60)
			x.pass(t, moveFirst+60, moveFirst+62)
			x.podIs(t, 3, "n3", "nodata", moveFirst+120)
			x.pass(t, moveFirst+120)
		}, "second new_alerts[shop-2:nodata shop-3:nodata|]"},
		{"by the policy, after a change of its state", stay, func(t *testing.T, x *silEnv) {
			x.podIs(t, 3, "n3", "error", moveFirst+60)
			x.pass(t, moveFirst+60, moveFirst+62)
			x.clock.Set(x.at(moveFirst + 120))
			x.route(t, x.d, x.w, x.org, move)
		}, "second new_alerts[shop-2:nodata shop-3:error|]"},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(k.name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				x := moved(t, c, moveCase{tree: k.tree})
				x.silence(t, "s", podScope(3), moveFrom, moveUntil)
				x.podIs(t, 3, "n3", "firing", moveFrom+50)
				x.pass(t, moveFrom+50, moveFirst)
				x.takeOver(t)
				k.run(t, x)
				x.wants(t, nil)
				x.takeOver(t)
				for s := range 5 {
					x.pass(t, moveUntil+2+s)
				}
				x.wants(t, []string{k.want})
			})
		}
	}
}

// TestSilencedMoveOneCanTell: an alert goes to two groups, and one of them has nobody to tell: the old group waits for the other only.
func TestSilencedMoveOneCanTell(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := moved(t, c, moveCase{tree: silTree(longTiming, byState, "")})
			x.setDisabled(t, x.org, uuid.MustParse(x.q("SELECT id::text FROM contact_points WHERE org_id = $1 AND uid = 'third'", uuid.UUID(x.org))), true)
			x.clock.Set(x.at(hour + 10))
			x.route(t, x.d, x.w, x.org, silTree(longTiming, strings.Replace(byState, "}],", `}],"continue":true,`, 1)+","+strings.Replace(byState, "second", "third", 1), ""))
			x.pass(t, hour+12)
			x.silence(t, "s", podScope(1), moveFrom, moveUntil)
			x.podIs(t, 1, "n1", "nodata", 5*hour)
			x.pass(t, 5*hour, moveFirst)
			x.wants(t, []string{"open"})
			for s := range 12 {
				x.pass(t, moveUntil+2+s)
			}
			x.wants(t, []string{"second new_alerts[shop-1:nodata shop-2:nodata|]", "oncall " + over1, "closed"})
		})
	}
}

// TestSilencedMoveUnheard: while nobody can be told in the new group, the old one doesn't hear that the alert is over; it does once it is.
func TestSilencedMoveUnheard(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := moved(t, c, moveCase{tree: silTree(longTiming, byState, "")})
			x.silence(t, "s", podScope(1), moveFrom, moveUntil)
			x.podIs(t, 1, "n1", "nodata", 5*hour)
			x.pass(t, 5*hour, moveFirst)
			second := uuid.MustParse(x.q("SELECT id::text FROM contact_points WHERE org_id = $1 AND uid = 'second'", uuid.UUID(x.org)))
			x.setDisabled(t, x.org, second, true)
			for s := moveUntil + 2; s < 24*hour; s += 299 {
				x.pass(t, s)
			}
			x.pass(t, 24*hour+1)
			x.wants(t, []string{"open"})
			x.podIs(t, 1, "n1", "resolved", 25*hour)
			x.pass(t, 25*hour, 36*hour+1)
			x.wants(t, []string{"oncall " + over1, "closed"})
		})
	}
}

// TestSilencedMoveFailover: the same, whoever leads: the leader is lost at each step of the decisions after the silence, before or after
// its commit, and the clock of the next one is off.
func TestSilencedMoveFailover(t *testing.T) {
	steps := map[string]hookPoint{"in a look": hookLookFree, "before the commit": hookFlushAfterNflog, "after the commit": hookFlushCommitted}
	for _, k := range moveCases() {
		if !strings.Contains(k.name, ", before a deadline") && !strings.HasSuffix(k.name, "and back") {
			continue
		}
		for step, at := range steps {
			for _, skew := range []time.Duration{0, 30 * time.Second, -30 * time.Second} {
				for _, c := range storetest.Clusters(t) {
					t.Run(fmt.Sprintf("%s/%s/%v/%s", k.name, step, skew, c.Name), func(t *testing.T) {
						t.Parallel()
						x := moved(t, c, k)
						k.run(t, x)
						x.skew = skew
						for s := range 14 {
							x.takeOver(t)
							first := s%2 == 0
							x.d.withHook(func(_ context.Context, p hookPoint, _ string) error {
								if p == at && first {
									first = false
									return errCrash
								}
								return nil
							})
							x.pass(t, moveUntil+2+s+int(skew.Seconds()))
						}
						x.wants(t, k.want)
					})
				}
			}
		}
	}
}

// TestSilencedRunStart: an alert that was told as firing, turns NoData and fires again in a silence, with a deadline after each change, is
// told with the start of its run, so it doesn't read as new.
func TestSilencedRunStart(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, silOptions{interim: interim})
		x.told(t)
		x.silence(t, "s", podsScope, 10, 250)
		x.podIs(t, 1, "n1", "nodata", 20)
		x.pass(t, 61)
		x.podIs(t, 1, "n1", "error", 70)
		x.pass(t, 121)
		x.podIs(t, 1, "n1", "firing", 130)
		x.pass(t, 181, 241, 252)
		x.settle(t)
		var news []string
		for _, b := range posted(t, x.rc.Posts()) {
			for _, a := range alertsOf(b) {
				if a["status"] == "firing" {
					news = append(news, fmt.Sprintf("%v:%v", b["notificationReason"], a["new"] == true))
				}
			}
		}
		if got := strings.Join(news, " "); got != "first:true new_alerts:false" {
			t.Errorf("the webhook heard %s, want the alert as new only once", got)
		}
		if got := x.q(`SELECT string_agg(coalesce(a->>'runStart', '-'), ' ') FROM delivery_jobs, jsonb_array_elements(payload->'alerts') a
			WHERE org_id = $1 AND integration_kind = 'webhook' AND payload->>'reason' = 'new_alerts' AND a->>'status' = 'firing'`, uuid.UUID(x.org)); got != x.at(0).Format("2006-01-02T15:04:05.999999999Z07:00") {
			t.Errorf("its run started at %s, want %v", got, x.at(0))
		}
		if n := x.n(t, "SELECT count(*) FROM notify_alerts WHERE org_id = $1", uuid.UUID(x.org)); n != 1 {
			t.Errorf("%d copies are left once it is told, want 1", n)
		}
	})
}

// TestLookAfterChange: an alert that changes its state in its group in a silence that covers both, while a longer one covers the old state only, is told
// at the end of the first: whether the change comes after the group's deadline or is known when that is decided.
func TestLookAfterChange(t *testing.T) {
	for _, late := range []bool{false, true} {
		t.Run(map[bool]string{false: "after the deadline", true: "before it is decided"}[late], func(t *testing.T) {
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				x := newSilEnv(t, c, silOptions{interim: interim, timing: longTiming})
				x.told(t)
				x.silence(t, "firing", `{"conditions":[{"label":"pulsus_state","op":"is","values":["firing"]}]}`, 10, 40*hour)
				x.silence(t, "all", `{"everything":true}`, 10, moveFirst+100)
				if !late {
					x.pass(t, moveFirst)
				}
				x.podIs(t, 1, "n1", "nodata", moveFirst+60)
				x.pass(t, moveFirst+60, moveFirst+62)
				x.heard(t, "in the silence", "trigger", first1)
				x.pass(t, moveFirst+102, moveFirst+103)
				x.heard(t, "after it", "trigger,trigger", first1, "new_alerts[shop-1:nodata|shop-1:firing]")
				if got := x.regular(t); got != fmt.Sprint(24*hour+1) {
					t.Errorf("the regular deadline is %s, want %d", got, 24*hour+1)
				}
			})
		})
	}
}

// TestLookAfterTwoChanges: the same when it changes its state twice between two deadlines, and the longer silence covers the first two states.
func TestLookAfterTwoChanges(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, silOptions{interim: interim, timing: longTiming})
		x.told(t)
		x.silence(t, "two", `{"conditions":[{"label":"pulsus_state","op":"is","values":["firing","error"]}]}`, 10, 40*hour)
		x.silence(t, "all", `{"everything":true}`, 10, moveFirst+100)
		x.pass(t, moveFirst)
		x.podIs(t, 1, "n1", "error", moveFirst+60)
		x.pass(t, moveFirst+60, moveFirst+62)
		x.takeOver(t)
		x.podIs(t, 1, "n1", "nodata", moveFirst+70)
		x.pass(t, moveFirst+70, moveFirst+72)
		x.heard(t, "in the silence", "trigger", first1)
		x.pass(t, moveFirst+102, moveFirst+103)
		x.heard(t, "after it", "trigger,trigger", first1, "new_alerts[shop-1:nodata|shop-1:firing]")
	})
}

// TestLookRecovers: looks at many groups fail for a while; once they work again all are told in as many passes as if they never had failed.
func TestLookRecovers(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := newSilEnv(t, c, silOptions{timing: longTiming, env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
			rules := x.many(t, 50, 13*hour)
			x.pass(t, 12*hour+1)
			x.d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookLookFree {
					return errCrash
				}
				return nil
			})
			x.pass(t, 13*hour+2, 13*hour+3)
			if n := len(x.d.lookTries); n != 50 {
				t.Fatalf("%d groups stand back, want 50", n)
			}
			x.d.withHook(nil)
			x.d.o.Budget = time.Minute // so that only the number of groups counts
			x.pass(t, 13*hour+4, 13*hour+5, 13*hour+6)
			if got := x.again(t, rules); slices.Min(got) != 1 || slices.Max(got) != 1 {
				t.Errorf("after three passes the rules were told again %v times, want each once", got)
			}
		})
	}
}

// TestLookRetryInTime: a look that failed is tried again only while the pass has time for looks.
func TestLookRetryInTime(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := newSilEnv(t, c, silOptions{timing: longTiming, env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
			rules := x.many(t, 2, 13*hour)
			x.pass(t, 12*hour+1)
			keys := x.keys(rules)
			tried := map[string]int{}
			broken := func(_ context.Context, p hookPoint, key string) error {
				if p == hookLookFree {
					tried[key]++
					return errCrash
				}
				return nil
			}
			hash := func(key string) [32]byte {
				var h [32]byte
				b, err := hex.DecodeString(x.q("SELECT encode(group_hash, 'hex') FROM notify_groups WHERE org_id = $1 AND group_key = $2", uuid.UUID(x.org), key))
				if err != nil || copy(h[:], b) != len(h) {
					t.Fatalf("the hash of %s: %v", key, err)
				}
				return h
			}
			x.d.lookTries[groupRef{x.org, hash(keys[0])}] = 1 // it failed before
			x.d.o.Budget = time.Second
			slow := true
			x.d.withHook(func(ctx context.Context, p hookPoint, key string) error {
				if p == hookLookFree && key == keys[1] && slow {
					time.Sleep(250 * time.Millisecond) // more than the fifth that looks have
					return nil
				}
				return broken(ctx, p, key)
			})
			x.pass(t, 13*hour+2)
			if tried[keys[0]] != 0 {
				t.Errorf("the failed look was tried again after the time for looks was over")
			}
			slow = false
			x.pass(t, 13*hour+3)
			if tried[keys[0]] != 1 {
				t.Errorf("the failed look was tried %d times in the next pass, want once", tried[keys[0]])
			}
		})
	}
}
