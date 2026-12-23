//go:build itest

package dispatch

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// A refused digest's short form (#806) from the dispatcher to the receiver. Each test counts requests, tokens and unfinished jobs.

// shortEnv is a contact point of one message a minute whose receiver refuses each full digest with code, unless answer says
// otherwise (0: accepted), and the rules g-0 to g-2, whose three groups were collected in a digest that was refused.
type shortEnv struct {
	*henv
	h     *orderHook
	d     *Dispatcher
	w     *twriter
	rules []uuid.UUID
	names map[uuid.UUID]string
	t0    time.Time
}

func newShortEnv(t *testing.T, c storetest.Cluster, code int, answer func(i int, body string) int) *shortEnv {
	t.Helper()
	e := &shortEnv{henv: newEnv(t, c), names: map[uuid.UUID]string{}}
	e.h = newAnsweringHook(t, func(i int, body string) reply {
		if strings.Contains(body, `"title":"Digest: 3 notifications"`) {
			return reply{code: code}
		}
		return reply{code: answer(i, body)}
	})
	cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = e.h.URL })
	e.limit(t, cp, 1, 60)
	e.activate(t)
	e.rules = e.henv.rules(t, e.org, "g", 4)
	for i, r := range e.rules {
		e.names[r] = "g" + string(rune('0'+i))
	}
	e.d, _ = e.limitDispatcher(t, nil, 0)
	e.w = e.leader(t)
	e.t0 = e.clock.Now()
	e.alerts(t, e.rules[3], e.t0, "SEV2", "Z")
	e.at(t, 0, func() bool { return e.plainJobs(t, e.org) == 1 })
	e.h.wait(t, 1, 15*time.Second, "the first page")
	e.unfinished(t, 0)
	return e
}

// at passes the dispatcher secs after the start until cond.
func (e *shortEnv) at(t *testing.T, secs int, cond func() bool) {
	t.Helper()
	e.passesAt(t, e.d, e.w, e.t0.Add(time.Duration(secs)*time.Second+tt.GroupWait), cond)
}

// digest collects names of each of the three groups and flushes the digest, which is refused; the short form waits for a token.
func (e *shortEnv) digest(t *testing.T, names ...string) {
	t.Helper()
	for _, r := range e.rules[:3] {
		e.alerts(t, r, e.t0.Add(5*time.Second), "SEV2", names...)
	}
	e.at(t, 5, func() bool { return e.coalesced(t, e.org, "rate_limit") == 3 })
	e.at(t, 60, func() bool { return e.digestJobs(t, e.org) == 1 })
	e.refill(t)
	e.h.wait(t, 2, 15*time.Second, "the digest")
	waitFor(t, 15*time.Second, "the short form waits for a token", func() bool {
		return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND claim_expires_at IS NULL AND last_error = 'waiting for a send token'", uuid.UUID(e.org)) == 1
	})
}

// said lists each request as its title and alerts: "Digest: 2 notifications (short): g1 A".
func (e *shortEnv) said(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, p := range e.h.all() {
		var b struct {
			Title  string
			Alerts []struct {
				Status string
				Labels map[string]string
			}
		}
		if err := json.Unmarshal(p.body, &b); err != nil {
			t.Fatal(err)
		}
		var as []string
		for _, a := range b.Alerts {
			as = append(as, a.Status+" "+a.Labels["alertname"])
		}
		slices.Sort(as)
		out = append(out, b.Title+" | "+strings.Join(as, ", "))
	}
	return out
}

// counts are the contact point's messages of the week, "2 sent 1 failed" (#765).
func (e *shortEnv) counts() string {
	return e.q("SELECT sum(sent) || ' sent ' || sum(failed) || ' failed' FROM notification_hour_counts WHERE org_id = $1", uuid.UUID(e.org))
}

// TestDigestShort (acceptance): a receiver refuses a digest for its size, or for one value in it: every group is told once
// more, in one message. A second refusal is the end.
func TestDigestShort(t *testing.T) {
	const last = "Digest: 3 notifications (short) | firing Rule g-0, firing Rule g-1, firing Rule g-2"
	for _, c := range storetest.Clusters(t) {
		for _, tc := range []struct {
			name         string
			code, second int
			counts       string
		}{
			{"size", http.StatusRequestEntityTooLarge, 0, "2 sent 1 failed"},
			{"value", http.StatusBadRequest, 0, "2 sent 1 failed"},
			{"refused-again", http.StatusRequestEntityTooLarge, http.StatusRequestEntityTooLarge, "1 sent 2 failed"},
		} {
			t.Run(c.Name+"/"+tc.name, func(t *testing.T) {
				e := newShortEnv(t, c, tc.code, func(i int, _ string) int {
					if i == 0 {
						return 0
					}
					return tc.second
				})
				e.digest(t, "A")
				e.refill(t)
				e.h.wait(t, 3, 15*time.Second, "the short form")
				e.unfinished(t, 0)
				time.Sleep(time.Second)
				if got := e.said(t); len(got) != 3 || got[2] != last {
					t.Errorf("requests %q, want 3, the last %q", got, last)
				}
				if got := e.counts(); got != tc.counts {
					t.Errorf("counts %q, want %q", got, tc.counts)
				}
				if n := e.openDigests(t); n != 0 {
					t.Errorf("%d digests left", n)
				}
			})
		}
	}
}

// TestDigestShortMail: a relay refuses the digest with 552; the short form is mailed.
func TestDigestShortMail(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain, On: func(conn int, at string) notifytest.SMTPStep {
				if conn == 1 && at == "DOT" {
					return notifytest.SMTPStep{Reply: "552 5.3.4 too big"}
				}
				return notifytest.SMTPStep{}
			}})
			e.digestMail(t, srv, 3600)
			e.activate(t)
			rs := e.rules(t, e.org, "g", 3)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			for _, r := range rs {
				e.alerts(t, r, t0, "SEV4", "A")
			}
			e.passesAt(t, d, w, t0.Add(tt.GroupWait), func() bool { return e.coalesced(t, e.org, "schedule") == 3 })
			e.passesAt(t, d, w, t0.Add(time.Hour+tt.GroupWait), func() bool { return e.digestJobs(t, e.org) == 1 })
			srv.WaitData(t, 2, 20*time.Second)
			e.unfinished(t, 0)
			if n := len(srv.Data()); n != 2 {
				t.Errorf("%d mails, want 2", n)
			}
			if s := string(srv.Data()[1]); !strings.Contains(s, "Subject: Digest: 3 notifications (short)") {
				t.Errorf("the second mail is not the short form: %.600s", s)
			}
		})
	}
}

// TestDigestShortLowLimit: the short form takes one token, so a page behind it waits for one at most.
func TestDigestShortLowLimit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newShortEnv(t, c, http.StatusRequestEntityTooLarge, func(int, string) int { return 0 })
			e.digest(t, "A")
			e.alerts(t, e.rules[3], e.t0.Add(130*time.Second), "SEV1", "Y")
			e.at(t, 130, func() bool { return e.plainJobs(t, e.org) >= 3 }) // the first page, the short form, this page
			for n := 3; n <= 4; n++ {
				e.refill(t)
				e.h.wait(t, n, 15*time.Second, "one message for a token")
				e.unfinished(t, 4-n)
				time.Sleep(500 * time.Millisecond)
				if got := len(e.h.all()); got != n {
					t.Fatalf("%d requests after %d tokens, want %d", got, n, n)
				}
			}
			if got := e.said(t); !strings.Contains(strings.Join(got[2:], "; "), "Rule g-3") {
				t.Errorf("the page isn't among the last two messages: %q", got)
			}
		})
	}
}

// TestDigestShortPaused (code review r1 #1): a group with newer news leaves the short form, and then its rule is paused: the
// others don't wait for the resume.
func TestDigestShortPaused(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newShortEnv(t, c, http.StatusRequestEntityTooLarge, func(int, string) int { return 0 })
			e.digest(t, "A")
			e.alerts(t, e.rules[0], e.t0.Add(130*time.Second), "SEV2", "-A")
			e.at(t, 130, func() bool {
				return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND payload->'digest' IS NULL", uuid.UUID(e.org)) == 2
			})
			e.pauseAt(t, e.rules[0], e.t0.Add(140*time.Second))
			waitFor(t, 20*time.Second, "the short form of the other two", func() bool {
				e.refill(t)
				time.Sleep(200 * time.Millisecond)
				return slices.Contains(e.said(t), "Digest: 2 notifications (short) | firing Rule g-1, firing Rule g-2")
			})
		})
	}
}

// TestDigestShortOrder (T16-015): an alert ends while the short form waits for its token. "It fires" is never the last word,
// whether the end was told in a single message, in a digest, in one with more alerts than a text names, or still waits. The other
// groups are told, and without news all of them are.
func TestDigestShortOrder(t *testing.T) {
	const others = "Digest: 2 notifications (short) | firing Rule g-1, firing Rule g-2"
	single := func(t *testing.T, e *shortEnv, names ...string) {
		e.alerts(t, e.rules[0], e.t0.Add(130*time.Second), "SEV2", names...)
		e.at(t, 130, func() bool {
			return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND payload->'digest' IS NULL", uuid.UUID(e.org)) == 2
		})
	}
	for _, c := range storetest.Clusters(t) {
		for _, tc := range []struct {
			name  string
			first []string
			news  func(t *testing.T, e *shortEnv)
			want  string
		}{
			{"single", []string{"A"}, func(t *testing.T, e *shortEnv) { single(t, e, "-A") }, others},
			{"many", []string{"A"}, func(t *testing.T, e *shortEnv) {
				single(t, e, "-A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L")
			}, others},
			{"digest", []string{"A"}, func(t *testing.T, e *shortEnv) {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE notify_rate_buckets SET sent_at = ARRAY[$2::timestamptz] WHERE org_id = $1 AND bucket LIKE 'a:%'",
					uuid.UUID(e.org), e.t0.Add(130*time.Second))
				e.alerts(t, e.rules[0], e.t0.Add(130*time.Second), "SEV2", "-A")
				e.at(t, 130, func() bool { return e.coalesced(t, e.org, "rate_limit") == 4 })
				e.at(t, 260, func() bool { return e.digestJobs(t, e.org) == 2 })
			}, others},
			{"no-news", []string{"A", "B"}, func(*testing.T, *shortEnv) {}, "Digest: 3 notifications (short) | " +
				"firing Rule g-0, firing Rule g-0, firing Rule g-1, firing Rule g-1, firing Rule g-2, firing Rule g-2"},
		} {
			t.Run(c.Name+"/"+tc.name, func(t *testing.T) {
				e := newShortEnv(t, c, http.StatusRequestEntityTooLarge, func(int, string) int { return 0 })
				e.digest(t, tc.first...)
				tc.news(t, e)
				e.drain(t)
				got := e.said(t)
				if !slices.Contains(got, tc.want) {
					t.Errorf("requests %q, want %q among them", got, tc.want)
				}
				// The history lists what the message that was delivered had, not what an earlier body of it had.
				g0 := 0
				if tc.name == "no-news" {
					g0 = len(tc.first)
				}
				const listed = `SELECT count(*) FROM alert_notifications n JOIN delivery_jobs j ON j.org_id = n.org_id AND j.id = n.job_id
					JOIN notification_job_log l ON l.org_id = n.org_id AND l.job_id = n.job_id AND l.outcome = 'delivered'
					WHERE n.org_id = $1 AND j.payload#>>'{digest,short}' IS NOT NULL AND (n.rule_id = $2) = $3`
				if n, rest := e.n(t, listed, uuid.UUID(e.org), e.rules[0], true), e.n(t, listed, uuid.UUID(e.org), e.rules[0], false); n != g0 || rest != 2*len(tc.first) {
					t.Errorf("the history lists %d alerts of g-0 and %d others under the short form, want %d and %d", n, rest, g0, 2*len(tc.first))
				}
				// Whatever the order of the last two, rule g-0's "fires" isn't told after its end.
				ended := false
				for _, s := range got[1:] {
					if ended && strings.Contains(s, "(short)") && strings.Contains(s, "firing Rule g-0") {
						t.Errorf("an old \"A fires\" came last: %q", got)
					}
					ended = ended || strings.Contains(s, "resolved Rule g-0")
				}
			})
		}
	}
}
