//go:build itest

package dispatch

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The order of a group's messages (#772) from the dispatcher to the receivers, with a real worker. The
// dispatcher's clock is the test's; the worker's waits are real.

// reply is how an orderHook answers one request: its status (0: 200), Retry-After in seconds (0: none) and
// how long it takes.
type reply struct {
	code, retryAfter int
	delay            time.Duration
}

// orderHook is an HTTP receiver that records what it is sent.
type orderHook struct {
	*httptest.Server
	mu    sync.Mutex
	posts []orderPost
}

type orderPost struct {
	body     []byte
	at, done time.Time
}

// newOrderHook is an orderHook whose i-th answer is replies[i], and 200 after them.
func newOrderHook(t *testing.T, replies ...reply) *orderHook {
	t.Helper()
	return newAnsweringHook(t, func(i int, _ string) reply {
		if i < len(replies) {
			return replies[i]
		}
		return reply{}
	})
}

// newAnsweringHook is an orderHook that answers request i (from 0) by answer.
func newAnsweringHook(t *testing.T, answer func(i int, body string) reply) *orderHook {
	t.Helper()
	h := &orderHook{}
	h.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		h.mu.Lock()
		i := len(h.posts)
		h.posts = append(h.posts, orderPost{body: raw, at: time.Now()})
		h.mu.Unlock()
		a := answer(i, string(raw))
		time.Sleep(a.delay)
		if a.retryAfter > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(a.retryAfter))
		}
		h.mu.Lock()
		h.posts[i].done = time.Now()
		h.mu.Unlock()
		if a.code != 0 {
			w.WriteHeader(a.code)
		}
	}))
	t.Cleanup(h.Close)
	return h
}

func (h *orderHook) all() []orderPost {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]orderPost(nil), h.posts...)
}

// wait waits up to within for n requests and returns them.
func (h *orderHook) wait(t *testing.T, n int, within time.Duration, what string) []orderPost {
	t.Helper()
	end := time.Now().Add(within)
	for len(h.all()) < n {
		if time.Now().After(end) {
			t.Fatalf("%s: %d requests after %v, want %d", what, len(h.all()), within, n)
		}
		time.Sleep(20 * time.Millisecond)
	}
	return h.all()
}

// kindsOf says of each message whether its text is that of a firing or of a resolved one, in any kind.
func kindsOf(bodies [][]byte) string {
	out := make([]string, 0, len(bodies))
	for _, b := range bodies {
		switch s := string(b); {
		case strings.Contains(s, "Resolved"):
			out = append(out, "resolved")
		case strings.Contains(s, "Firing"):
			out = append(out, "firing")
		default:
			out = append(out, "?")
		}
	}
	return strings.Join(out, ",")
}

func bodies(ps []orderPost) [][]byte {
	out := make([][]byte, 0, len(ps))
	for _, p := range ps {
		out = append(out, p.body)
	}
	return out
}

// webhookSays lists a webhook body's alerts by fingerprint: "+" new, "-" resolved.
func webhookSays(t *testing.T, raw []byte, names map[string]string) string {
	t.Helper()
	var b struct {
		Alerts []struct {
			Status, Fingerprint string
			New                 bool
		}
	}
	if err := json.Unmarshal(raw, &b); err != nil {
		t.Fatalf("%v: %s", err, raw)
	}
	out := make([]string, 0, len(b.Alerts))
	for _, a := range b.Alerts {
		s := names[a.Fingerprint]
		if a.Status != "firing" {
			s = "-" + s
		}
		if a.New {
			s += "+"
		}
		out = append(out, s)
	}
	return strings.Join(out, " ")
}

// TestGroupOrderIntegrations (#772): a rule fires and resolves on a contact point with two webhooks, Slack,
// Teams and email, and the first webhook asks for 15 s at first. Its resolved message waits and every message
// arrives in order; the other integrations have both before its retry. Each integration has a lane.
func TestGroupOrderIntegrations(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			slow := newOrderHook(t, reply{code: http.StatusServiceUnavailable, retryAfter: 15})
			hook, chat, team := newOrderHook(t), newOrderHook(t), newOrderHook(t)
			mail := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			url := func(uid, kind, u string) map[string]any {
				return map[string]any{"uid": uid, "kind": kind, "settings": map[string]any{"url": map[string]string{"value": u}}}
			}
			e.pdCreate(t, e.pdContacts(), "all", true, nil, url("w1", "webhook", slow.URL), url("w2", "webhook", hook.URL),
				url("s", "slack", chat.URL+"/services/T000/B000/x"), url("t", "teams", team.URL+"/workflows/x"),
				map[string]any{"uid": "m", "kind": "email", "settings": map[string]any{"host": "127.0.0.1", "port": int(mail.Port), "security": "none",
					"from": "alerts@example.test", "to": []any{"ops@example.test"}}})
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			slow.wait(t, 1, 15*time.Second, "the slow webhook's first request")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			for name, h := range map[string]*orderHook{"webhook": hook, "slack": chat, "teams": team} {
				if got := kindsOf(bodies(h.wait(t, 2, 10*time.Second, name))); got != "firing,resolved" {
					t.Errorf("%s got %s, want firing,resolved", name, got)
				}
			}
			if got := kindsOf(mail.WaitData(t, 2, 10*time.Second)); got != "firing,resolved" {
				t.Errorf("email got %s, want firing,resolved", got)
			}
			if n := len(slow.all()); n != 1 {
				t.Errorf("the slow webhook got %d requests before its retry, want 1", n)
			}
			ps := slow.wait(t, 3, 40*time.Second, "the slow webhook's retry and its resolved message")
			e.settle(t)
			if got := kindsOf(bodies(slow.all())); got != "firing,firing,resolved" {
				t.Errorf("the slow webhook got %s, want firing,firing,resolved", got)
			}
			if ps[2].at.Before(ps[1].done) {
				t.Error("the resolved message started before the firing one was answered")
			}
			if n := e.n(t, "SELECT count(DISTINCT order_key) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); n != 5 {
				t.Errorf("%d lanes, want one an integration", n)
			}
		})
	}
}

// TestGroupOrderAcrossLineages (#772 §1): a group resolves, its resolved message is retried, and it fires again
// meanwhile. The new firing message, of another lineage, waits for the resolved one.
func TestGroupOrderAcrossLineages(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			busy := reply{code: http.StatusServiceUnavailable, retryAfter: 3}
			h := newOrderHook(t, reply{}, busy, busy)
			e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			h.wait(t, 1, 15*time.Second, "the firing message")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			h.wait(t, 2, 15*time.Second, "the resolved message")
			e.fireLegacy(t, d, w, r, t0.Add(10*time.Second))
			if n := e.n(t, "SELECT count(DISTINCT payload->>'thread') FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); n != 2 {
				t.Fatalf("%d lineages, want 2", n)
			}
			h.wait(t, 5, 40*time.Second, "every message")
			e.settle(t)
			if got := kindsOf(bodies(h.all())); got != "firing,resolved,resolved,resolved,firing" {
				t.Errorf("the receiver got %s, want firing,resolved,resolved,resolved,firing", got)
			}
		})
	}
}

// orderTree groups by team: group wait 1 s, interval 1 min.
const orderTree = `{"groupBy":["team"],"groupWait":"1s","groupInterval":"1m","repeatInterval":"1h","routes":[]}`

// TestGroupOrderPausedRule (#772 §4.3, a pause): "X fires, Y1 ended" is being retried when X is paused, so it
// is held. Y2's page does not wait for the resume: it passes, and tells Y1's end. After the resume the held
// message is skipped.
func TestGroupOrderPausedRule(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := newOrderHook(t, reply{}, reply{code: http.StatusServiceUnavailable, retryAfter: 5})
			e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			x, y := e.ruleT(t, e.org, "x", "X"), e.ruleT(t, e.org, "y", "Y")
			names := map[string]string{fp(x, 1): "X", fp(y, 1): "Y1", fp(y, 2): "Y2"}
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0, team := e.clock.Now(), map[string]string{"team": "a"}
			e.route(t, d, w, e.org, orderTree)
			at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
			e.emitL(t, e.org, y, 1, "firing", t0, team)
			e.passTimes(t, d, w, t0, 0, time.Second)
			h.wait(t, 1, 15*time.Second, "Y1's page")
			e.settle(t)
			e.emitL(t, e.org, x, 1, "firing", at(10), team)
			e.emitL(t, e.org, y, 1, "resolved", at(20), team)
			e.passAt(t, d, w, at(61))
			ps := h.wait(t, 2, 15*time.Second, "X fires, Y1 ended")
			if got := webhookSays(t, ps[1].body, names); got != "X+ -Y1" {
				t.Fatalf("message 1 says %q", got)
			}
			e.pauseAt(t, x, at(70))
			e.emitL(t, e.org, x, 1, "paused", at(70), team)
			e.emitL(t, e.org, y, 2, "firing", at(80), team)
			e.passAt(t, d, w, at(121))
			ps = h.wait(t, 3, time.Minute, "Y2's page")
			got := strings.Fields(webhookSays(t, ps[2].body, names))
			if len(got) != 3 || got[2] != "-Y1" || !strings.Contains(strings.Join(got, " "), "Y2+") {
				t.Errorf("Y2's page says %q, want X and Y2 firing and Y1's end", got)
			}
			e.resumeAt(t, x, at(130))
			e.dueNow()
			e.settle(t)
			if n := len(h.all()); n != 3 {
				t.Errorf("%d requests, want 3: the held message is skipped", n)
			}
			if got := e.q(`SELECT string_agg(status || ':' || coalesce(last_error, ''), ' | ' ORDER BY order_seq) FROM delivery_jobs WHERE org_id = $1`,
				uuid.UUID(e.org)); got != "delivered: | expired:"+pdMsgSuperseded+" | delivered:" {
				t.Errorf("jobs %s", got)
			}
		})
	}
}

// TestGroupOrderNewMarks (#772 with #783): B joins while A's message is (i) being sent, (ii) parked. (i) The
// next message waits, so A is known and only B is new; (ii) it passes a message that told nothing: both are.
func TestGroupOrderNewMarks(t *testing.T) {
	for _, tc := range []struct {
		name  string
		first reply
		want  string
	}{{"being-sent", reply{delay: 3 * time.Second}, "A B+"}, {"parked", reply{code: http.StatusServiceUnavailable, retryAfter: 3600}, "A+ B+"}} {
		for _, c := range storetest.Clusters(t) {
			t.Run(tc.name+"/"+c.Name, func(t *testing.T) {
				e := newEnv(t, c)
				h := newOrderHook(t, tc.first)
				e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
				a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
				names := map[string]string{fp(a, 1): "A", fp(b, 1): "B"}
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0, team := e.clock.Now(), map[string]string{"team": "a"}
				e.route(t, d, w, e.org, orderTree)
				e.emitL(t, e.org, a, 1, "firing", t0, team)
				e.passTimes(t, d, w, t0, 0, time.Second)
				h.wait(t, 1, 15*time.Second, "A's message")
				if tc.first.code != 0 {
					waitCond(t, "A's message is parked", func() bool {
						return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND due_at > now() + interval '1 minute'", uuid.UUID(e.org)) == 1
					})
				}
				e.emitL(t, e.org, b, 1, "firing", t0.Add(10*time.Second), team)
				e.passAt(t, d, w, t0.Add(61*time.Second))
				ps := h.wait(t, 2, 20*time.Second, "B joins")
				if got := webhookSays(t, ps[1].body, names); got != tc.want {
					t.Errorf("the second message says %q, want %q (+ is new)", got, tc.want)
				}
			})
		}
	}
}

// TestGroupOrderFiringTaken (#772 code review r1 #1): A's page waits an hour at the receiver when B's passes
// it, so A's is skipped. Whatever became of A meanwhile, B's says it and says it truly: A still fires but is
// inhibited (listed, though the dispatcher leaves it out, and new to the receiver); its rule is paused too
// (listed as held, never new); it ended, or its rule was deleted (its end). Without resolved
// alerts an ended A is left out, an inhibited one is not. After the inhibition nothing more is due.
func TestGroupOrderFiringTaken(t *testing.T) {
	const tree = `{"groupBy":["team"],"groupWait":"1s","groupInterval":"1m","repeatInterval":"1h","routes":[` +
		`{"name":"crit","matchers":[{"name":"severity","op":"=","value":"critical"}],"receiver":"cp-s"}],"inhibitRules":[` + inhR1 + `]}`
	crit := map[string]string{"team": "s", "severity": "critical", "cluster": "a"}
	la, lb := map[string]string{"team": "x", "severity": "warning", "cluster": "a"}, map[string]string{"team": "x", "severity": "warning", "cluster": "z"}
	for _, tc := range []struct {
		name                       string
		inhibit, pause, noResolved bool
		end                        string // resolved, flagged or deleted; "" A goes on
		want                       string
	}{
		{name: "inhibited", inhibit: true, want: "A+ B+"},
		{name: "inhibited-paused", inhibit: true, pause: true, want: "A B+"},
		{name: "ended", end: "resolved", want: "B+ -A"},
		{name: "flagged", end: "flagged", want: "A+ B+"},
		{name: "deleted", end: "deleted", want: "B+ -A"},
		{name: "ended-no-resolved", end: "resolved", noResolved: true, want: "B+"},
		{name: "inhibited-no-resolved", inhibit: true, noResolved: true, want: "A+ B+"},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(tc.name+"/"+c.Name, func(t *testing.T) {
				e := newEnv(t, c)
				h := newOrderHook(t, reply{code: http.StatusServiceUnavailable, retryAfter: 3600})
				e.cp(t, e.org, "cp-s", false)
				e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL, c.NoSendResolved = h.URL, tc.noResolved })
				a, b, s := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B"), e.ruleT(t, e.org, "s", "S")
				names := map[string]string{fp(a, 1): "A", fp(b, 1): "B"}
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0 := e.clock.Now()
				e.route(t, d, w, e.org, tree)
				at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
				e.emitL(t, e.org, a, 1, "firing", t0, la)
				e.passTimes(t, d, w, t0, 0, time.Second)
				h.wait(t, 1, 15*time.Second, "A's page")
				waitCond(t, "A's page is parked", func() bool {
					return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND due_at > now() + interval '1 minute'", uuid.UUID(e.org)) == 1
				})
				if tc.inhibit {
					e.emitL(t, e.org, s, 1, "firing", at(5), crit)
				}
				if tc.pause {
					e.pauseAt(t, a, at(7))
					e.emitL(t, e.org, a, 1, "paused", at(7), la)
				}
				switch tc.end {
				case "resolved":
					e.emitL(t, e.org, a, 1, "resolved", at(8), la)
				case "flagged": // a flag of the evaluator ends nothing
					e.emit(t, e.org, a, 1, "firing", at(8), time.Time{}, "silenced")
				case "deleted":
					e.super.String("UPDATE alert_rules SET deleted_at = $2 WHERE id = $1 RETURNING 1", a, at(8))
				}
				e.emitL(t, e.org, b, 1, "firing", at(10), lb)
				e.passAt(t, d, w, at(61))
				ps := h.wait(t, 2, 20*time.Second, "B's page")
				if got := webhookSays(t, ps[1].body, names); got != tc.want {
					t.Fatalf("B's page says %q, want %q (+ is new)", got, tc.want)
				}
				// A was never told, so it may lead the title as any new alert; a held one never does.
				title := map[string]string{"A+ B+": "A + 1 more", "A B+": "B (new) + 1 more"}[tc.want]
				if !strings.Contains(string(ps[1].body), title) {
					t.Errorf("B's page has not %q in its title: %s", title, ps[1].body)
				}
				e.dueNow()
				e.settle(t)
				if tc.inhibit && !tc.pause {
					// The inhibition ends: A was told, so there is nothing to add; its end is told as usual.
					e.emitL(t, e.org, s, 1, "resolved", at(70), crit)
					e.passAt(t, d, w, at(121))
					e.settle(t)
					if n := len(h.all()); n != 2 {
						t.Errorf("%d requests after the inhibition, want 2", n)
					}
					e.emitL(t, e.org, a, 1, "resolved", at(130), la)
					e.passAt(t, d, w, at(181))
					e.settle(t)
					if ps := h.all(); !tc.noResolved && (len(ps) != 3 || webhookSays(t, ps[2].body, names) != "B -A") {
						t.Errorf("%d requests after A ended, want a third with its end", len(ps))
					}
				}
				if got := e.q(`SELECT status || ':' || coalesce(last_error, '') FROM delivery_jobs WHERE org_id = $1 AND payload->>'reason' = 'first'
					AND contact_point_id = (SELECT id FROM contact_points WHERE org_id = $1 AND uid = 'cp-a')`, uuid.UUID(e.org)); got != "expired:"+pdMsgSuperseded {
					t.Errorf("A's own page ended %q, want skipped", got)
				}
			})
		}
	}
}

// TestGroupOrderRefusedPage (#790): A's resolved message waits an hour at the receiver when B's page passes it
// and takes over A's end. The receiver refuses the two in one body, though it takes each alone. The group repeats
// every 4 h: B's page does not wait for that. It arrives after A's message, and B is new in it.
func TestGroupOrderRefusedPage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			names := map[string]string{fp(a, 1): "A", fp(b, 1): "B"}
			h := newAnsweringHook(t, func(i int, body string) reply {
				switch {
				case i == 1:
					return reply{code: http.StatusServiceUnavailable, retryAfter: 3600}
				case strings.Contains(body, fp(a, 1)) && strings.Contains(body, fp(b, 1)):
					return reply{code: http.StatusRequestEntityTooLarge}
				}
				return reply{}
			})
			e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0, team := e.clock.Now(), map[string]string{"team": "a"}
			at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
			e.route(t, d, w, e.org, strings.Replace(orderTree, `"repeatInterval":"1h"`, `"repeatInterval":"4h"`, 1))
			e.emitL(t, e.org, a, 1, "firing", t0, team)
			e.passTimes(t, d, w, t0, 0, time.Second)
			h.wait(t, 1, 15*time.Second, "A's page")
			e.settle(t)
			e.emitL(t, e.org, a, 1, "resolved", at(10), team)
			e.passAt(t, d, w, at(61))
			h.wait(t, 2, 15*time.Second, "A's end")
			waitCond(t, "A's end is parked", func() bool {
				return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND due_at > now() + interval '1 minute'", uuid.UUID(e.org)) == 1
			})
			e.emitL(t, e.org, b, 1, "firing", at(70), team)
			for s := 71; s <= 122; s += 17 {
				e.passAt(t, d, w, at(s))
			}
			ps := h.wait(t, 5, 30*time.Second, "B's page alone")
			e.settle(t)
			says := make([]string, 0, len(ps))
			for _, p := range h.all() {
				says = append(says, webhookSays(t, p.body, names))
			}
			if got := strings.Join(says, " | "); got != "A+ | -A | B+ -A | -A | B+" {
				t.Errorf("the receiver got %q, want A's end and B's page, each alone, after the refused one", got)
			}
			if got := e.q("SELECT string_agg(status, ' ' ORDER BY order_seq, created_at) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); got != "delivered delivered failed delivered" {
				t.Errorf("jobs %s", got)
			}
		})
	}
}
