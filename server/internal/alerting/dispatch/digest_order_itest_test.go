//go:build itest

package dispatch

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// A digest and a single message of one group keep their order (#789). Every test counts the messages that were
// delivered: a group that leaves a digest is one message, never more. A rule is one group, whose alerts are
// named here "A" to "Z" by series.

var busyHour = reply{code: http.StatusServiceUnavailable, retryAfter: 3600}

// alerts emits a transition of each named alert of the rule at at: "A" fires, "-A" ends.
func (e *henv) alerts(t *testing.T, rule uuid.UUID, at time.Time, severity string, names ...string) {
	t.Helper()
	for _, n := range names {
		name, ended := strings.CutPrefix(n, "-")
		to := "firing"
		if ended {
			to = "resolved"
		}
		lh := name[0] - 'A' + 1
		e.emitL(t, e.org, rule, lh, to, at, map[string]string{"series": name, "severity": severity})
	}
}

// told lists, for each delivered message in the order they were delivered, what it said: "g: B -A", a digest
// "digest g: B -A; h: A". rules names the rules.
func (e *henv) told(t *testing.T, rules map[uuid.UUID]string) []string {
	t.Helper()
	rows, err := e.super.Rows(`SELECT j.id::text, (j.digest_due_at IS NOT NULL)::text, n.rule_id::text, n.sent_as, get_byte(n.labels_hash, 7)::text
		FROM delivery_jobs j JOIN alert_notifications n ON n.org_id = j.org_id AND n.job_id = j.id
		WHERE j.org_id = $1 AND j.status = 'delivered' ORDER BY j.done_at, j.id, n.sent_as, n.labels_hash`, uuid.UUID(e.org))
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for i := 0; i < len(rows); {
		job, says := rows[i][0], map[string][]string{}
		digest := rows[i][1] == "true"
		for ; i < len(rows) && rows[i][0] == job; i++ {
			lh, _ := strconv.Atoi(rows[i][4])
			name := "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[lh-1 : lh]
			if rows[i][3] == "resolved" {
				name = "-" + name
			}
			g := rules[uuid.MustParse(rows[i][2])]
			says[g] = append(says[g], name)
		}
		var gs []string
		for g, ns := range says {
			gs = append(gs, g+": "+strings.Join(ns, " "))
		}
		slices.Sort(gs)
		s := strings.Join(gs, "; ")
		if digest {
			s = "digest " + s
		}
		out = append(out, s)
	}
	return out
}

func (e *henv) wantTold(t *testing.T, rules map[uuid.UUID]string, want ...string) {
	t.Helper()
	if got := e.told(t, rules); !slices.Equal(got, want) {
		t.Errorf("delivered %d messages %q, want %d: %q", len(got), got, len(want), want)
	}
}

// refill returns every token of the worker's send logs and makes the jobs that wait for one due.
func (e *henv) refill(t *testing.T) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM notify_rate_buckets WHERE org_id = $1 AND bucket LIKE 's:%'", uuid.UUID(e.org))
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE delivery_jobs SET due_at = CASE WHEN digest_due_at IS NULL THEN now() ELSE due_at END,
		digest_due_at = CASE WHEN digest_due_at IS NULL THEN NULL ELSE now() END
		WHERE org_id = $1 AND done_at IS NULL AND claim_expires_at IS NULL AND last_error = 'waiting for a send token'`, uuid.UUID(e.org))
}

// drain refills the send logs until no job is left but those that wait for a later time, then makes these due and
// goes on until every job has ended.
func (e *henv) drain(t *testing.T) {
	t.Helper()
	waitFor(t, time.Minute, "every job ends", func() bool {
		if e.pendingJobs(t) == 0 {
			return true
		}
		e.refill(t)
		if e.n(t, `SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND (claim_expires_at IS NOT NULL
			OR least(due_at, digest_due_at) < now() + interval '30 seconds')`, uuid.UUID(e.org)) == 0 {
			e.dueNow()
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET digest_due_at = now() WHERE org_id = $1 AND done_at IS NULL AND digest_due_at > now()", uuid.UUID(e.org))
		}
		time.Sleep(300 * time.Millisecond)
		return false
	})
}

// waiting waits until n jobs of the organisation are unfinished, unclaimed and due in more than 30 s.
func (e *henv) waiting(t *testing.T, n int) {
	t.Helper()
	waitFor(t, 30*time.Second, fmt.Sprint(n, " waiting jobs"), func() bool {
		return e.n(t, `SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND claim_expires_at IS NULL
			AND least(due_at, digest_due_at) > now() + interval '30 seconds'`, uuid.UUID(e.org)) == n
	})
}

func (e *henv) openDigests(t *testing.T) int {
	t.Helper()
	return e.n(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org))
}

// digestMail is an email contact point that collects SEV4 for secs seconds.
func (e *henv) digestMail(t *testing.T, srv *notifytest.SMTPServer, secs int) uuid.UUID {
	t.Helper()
	return e.cp(t, e.org, "mail", true, func(c *notifytest.ContactPoint) {
		c.Hook = notifytest.Hook{Kind: "email", Email: map[string]any{"host": "127.0.0.1", "port": int(srv.Port), "security": "none",
			"from": "alerts@example.test", "to": []any{"ops@example.test"}, "digest": map[string]any{"severities": []any{"SEV4"}, "intervalSeconds": secs}}}
	})
}

// TestDigestAfterRetriedSingle (#789, acceptance): G's page waits for a retry when the limit is used up and G's end is
// collected with H. G leaves the digest, so its end passes the page as a single message, and the page is
// skipped: "firing" never comes last.
func TestDigestAfterRetriedSingle(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := newOrderHook(t, busyHour)
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			e.limit(t, cp, 1, 2)
			e.activate(t)
			g, o, x := e.rule(t, e.org, "g", nil), e.rule(t, e.org, "o", nil), e.rule(t, e.org, "h", nil)
			rules := map[uuid.UUID]string{g: "g", o: "o", x: "h"}
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			at := func(ms int) time.Time { return t0.Add(time.Duration(ms) * time.Millisecond) }
			e.alerts(t, g, t0, "SEV2", "A")
			e.passAt(t, d, w, at(200))
			h.wait(t, 1, 15*time.Second, "G's page")
			e.waiting(t, 1)
			e.alerts(t, o, at(2500), "SEV2", "A")
			e.passAt(t, d, w, at(2700))
			e.alerts(t, g, at(3000), "SEV2", "-A")
			e.alerts(t, x, at(3000), "SEV2", "A")
			e.passAt(t, d, w, at(3200))
			if n := e.coalesced(t, e.org, "rate_limit"); n != 2 {
				t.Fatalf("%d collected, want G's end and H", n)
			}
			e.passAt(t, d, w, at(4700))
			e.drain(t)
			got := e.told(t, rules)
			slices.Sort(got)
			if want := []string{"digest h: A", "g: -A", "o: A"}; !slices.Equal(got, want) {
				t.Errorf("delivered %q, want %q", got, want)
			}
		})
	}
}

// TestDigestMixedSeverities (#789 case a): A (SEV4) waits for the hourly digest when B (SEV1) joins the group. B's mail
// tells A too, and A's end follows at once. When the hour is over, nothing is left to tell.
func TestDigestMixedSeverities(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			e.digestMail(t, srv, 3600)
			e.activate(t)
			g := e.rule(t, e.org, "g", nil)
			rules := map[uuid.UUID]string{g: "g"}
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			at := func(s int) time.Time { return t0.Add(time.Duration(s)*time.Second + tt.GroupWait) }
			e.alerts(t, g, t0, "SEV4", "A")
			e.passAt(t, d, w, at(0))
			e.alerts(t, g, t0.Add(10*time.Second), "SEV1", "B")
			e.passAt(t, d, w, at(10))
			srv.WaitData(t, 1, 15*time.Second)
			e.alerts(t, g, t0.Add(20*time.Second), "SEV4", "-A")
			e.passAt(t, d, w, at(20))
			srv.WaitData(t, 2, 15*time.Second)
			e.passAt(t, d, w, at(3601))
			e.drain(t)
			e.wantTold(t, rules, "g: A B", "g: B -A")
			if n := len(srv.Data()); n != 2 {
				t.Errorf("%d mails, want 2", n)
			}
			if j, n := e.digestJobs(t, e.org), e.openDigests(t); j != 0 || n != 0 {
				t.Errorf("%d digest jobs and %d digests, want none: it was emptied", j, n)
			}
		})
	}
}

// TestDigestMixedRefused (#789 §4): the mail that brought the collected news is refused for good. The news is still
// mailed at the digest's time, once, with the end that only its first piece told.
func TestDigestMixedRefused(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain, On: func(conn int, at string) notifytest.SMTPStep {
				if conn == 2 && at == "DOT" {
					return notifytest.SMTPStep{Reply: "550 5.7.1 refused"}
				}
				return notifytest.SMTPStep{}
			}})
			cp := e.digestMail(t, srv, 3600)
			collects := func(severity string) {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,settings,digest,severities}', jsonb_build_array($2::text)) WHERE id = $1", cp, severity)
			}
			collects("SEV5")
			e.activate(t)
			g := e.rule(t, e.org, "g", nil)
			rules := map[uuid.UUID]string{g: "g"}
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			step := func(s int, sev string, names ...string) {
				e.alerts(t, g, t0.Add(time.Duration(s)*time.Second), sev, names...)
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+tt.GroupWait))
			}
			step(0, "SEV4", "A") // not collected yet: mailed at once
			srv.WaitData(t, 1, 15*time.Second)
			e.settle(t)
			collects("SEV4")
			step(10, "SEV4", "C", "-A")
			step(20, "SEV4", "D")
			step(30, "SEV4", "E")
			if n := e.coalesced(t, e.org, "schedule"); n != 3 {
				t.Fatalf("%d pieces collected, want 3", n)
			}
			step(40, "SEV1", "B")
			srv.WaitData(t, 2, 15*time.Second)
			waitFor(t, 15*time.Second, "B's mail fails", func() bool {
				return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND status = 'failed'", uuid.UUID(e.org)) == 1
			})
			e.passAt(t, d, w, t0.Add(time.Hour+11*time.Second))
			e.drain(t)
			got := e.told(t, rules)
			if len(got) != 2 || strings.TrimPrefix(got[1], "digest ") != "g: C D E -A" {
				t.Errorf("delivered %q, want A's page and one mail with C, D, E and A's end", got)
			}
			if n := len(srv.Data()); n != 3 {
				t.Errorf("%d mails, want 3 with the refused one", n)
			}
		})
	}
}

// TestDigestLeavesLowLimit (#789, plan review r2 #1): under one message a minute, G's page still waits for its token when
// the digest with three pieces of G is due. G gets its page and one message more, with the newest alert and
// every end, not one message for each piece.
func TestDigestLeavesLowLimit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := newOrderHook(t, reply{code: http.StatusServiceUnavailable})
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			e.limit(t, cp, 1, 60)
			e.activate(t)
			g := e.rule(t, e.org, "g", nil)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			at := func(s int) time.Time { return t0.Add(time.Duration(s)*time.Second + tt.GroupWait) }
			e.alerts(t, g, t0, "SEV2", "A")
			e.passAt(t, d, w, at(0))
			h.wait(t, 1, 15*time.Second, "G's page")
			e.waiting(t, 1)
			for i, names := range [][]string{{"B"}, {"-A"}, {"C"}} {
				e.alerts(t, g, t0.Add(time.Duration(5+5*i)*time.Second), "SEV2", names...)
				e.passAt(t, d, w, at(5+5*i))
			}
			if n := e.coalesced(t, e.org, "rate_limit"); n != 3 {
				t.Fatalf("%d pieces collected, want 3", n)
			}
			e.passAt(t, d, w, at(60))
			e.waiting(t, 2)
			e.drain(t)
			e.wantTold(t, map[uuid.UUID]string{g: "g"}, "g: A", "g: B C -A")
			if n := len(h.all()); n != 3 {
				t.Errorf("%d requests, want 3", n)
			}
		})
	}
}

// TestDigestLeavesFailed (#789, plan review r2 #1): an outage uses up the attempts of G's page and of the message that
// left the digest. Nothing older is sent when the receiver is back: an ended alert never comes again as
// firing, and the group's next message tells its end.
func TestDigestLeavesFailed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			var up atomic.Bool
			h := newAnsweringHook(t, func(int, string) reply {
				if up.Load() {
					return reply{}
				}
				return reply{code: http.StatusServiceUnavailable}
			})
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			e.limit(t, cp, 1, 60)
			e.activate(t)
			g := e.rule(t, e.org, "g", nil)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			step := func(s int, names ...string) {
				e.alerts(t, g, t0.Add(time.Duration(s)*time.Second), "SEV2", names...)
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+tt.GroupWait))
			}
			step(0, "P")
			e.waiting(t, 1)
			step(5, "A")
			step(10, "-A")
			step(15, "B")
			if n := e.coalesced(t, e.org, "rate_limit"); n != 3 {
				t.Fatalf("%d pieces collected, want 3", n)
			}
			step(60)
			e.drain(t)
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND status = 'failed'", uuid.UUID(e.org)); n != 2 {
				t.Fatalf("%d failed messages, want the page and the one that left the digest", n)
			}
			up.Store(true)
			e.dueNow()
			time.Sleep(time.Second)
			if n := len(h.all()); n != 6 {
				t.Errorf("%d requests, want 6: three tries of each", n)
			}
			e.alerts(t, g, t0.Add(130*time.Second), "SEV2", "C")
			e.passesAt(t, d, w, t0.Add(130*time.Second+tt.GroupWait), func() bool { return e.plainJobs(t, e.org) == 5 })
			e.drain(t)
			e.wantTold(t, map[uuid.UUID]string{g: "g"}, "g: B C P -A")
			names := map[string]string{fp(g, 1): "A", fp(g, 2): "B", fp(g, 3): "C", fp(g, 16): "P"}
			for i, p := range h.all() {
				if s := webhookSays(t, p.body, names); slices.ContainsFunc(strings.Fields(s), func(x string) bool { return strings.TrimSuffix(x, "+") == "A" }) {
					t.Errorf("request %d says %q: A fires, though it has ended", i, s)
				}
			}
		})
	}
}

// TestDigestLeavesOnce (#789 "no storm"): of 20 groups with three pieces each in a digest, 3 have an earlier message under way.
// They leave as one message each, and the other 17 stay in the digest: 4 messages.
func TestDigestLeavesOnce(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := newOrderHook(t, busyHour, busyHour, busyHour)
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			e.limit(t, cp, 3, 60)
			e.activate(t)
			rs := e.rules(t, e.org, "g", 20)
			rules := map[uuid.UUID]string{}
			for i, r := range rs {
				rules[r] = fmt.Sprintf("g%02d", i)
			}
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			step := func(s, collected int, name string, rs ...uuid.UUID) {
				at := t0.Add(time.Duration(s) * time.Second)
				for _, r := range rs {
					e.alerts(t, r, at, "SEV2", name)
				}
				e.passesAt(t, d, w, at.Add(tt.GroupWait), func() bool { return e.plainJobs(t, e.org) == 3 && e.coalesced(t, e.org, "rate_limit") == collected })
			}
			step(0, 0, "A", rs[:3]...)
			e.waiting(t, 3)
			step(5, 17, "A", rs[3:]...)
			step(10, 20, "B", rs[:3]...)
			step(15, 40, "C", rs...)
			step(20, 60, "D", rs...)
			e.passAt(t, d, w, t0.Add(time.Minute+tt.GroupWait))
			e.drain(t)
			got := e.told(t, rules)
			slices.Sort(got)
			if len(got) != 4 || strings.Count(got[0], ";") != 16 || !strings.HasPrefix(got[0], "digest g03: A C D; ") ||
				!slices.Equal(got[1:], []string{"g00: A B C D", "g01: A B C D", "g02: A B C D"}) {
				t.Errorf("delivered %d messages %q, want a digest of 17 groups and 3 messages", len(got), got)
			}
			if n := len(h.all()); n != 7 {
				t.Errorf("%d requests, want 7 with the 3 that were put off", n)
			}
		})
	}
}

// TestDigestStaysDigest (#789): a digest in trouble stays one message. (i) The receiver puts a digest of 20 groups off
// while their ends are collected: 2 digests. (ii) A rule of a mail digest is paused and resumed while the digest is
// retried: 1 mail.
func TestDigestStaysDigest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run("busy/"+c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := newOrderHook(t, reply{}, busyHour)
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			e.limit(t, cp, 1, 60)
			e.activate(t)
			z, rs := e.rule(t, e.org, "z", nil), e.rules(t, e.org, "g", 20)
			rules := map[uuid.UUID]string{z: "z"}
			for i, r := range rs {
				rules[r] = fmt.Sprintf("g%02d", i)
			}
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			at := func(s int) time.Time { return t0.Add(time.Duration(s)*time.Second + tt.GroupWait) }
			collect := func(s, collected int, name string) {
				for _, r := range rs {
					e.alerts(t, r, t0.Add(time.Duration(s)*time.Second), "SEV2", name)
				}
				e.passesAt(t, d, w, at(s), func() bool { return e.coalesced(t, e.org, "rate_limit") == collected })
			}
			e.alerts(t, z, t0, "SEV2", "A")
			e.passAt(t, d, w, at(0))
			h.wait(t, 1, 15*time.Second, "the message that takes the token")
			e.settle(t)
			collect(5, 20, "A")
			e.passAt(t, d, w, at(60))
			waitFor(t, 30*time.Second, "the digest is put off", func() bool {
				e.refill(t)
				time.Sleep(200 * time.Millisecond)
				return len(h.all()) == 2
			})
			collect(65, 40, "-A")
			e.passAt(t, d, w, at(125))
			e.drain(t)
			got := e.told(t, rules)
			if len(got) != 3 || !strings.HasPrefix(got[1], "digest ") || !strings.HasPrefix(got[2], "digest ") ||
				strings.Count(got[1], ";") != 19 || strings.Count(got[2], ";") != 19 {
				t.Errorf("delivered %d messages %q, want the first and 2 digests of 20 groups", len(got), got)
			}
			if n := e.plainJobs(t, e.org); n != 1 {
				t.Errorf("%d single messages, want 1: no group leaves", n)
			}
		})
		t.Run("paused/"+c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			sending, paused := make(chan struct{}), make(chan struct{})
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain, On: func(conn int, at string) notifytest.SMTPStep {
				if conn == 1 && at == "DOT" {
					close(sending)
					select {
					case <-paused:
					case <-time.After(8 * time.Second):
					}
					return notifytest.SMTPStep{Reply: "451 4.3.0 later"}
				}
				return notifytest.SMTPStep{}
			}})
			e.digestMail(t, srv, 3600)
			e.activate(t)
			g, x := e.rule(t, e.org, "g", nil), e.rule(t, e.org, "h", nil)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.alerts(t, g, t0, "SEV4", "A")
			e.alerts(t, x, t0, "SEV4", "A")
			e.passesAt(t, d, w, t0.Add(tt.GroupWait), func() bool { return e.coalesced(t, e.org, "schedule") == 2 })
			e.passAt(t, d, w, t0.Add(time.Hour+tt.GroupWait))
			select {
			case <-sending:
			case <-time.After(20 * time.Second):
				t.Fatal("the digest was not sent")
			}
			e.pauseAt(t, g, t0.Add(time.Hour))
			close(paused)
			waitFor(t, 20*time.Second, "the digest is held", func() bool {
				return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND last_error = 'rule paused' AND done_at IS NULL", uuid.UUID(e.org)) == 1
			})
			e.resumeAt(t, g, t0.Add(time.Hour+time.Second))
			if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				_, err := tx.WakeHeldJobs(ctx, g, core.DeliveryHeldRulePaused)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			e.settle(t)
			e.wantTold(t, map[uuid.UUID]string{g: "g", x: "h"}, "digest g: A; h: A")
			if n := e.plainJobs(t, e.org); n != 0 {
				t.Errorf("%d single messages, want none", n)
			}
		})
	}
}

// TestDigestLeavesNewLeader (#789): each rule commits with its flush. A leader that dies before the commit leaves nothing, a
// replay adds nothing, and the next leader neither repeats a message nor sends the emptied digest.
func TestDigestLeavesNewLeader(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			cp := e.digestMail(t, srv, 3600)
			e.activate(t)
			g, x := e.rule(t, e.org, "g", nil), e.rule(t, e.org, "h", nil)
			rules := map[uuid.UUID]string{g: "g", x: "h"}
			t0 := e.clock.Now()
			// leaders runs a pass at at whose writes are rolled back, then two at the same time under new leaders,
			// each write of the first one done twice.
			leaders := func(at time.Time) {
				t.Helper()
				e.clock.Set(at)
				d, _ := e.limitDispatcher(t, nil, 0)
				dead := e.leader(t)
				rolled := &rollback{twriter: dead}
				_ = d.work(itestCtx(t), rolled)
				for i := range 2 {
					d, _ := e.limitDispatcher(t, nil, 0)
					w := e.leader(t)
					w.twice = i == 0
					e.pass(t, d, w)
				}
			}
			sec := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
			// Rule 1: B's mail brings A along.
			e.alerts(t, g, t0, "SEV4", "A")
			leaders(sec(0).Add(tt.GroupWait))
			e.alerts(t, g, sec(10), "SEV1", "B")
			leaders(sec(10).Add(tt.GroupWait))
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); n != 2 {
				t.Errorf("rule 1: %d jobs, want B's and the collected one", n)
			}
			// Rule 2: H's page is not sent yet when the digest with its second message is due.
			e.alerts(t, x, sec(20), "SEV1", "A")
			leaders(sec(20).Add(tt.GroupWait))
			e.alerts(t, x, sec(30), "SEV4", "C")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,settings,digest,severities}', '[\"SEV4\", \"SEV1\"]') WHERE id = $1", cp)
			leaders(sec(30).Add(tt.GroupWait))
			if n := e.n(t, "SELECT count(*) FROM notify_digest_members WHERE org_id = $1", uuid.UUID(e.org)); n != 1 {
				t.Fatalf("%d members, want H's second message", n)
			}
			leaders(sec(3700))
			e.startWorker(t, nil)
			e.drain(t)
			got := e.told(t, rules)
			slices.Sort(got)
			if want := []string{"g: A B", "h: A", "h: A C"}; !slices.Equal(got, want) {
				t.Errorf("delivered %q, want %q", got, want)
			}
			if n := e.n(t, "SELECT count(*) - count(DISTINCT idem_key) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); n != 0 {
				t.Errorf("%d jobs share a key", n)
			}
			if j, n := e.digestJobs(t, e.org), e.openDigests(t); j != 0 || n != 0 {
				t.Errorf("%d digest jobs and %d digests, want none: both were emptied", j, n)
			}
		})
	}
}

// rollback is a leader whose every write is lost before its commit.
type rollback struct{ *twriter }

func (r *rollback) Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error {
	lost := fmt.Errorf("itest: the leader died")
	return r.twriter.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := fn(ctx, tx); err != nil {
			return err
		}
		return lost
	})
}

// TestDigestLeftHistory (#789 §4): what the history and the health keep of three pieces of a group that leave a digest due in two
// hours, and that the prune keeps the earlier two while the last one waits.
func TestDigestLeftHistory(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			cp := e.digestMail(t, srv, 7200)
			e.activate(t)
			g := e.rule(t, e.org, "g", nil)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			for i, a := range []struct{ sev, name string }{{"SEV4", "A"}, {"SEV4", "C"}, {"SEV4", "D"}, {"SEV1", "B"}} {
				at := t0.Add(time.Duration(5*i) * time.Second)
				e.alerts(t, g, at, a.sev, a.name)
				e.passAt(t, d, w, at.Add(tt.GroupWait))
			}
			srv.WaitData(t, 1, 15*time.Second)
			waitFor(t, 15*time.Second, "B's mail ends", func() bool { return e.pendingJobs(t) <= 1 })
			const jobs = `SELECT string_agg(j.status || '/' || coalesce(j.last_error, '') || '/' || coalesce(n.status || ':' || n.reason, 'none'), ' | ' ORDER BY j.order_seq)
				FROM delivery_jobs j LEFT JOIN notification_deliveries n ON n.org_id = j.org_id AND n.job_id = j.id AND n.attempt = 0 WHERE j.org_id = $1`
			const skipped = "expired/superseded: newer notification/expired:superseded"
			if got, want := e.q(jobs, uuid.UUID(e.org)), skipped+" | "+skipped+" | pending//coalesced:digest_left | delivered//none"; got != want {
				t.Errorf("jobs and their decisions:\n %s\nwant\n %s", got, want)
			}
			if n := e.coalesced(t, e.org, "schedule"); n != 3 {
				t.Errorf("%d schedule rows, want the 3 pieces'", n)
			}
			if got := e.q("SELECT count(*) || ' ' || min(outcome) FROM pipeline_integration_outcomes WHERE org_id = $1", uuid.UUID(e.org)); got != "1 delivered" {
				t.Errorf("health outcomes %q, want only B's mail", got)
			}
			var h core.ContactPointHealth
			if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				h, err = tx.ContactPointHealth(ctx, cp, time.Now().Add(-time.Hour))
				return err
			}); err != nil {
				t.Fatal(err)
			}
			if st, _, _, _, _, _ := core.DeliveryHealth(h.Outcomes); st != core.HealthHealthy {
				t.Errorf("health %v, want healthy", st)
			}
			// 90 minutes later, with keep_done at its shortest, 1 h: the earlier pieces are still there to be told.
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE delivery_jobs SET done_at = done_at - interval '90 minutes', due_at = due_at - interval '90 minutes',
				created_at = created_at - interval '90 minutes' WHERE org_id = $1`, uuid.UUID(e.org))
			if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				_, err := tx.PruneDeliveryJobs(ctx, time.Hour)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			if got := e.q("SELECT string_agg(status, ' ' ORDER BY order_seq) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); got != "expired expired pending" {
				t.Errorf("after the prune: %s, want the three pieces without B's mail", got)
			}
		})
	}
}
