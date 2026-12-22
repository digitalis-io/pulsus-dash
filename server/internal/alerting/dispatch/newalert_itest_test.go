//go:build itest

package dispatch

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The new alerts' itests (#783): rules join a group that already fires, through the dispatcher and a
// real delivery worker, read back at webhook receivers. The dispatcher's clock stays within an hour of
// the database's, whose clock dates the history.

// newTree groups by team: group wait 5 s, interval 1 min, repeat 2 min.
const newTree = `{"groupBy":["team"],"groupWait":"5s","groupInterval":"1m","repeatInterval":"2m","routes":[]}`

// hookPost is one request's body: its title, message and which alert names are marked new.
type hookPost struct {
	title, message string
	marked         []string
}

// statusHook is a webhook receiver answering the status the test sets.
type statusHook struct {
	*httptest.Server
	mu    sync.Mutex
	code  int
	posts []hookPost
}

func newStatusHook(t *testing.T) *statusHook {
	t.Helper()
	h := &statusHook{code: http.StatusOK}
	h.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var b struct {
			Title, Message string
			Alerts         []struct {
				Labels map[string]string
				New    bool
			}
		}
		if err := json.Unmarshal(raw, &b); err != nil {
			t.Errorf("body %s: %v", raw, err)
		}
		p := hookPost{title: b.Title, message: b.Message}
		for _, a := range b.Alerts {
			if a.New {
				p.marked = append(p.marked, a.Labels["alertname"])
			}
		}
		h.mu.Lock()
		h.posts = append(h.posts, p)
		code := h.code
		h.mu.Unlock()
		w.WriteHeader(code)
	}))
	t.Cleanup(h.Close)
	return h
}

func (h *statusHook) answer(code int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.code = code
}

// take returns the requests since the last call.
func (h *statusHook) take() []hookPost {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := h.posts
	h.posts = nil
	return out
}

// nenv is an env whose default contact point cp-a posts to hook, without retries, and a dispatcher on
// newTree. f is the group's first deadline once a test fired at t0.
type nenv struct {
	*henv
	hook  *statusHook
	cp    uuid.UUID
	d     *Dispatcher
	w     *twriter
	t0, f time.Time
}

func newNenv(t *testing.T, c storetest.Cluster, tree string, sendResolved bool, opts ...func(*envOptions)) *nenv {
	t.Helper()
	e := newEnv(t, c, opts...)
	n := &nenv{henv: e, hook: newStatusHook(t)}
	n.cp = e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) {
		c.Hook.URL, c.Retries, c.NoSendResolved = n.hook.URL, 0, !sendResolved
	})
	n.start(t, tree)
	return n
}

// start makes the dispatcher and its leader, routes to tree and sets the times.
func (n *nenv) start(t *testing.T, tree string) {
	t.Helper()
	n.d, _ = n.dispatcher(t, tt)
	n.w = n.leader(t)
	n.t0 = n.clock.Now()
	n.f = n.t0.Add(5 * time.Second)
	n.route(t, n.d, n.w, n.org, tree)
}

// settle waits until every job is done.
func (n *nenv) settle(t *testing.T) {
	t.Helper()
	waitFor(t, 30*time.Second, "the jobs", func() bool {
		return n.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND status = 'pending'", uuid.UUID(n.org)) == 0
	})
}

// at runs a pass at the first deadline + d, waits for its deliveries and returns what the hook got.
func (n *nenv) at(t *testing.T, d time.Duration) []hookPost {
	t.Helper()
	n.passAt(t, n.d, n.w, n.f.Add(d))
	n.settle(t)
	return n.hook.take()
}

// expect fails unless got is one message of the title whose marked alerts are marked.
func expect(t *testing.T, step string, got []hookPost, title string, marked ...string) {
	t.Helper()
	if len(got) != 1 {
		t.Fatalf("%s: %d messages %+v, want one: %q", step, len(got), got, title)
	}
	if got[0].title != title || !slices.Equal(got[0].marked, marked) {
		t.Errorf("%s: %q with %q new, want %q with %q", step, got[0].title, got[0].marked, title, marked)
	}
}

func quietStep(t *testing.T, step string, got []hookPost) {
	t.Helper()
	if len(got) != 0 {
		t.Fatalf("%s: %+v, want no message", step, got)
	}
}

// first fires rule a at t0 and expects its message at the first deadline.
func (n *nenv) first(t *testing.T, a uuid.UUID, labels map[string]string, title string) {
	t.Helper()
	n.emitL(t, n.org, a, 1, "firing", n.t0, labels)
	n.passAt(t, n.d, n.w, n.t0)
	expect(t, "first", n.at(t, 0), title, "Disk full")
}

const (
	onlyDisk = "● Firing (1): Disk full"
	newAPI   = "● Firing (2): API errors (new) + 1 more"
	steady   = "● Firing (2): Disk full + 1 more"
)

func teamX() map[string]string { return map[string]string{"team": "x"} }

// TestNewRuleJoins (#783 acceptance 1, 2): the message that B's joining caused names B; the repeat and
// the resolve name what #776 names.
func TestNewRuleJoins(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			n := newNenv(t, c, newTree, true)
			a, b, x := n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), teamX()
			n.first(t, a, x, onlyDisk)
			n.emitL(t, n.org, b, 1, "firing", n.f.Add(10*time.Second), x)
			expect(t, "B joins", n.at(t, time.Minute), newAPI, "API errors")
			quietStep(t, "between", n.at(t, 2*time.Minute))
			expect(t, "repeat", n.at(t, 3*time.Minute), steady)
			n.emitL(t, n.org, a, 1, "resolved", n.f.Add(190*time.Second), x)
			n.emitL(t, n.org, b, 1, "resolved", n.f.Add(191*time.Second), x)
			expect(t, "resolved", n.at(t, 4*time.Minute), "✓ Resolved: Disk full + 1 more")
		})
	}
}

// TestNewAfterFailedSend (#783 acceptance 3): the message that should have said that B is new failed, so
// the next one that is delivered says it, though it is a repeat; the one after does not.
func TestNewAfterFailedSend(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			n := newNenv(t, c, newTree, true)
			a, b, x := n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), teamX()
			n.first(t, a, x, onlyDisk)
			n.emitL(t, n.org, b, 1, "firing", n.f.Add(10*time.Second), x)
			n.hook.answer(http.StatusBadRequest)
			expect(t, "refused", n.at(t, time.Minute), newAPI, "API errors")
			n.hook.answer(http.StatusOK)
			expect(t, "repeat", n.at(t, 3*time.Minute), newAPI, "API errors")
			expect(t, "second repeat", n.at(t, 5*time.Minute), steady)
		})
	}
}

// TestNewPerIntegration (#783): B's message fails on one of two webhooks; at the repeat B is new there
// only.
func TestNewPerIntegration(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			second := newStatusHook(t)
			n := newNenv(t, c, newTree, true)
			n.addHook(t, n.org, n.cp, "hook2", second.URL)
			a, b, x := n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), teamX()
			n.first(t, a, x, onlyDisk)
			expect(t, "second hook, first", second.take(), onlyDisk, "Disk full")
			n.emitL(t, n.org, b, 1, "firing", n.f.Add(10*time.Second), x)
			second.answer(http.StatusBadRequest)
			expect(t, "B joins", n.at(t, time.Minute), newAPI, "API errors")
			expect(t, "second hook, refused", second.take(), newAPI, "API errors")
			second.answer(http.StatusOK)
			expect(t, "repeat", n.at(t, 3*time.Minute), steady)
			expect(t, "second hook, repeat", second.take(), newAPI, "API errors")
		})
	}
}

// TestNewAfterFailover (#783): the answer is in Postgres: after a new dispatcher, leader and worker A and
// B are known, and C, which then joins, is new.
func TestNewAfterFailover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			n := newNenv(t, c, newTree, true, noWorker)
			_, stop := n.startWorker(t, nil)
			a, b, z, x := n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), n.ruleT(t, n.org, "c", "Pod restarts"), teamX()
			n.emitL(t, n.org, a, 1, "firing", n.t0, x)
			n.emitL(t, n.org, b, 1, "firing", n.t0.Add(time.Second), x)
			n.passAt(t, n.d, n.w, n.t0.Add(time.Second))
			expect(t, "first", n.at(t, 0), steady, "Disk full", "API errors")
			stop()
			n.d, _ = n.dispatcher(t, tt)
			n.w = n.leader(t)
			n.startWorker(t, nil)
			expect(t, "repeat", n.at(t, 2*time.Minute), steady)
			n.emitL(t, n.org, z, 1, "firing", n.f.Add(130*time.Second), x)
			expect(t, "C joins", n.at(t, 3*time.Minute), "● Firing (3): Pod restarts (new) + 2 more", "Pod restarts")
		})
	}
}

// TestNewRefireAndState (#783 §4.1): B resolved and fired again within one interval is a new run, so new;
// B's change to NoData, and to NoData and back within one interval, is the same run, so known, also when
// the contact point sends no resolved alerts.
func TestNewRefireAndState(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, resolved := range []bool{true, false} {
			t.Run(c.Name+map[bool]string{true: "/send-resolved", false: "/no send-resolved"}[resolved], func(t *testing.T) {
				n := newNenv(t, c, newTree, resolved)
				a, b, x := n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), teamX()
				n.first(t, a, x, onlyDisk)
				emit := func(to string, s int) { n.emitL(t, n.org, b, 1, to, n.f.Add(time.Duration(s)*time.Second), x) }
				emit("firing", 10)
				expect(t, "B joins", n.at(t, time.Minute), newAPI, "API errors")
				emit("resolved", 70)
				emit("firing", 80)
				expect(t, "B again", n.at(t, 2*time.Minute), newAPI, "API errors")
				emit("nodata", 130)
				expect(t, "NoData", n.at(t, 3*time.Minute), steady)
				emit("firing", 190)
				expect(t, "firing again", n.at(t, 4*time.Minute), steady)
				emit("nodata", 250)
				emit("firing", 260)
				expect(t, "NoData and back", n.at(t, 5*time.Minute), steady)
			})
		}
	}
}

// TestNewPausedAndInhibited (#783 §4.1): (a) a paused rule's alert is never marked and is known once it
// resumes; (b) an alert inhibited before its first message is new when it becomes visible; (c) one that
// was sent before it was inhibited is not.
func TestNewPausedAndInhibited(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name+"/paused", func(t *testing.T) {
			n := newNenv(t, c, newTree, true)
			a, b, x := n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), teamX()
			n.first(t, a, x, onlyDisk)
			p := n.f.Add(10 * time.Second)
			n.pauseAt(t, a, p)
			n.emitL(t, n.org, a, 1, "paused", p, x)
			n.emitL(t, n.org, b, 1, "firing", n.f.Add(20*time.Second), x)
			expect(t, "B joins", n.at(t, time.Minute), newAPI, "API errors")
			r := n.f.Add(70 * time.Second)
			n.resumeAt(t, a, r)
			n.emitL(t, n.org, a, 1, "firing", r, x)
			n.settleAt(t, a, r)
			expect(t, "repeat", n.at(t, 3*time.Minute), steady)
		})
		// The source S, critical in cluster a, goes to a contact point of its own and inhibits the
		// warnings of its cluster: B's, not A's.
		const tree = `{"groupBy":["team"],"groupWait":"5s","groupInterval":"1m","repeatInterval":"2m","routes":[` +
			`{"name":"crit","matchers":[{"name":"severity","op":"=","value":"critical"}],"receiver":"cp-s"}],"inhibitRules":[` + inhR1 + `]}`
		crit := map[string]string{"team": "s", "severity": "critical", "cluster": "a"}
		la := map[string]string{"team": "x", "severity": "warning", "cluster": "z"}
		lb := map[string]string{"team": "x", "severity": "warning", "cluster": "a"}
		setup := func(t *testing.T) (*nenv, uuid.UUID, uuid.UUID, uuid.UUID) {
			t.Helper()
			n := &nenv{henv: newEnv(t, c), hook: newStatusHook(t)}
			n.henv.cp(t, n.org, "cp-s", false)
			n.cp = n.henv.cp(t, n.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL, c.Retries = n.hook.URL, 0 })
			n.start(t, tree)
			return n, n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), n.ruleT(t, n.org, "s", "Cluster down")
		}
		t.Run(c.Name+"/inhibited first", func(t *testing.T) {
			n, a, b, s := setup(t)
			n.first(t, a, la, onlyDisk+" · warning")
			n.emitL(t, n.org, s, 1, "firing", n.f.Add(5*time.Second), crit)
			n.emitL(t, n.org, b, 1, "firing", n.f.Add(10*time.Second), lb)
			quietStep(t, "inhibited", n.at(t, time.Minute))
			n.emitL(t, n.org, s, 1, "resolved", n.f.Add(70*time.Second), crit)
			expect(t, "visible", n.at(t, 2*time.Minute), newAPI+" · warning", "API errors")
		})
		t.Run(c.Name+"/inhibited after", func(t *testing.T) {
			n, a, b, s := setup(t)
			n.emitL(t, n.org, a, 1, "firing", n.t0, la)
			n.emitL(t, n.org, b, 1, "firing", n.t0.Add(time.Second), lb)
			n.passAt(t, n.d, n.w, n.t0.Add(time.Second))
			expect(t, "first", n.at(t, 0), steady+" · warning", "Disk full", "API errors")
			n.emitL(t, n.org, s, 1, "firing", n.f.Add(10*time.Second), crit)
			quietStep(t, "inhibited", n.at(t, time.Minute))
			expect(t, "repeat without B", n.at(t, 2*time.Minute), onlyDisk+" · warning")
			n.emitL(t, n.org, s, 1, "resolved", n.f.Add(130*time.Second), crit)
			quietStep(t, "between", n.at(t, 3*time.Minute))
			expect(t, "visible", n.at(t, 4*time.Minute), steady+" · warning")
		})
	}
}

// TestNewAfterRegroup (#783 §4.1): a policy change moves A and B into a group where C already fires: the
// integration knows all three, so none is new though the group is. (Only a change of the receiver
// reference moves open alerts; here the default and cp-a are the same contact point.)
func TestNewAfterRegroup(t *testing.T) {
	const timings = `"groupWait":"5s","groupInterval":"1m","repeatInterval":"2m"`
	const before = `{"groupBy":["team"],` + timings + `,"routes":[{"name":"y","matchers":[{"name":"team","op":"=","value":"y"}],` +
		`"groupBy":["dc"],"receiver":"cp-a"}]}`
	const after = `{"groupBy":["dc"],"receiver":"cp-a",` + timings + `,"routes":[]}`
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			n := newNenv(t, c, before, true)
			a, b, z := n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), n.ruleT(t, n.org, "c", "Pod restarts")
			x, y := map[string]string{"team": "x", "dc": "1"}, map[string]string{"team": "y", "dc": "1"}
			n.emitL(t, n.org, z, 1, "firing", n.t0, y)
			n.emitL(t, n.org, a, 1, "firing", n.t0.Add(time.Second), x)
			n.emitL(t, n.org, b, 1, "firing", n.t0.Add(2*time.Second), x)
			n.passAt(t, n.d, n.w, n.t0.Add(2*time.Second))
			got := n.at(t, 2*time.Second)
			slices.SortFunc(got, func(a, b hookPost) int { return strings.Compare(a.title, b.title) })
			if len(got) != 2 {
				t.Fatalf("first: %+v, want a message of each group", got)
			}
			expect(t, "C's group", got[:1], "● Firing (1): Pod restarts", "Pod restarts")
			expect(t, "A and B", got[1:], steady, "Disk full", "API errors")
			n.clock.Set(n.f.Add(10 * time.Second))
			n.route(t, n.d, n.w, n.org, after)
			n.settle(t)
			n.hook.take()
			expect(t, "one group", n.at(t, time.Minute), "● Firing (3): Pod restarts + 2 more")
		})
	}
}

// TestNewInDigest (#783 §4.1): B's message and a repeat are coalesced by a rate limit: both members of the
// digest name B as new, for nothing had been delivered before it; the next message does not.
func TestNewInDigest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			n := newNenv(t, c, newTree, true)
			n.limit(t, n.cp, 1, 3600)
			n.activate(t)
			a, b, x := n.ruleT(t, n.org, "a", "Disk full"), n.ruleT(t, n.org, "b", "API errors"), teamX()
			n.first(t, a, x, onlyDisk)
			n.emitL(t, n.org, b, 1, "firing", n.f.Add(10*time.Second), x)
			quietStep(t, "B joins", n.at(t, time.Minute))
			quietStep(t, "repeat", n.at(t, 3*time.Minute))
			if k := n.coalesced(t, n.org, "rate_limit"); k != 2 {
				t.Fatalf("%d messages coalesced, want 2", k)
			}
			// Without the limit the digest is due at once, and nothing waits for a token.
			storetest.Exec(t, n.tdb.SuperURL, "UPDATE contact_points SET delivery = delivery - 'rateLimit' WHERE id = $1", n.cp)
			got := n.at(t, 3*time.Minute+10*time.Second)
			if len(got) != 1 {
				t.Fatalf("digest: %+v, want one message", got)
			}
			for _, want := range []string{"[1/2] " + newAPI, "[2/2] " + newAPI} {
				if !strings.Contains(got[0].message, want+"\n") {
					t.Errorf("the digest lacks %q:\n%s", want, got[0].message)
				}
			}
			if !slices.Equal(got[0].marked, []string{"API errors", "API errors"}) {
				t.Errorf("digest: %q new, want API errors in each member", got[0].marked)
			}
			expect(t, "next repeat", n.at(t, 5*time.Minute), steady)
		})
	}
}
