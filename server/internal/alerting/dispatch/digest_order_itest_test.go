//go:build itest

package dispatch

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// A digest leaves out what its groups were told since (#789). Every test counts the messages that were delivered and
// the jobs that are unfinished: never more than without the rule. A rule is one group, whose alerts are named
// here "A" to "Z" by series.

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

// unfinished waits until the organisation has n unfinished jobs: a receiver has a message before its job is finished.
func (e *henv) unfinished(t *testing.T, n int) {
	t.Helper()
	waitFor(t, 15*time.Second, fmt.Sprint(n, " unfinished jobs"), func() bool { return e.pendingJobs(t) == n })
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

// TestDigestMixedSeverities (#789, acceptance): A (SEV4) waits for the hourly digest when B (SEV1) joins the group. B's mail
// tells A too, and A's end follows at once. When the hour is over, nothing is left to tell: the digest is deleted.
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
			e.settle(t) // nothing waits for the hour but the digest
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

// TestDigestMixedRefused (#789): B's mail tells what the digest has, and is refused for good. The digest is mailed whole.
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

// digested is what the digest jobs' payloads say of a rule: the alerts of each of its notifications, by series ("-A"
// ended), or "" when it is in none.
func (e *henv) digested(t *testing.T, rule uuid.UUID) string {
	t.Helper()
	return e.q(`SELECT coalesce(string_agg(says, ' | '), '') FROM (SELECT (SELECT string_agg(CASE a->>'status' WHEN 'firing' THEN '' ELSE '-' END || (a->'labels'->>'series'), ' ')
		FROM jsonb_array_elements(m->'alerts') a WHERE a->>'ruleId' = $2) AS says FROM delivery_jobs j, jsonb_array_elements(j.payload->'digest'->'members') m WHERE j.org_id = $1) x`,
		uuid.UUID(e.org), rule.String())
}

// mixedHour is an environment whose mail digest has "A fires" (SEV4) of each of n groups, each followed by a mail "A B" at
// once. flush runs the pass at the digest's time.
func mixedHour(t *testing.T, c storetest.Cluster, n int) (e *henv, srv *notifytest.SMTPServer, cp uuid.UUID, rs []uuid.UUID, flush func()) {
	t.Helper()
	e = newEnv(t, c)
	srv = notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
	cp = e.digestMail(t, srv, 3600)
	e.activate(t)
	rs = e.rules(t, e.org, "g", n)
	d, _ := e.limitDispatcher(t, nil, 0)
	w := e.leader(t)
	t0 := e.clock.Now()
	for _, r := range rs {
		e.alerts(t, r, t0, "SEV4", "A")
	}
	e.passesAt(t, d, w, t0.Add(tt.GroupWait), func() bool { return e.coalesced(t, e.org, "schedule") == n })
	for _, r := range rs {
		e.alerts(t, r, t0.Add(10*time.Second), "SEV1", "B")
	}
	e.passesAt(t, d, w, t0.Add(10*time.Second+tt.GroupWait), func() bool { return e.plainJobs(t, e.org) == n })
	srv.WaitData(t, n, 30*time.Second)
	e.settle(t)
	return e, srv, cp, rs, func() { e.passAt(t, d, w, t0.Add(time.Hour+tt.GroupWait)) }
}

// TestDigestKeepsUntold (#789 §2): a digest keeps an alert whenever a later message may not have told it: one group for
// each doubt about the message, then the contact point's own.
func TestDigestKeepsUntold(t *testing.T) {
	log := func(set string) string {
		return "UPDATE notification_job_log SET " + set + " WHERE job_id = $1"
	}
	try := func(set string) string {
		return "UPDATE notification_deliveries SET " + set + " WHERE job_id = $1 AND attempt = 1"
	}
	groups := []struct{ name, job, member string }{
		{name: "told"},
		{name: "failed", job: log("outcome = 'failed'")},
		{name: "retrying", job: log("outcome = 'retrying'")},
		{name: "unknown", job: try("status = 'unknown'")},
		{name: "other integration", job: log("integration_uid = 'other'")},
		{name: "other contact point", job: log("contact_point_id = gen_random_uuid()")},
		{name: "other group", job: try("group_key = '\\x00'")},
		{name: "cut from the body", job: "DELETE FROM alert_notifications WHERE job_id = $1 AND labels_hash = '\\x0000000000000001'"},
		{name: "eleven alerts", job: log("alerts = 11")},
		{name: "no alert key", member: "payload = payload #- '{alerts,0,key}'"},
	}
	for _, c := range storetest.Clusters(t) {
		t.Run("message/"+c.Name, func(t *testing.T) {
			e, srv, _, rs, flush := mixedHour(t, c, len(groups))
			for i, g := range groups {
				if g.job != "" {
					job := e.q("SELECT id::text FROM delivery_jobs WHERE org_id = $1 AND payload->'alerts'->0->>'ruleId' = $2", uuid.UUID(e.org), rs[i].String())
					storetest.Exec(t, e.tdb.SuperURL, g.job, uuid.MustParse(job))
				}
				if g.member != "" {
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE notify_digest_members SET "+g.member+" WHERE org_id = $1 AND payload->'alerts'->0->>'ruleId' = $2", uuid.UUID(e.org), rs[i].String())
				}
			}
			flush()
			e.drain(t)
			for i, g := range groups {
				want := "A"
				if g.name == "told" {
					want = ""
				}
				if got := e.digested(t, rs[i]); got != want {
					t.Errorf("%s: the digest says %q, want %q", g.name, got, want)
				}
			}
			if n := len(srv.Data()); n != len(groups)+1 {
				t.Errorf("%d mails, want one for each group and the digest", n)
			}
		})
		for name, set := range map[string]string{
			"own template": `templates = '{"text": "See the board."}'`,
			// The mail with A and B went to the old address, so the new one was told nothing.
			"new address": `integrations = jsonb_set(integrations, '{0,settings,to}', '["new@example.test"]'), version = version + 1, updated_at = now()`,
			// The mail was rendered by an own template that is gone since; what it named is not known.
			"template removed": "templates = NULL, version = version + 1, updated_at = now()",
		} {
			t.Run(name+"/"+c.Name, func(t *testing.T) {
				e, srv, cp, rs, flush := mixedHour(t, c, 1)
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET "+set+" WHERE id = $1", cp)
				flush()
				e.drain(t)
				if got := e.digested(t, rs[0]); got != "A" {
					t.Errorf("the digest says %q, want A", got)
				}
				if n := len(srv.Data()); n != 2 {
					t.Errorf("%d mails, want 2", n)
				}
			})
		}
		t.Run("older dispatcher/"+c.Name, func(t *testing.T) {
			// During an upgrade a digest can have a member without its time of collection. It stays whole: the other
			// members' news may be what makes that one's out of date.
			e, _, _, rs, flush := mixedHour(t, c, 2)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE notify_digest_members SET payload = payload - 'collectedAt' WHERE org_id = $1 AND payload->'alerts'->0->>'ruleId' = $2", uuid.UUID(e.org), rs[0].String())
			flush()
			e.drain(t)
			if a, b := e.digested(t, rs[0]), e.digested(t, rs[1]); a != "A" || b != "A" {
				t.Errorf("the digest says %q and %q, want A of both", a, b)
			}
		})
		t.Run("changed after the read/"+c.Name, func(t *testing.T) {
			// A save between the read of the history and the digest's flush: the read was for the old contact point.
			e, _, cp, rs, _ := mixedHour(t, c, 1)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			w.before = func() error {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET version = version + 1, updated_at = now() WHERE id = $1", cp)
				return nil
			}
			e.passAt(t, d, w, e.clock.Now().Add(time.Hour))
			e.drain(t)
			if got := e.digested(t, rs[0]); got != "A" {
				t.Errorf("the digest says %q, want A", got)
			}
		})
	}
}

// TestDigestToldReadFails (#789 §5, code review r2 #3): the history can't be read in time. The pass's three digests go out
// whole, and only the first one waits for the read.
func TestDigestToldReadFails(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, srv, _, rs, flush := mixedHour(t, c, 1)
			// Two more digests of the same news, due at the same time.
			storetest.Exec(t, e.tdb.SuperURL, `WITH d AS (INSERT INTO notify_digests (org_id, id, job_id, contact_point_id, integration_uid, integration_idx, integration_kind, cause, state,
				opened_at, due_at, members, sealed, fencing) SELECT org_id, gen_random_uuid(), gen_random_uuid(), contact_point_id, integration_uid, integration_idx, integration_kind, cause, state,
				opened_at, due_at, members, true, fencing FROM notify_digests, generate_series(1, 2) WHERE org_id = $1 RETURNING org_id, id)
				INSERT INTO notify_digest_members (org_id, digest_id, seq, idem_key, payload, coalesced_at)
				SELECT d.org_id, d.id, m.seq, sha256(convert_to(d.id::text, 'UTF8')), m.payload, m.coalesced_at FROM d, notify_digest_members m WHERE m.org_id = d.org_id`, uuid.UUID(e.org))
			unlock := storetest.InTx(t, e.tdb.SuperURL, "LOCK TABLE alert_notifications IN ACCESS EXCLUSIVE MODE")
			at := time.Now()
			flush()
			took := time.Since(at)
			unlock()
			e.drain(t)
			if got := e.digested(t, rs[0]); got != "A | A | A" {
				t.Errorf("the digests say %q, want A in each", got)
			}
			if n := len(srv.Data()); n != 4 {
				t.Errorf("%d mails, want 4", n)
			}
			if n := strings.Count(e.logs.String(), `"alerting_digest_told_failed"`); n != 1 {
				t.Errorf("%d failed reads, want 1 in the pass", n)
			}
			if took > 10*time.Second {
				t.Errorf("the pass took %v: the read is not bounded", took)
			}
		})
	}
}

// TestDigestToldPartly (#789 §3): of G's three collected notifications a later mail told some alerts. C's end is told by the
// digest alone, so it stays; H, which has no later message, stays whole. The digest counts what is left.
func TestDigestToldPartly(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			e.digestMail(t, srv, 3600)
			e.activate(t)
			g, x := e.rule(t, e.org, "g", nil), e.rule(t, e.org, "h", nil)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
			e.alerts(t, g, t0, "SEV4", "A")
			e.alerts(t, x, t0, "SEV4", "A")
			e.passesAt(t, d, w, at(0).Add(tt.GroupWait), func() bool { return e.coalesced(t, e.org, "schedule") == 2 })
			e.alerts(t, g, at(10), "SEV4", "C")
			e.passAt(t, d, w, at(10).Add(tt.GroupWait))
			e.alerts(t, g, at(20), "SEV4", "-C")
			e.passAt(t, d, w, at(20).Add(tt.GroupWait))
			e.alerts(t, g, at(30), "SEV1", "B")
			e.passAt(t, d, w, at(30).Add(tt.GroupWait))
			srv.WaitData(t, 1, 15*time.Second)
			e.settle(t)
			e.passAt(t, d, w, at(3600).Add(tt.GroupWait))
			e.drain(t)
			e.wantTold(t, map[uuid.UUID]string{g: "g", x: "h"}, "g: A B", "digest g: -C; h: A")
			if got := e.digested(t, g); got != "C | -C" {
				t.Errorf("G in the digest: %q, want C, then its end", got)
			}
			mail := string(srv.Data()[1])
			if !strings.Contains(mail, "Subject: Digest: 3 notifications") {
				t.Errorf("the digest does not count the 3 notifications left: %s", mail)
			}
			if got := e.q(`SELECT string_agg((m->>'status') || ' ' || (m->'commonLabels'->>'series'), ', ' ORDER BY m->>'status', m->'commonLabels'->>'series')
				FROM delivery_jobs j, jsonb_array_elements(j.payload->'digest'->'members') m WHERE j.org_id = $1`, uuid.UUID(e.org)); got != "firing A, firing C, resolved C" {
				t.Errorf("status and common labels %q, want those of the alerts left", got)
			}
		})
	}
}

// TestDigestManyWindows (#789 code review r1 #1): under one message a window, G's first page is answered 503 once, then each
// of four groups has a new alert in every window. The backlog stays the one message of the retry, as without
// the rule: one single, one digest a window, one request a window.
func TestDigestManyWindows(t *testing.T) {
	const windows = 6
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := newOrderHook(t, reply{code: http.StatusServiceUnavailable})
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = h.URL })
			e.limit(t, cp, 1, 60)
			e.activate(t)
			rs := e.rules(t, e.org, "g", 4)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.alerts(t, rs[0], t0, "SEV2", "A")
			e.passAt(t, d, w, t0.Add(tt.GroupWait))
			h.wait(t, 1, 15*time.Second, "the first page")
			e.waiting(t, 1)
			collected := 0
			for i := 1; i <= windows; i++ {
				start := t0.Add(time.Duration(i-1) * time.Minute)
				for _, r := range rs {
					e.alerts(t, r, start.Add(5*time.Second), "SEV2", "ABCDEFGHIJ"[i:i+1])
				}
				collected += len(rs)
				e.passesAt(t, d, w, start.Add(5*time.Second+tt.GroupWait), func() bool { return e.coalesced(t, e.org, "rate_limit") == collected })
				// The window ends: the digest is flushed, and the send log has one token.
				e.passesAt(t, d, w, start.Add(time.Minute+tt.GroupWait), func() bool { return e.digestJobs(t, e.org) == i })
				e.refill(t)
				h.wait(t, i+1, 15*time.Second, "the window's message")
				e.unfinished(t, 1)
				if j, r := e.plainJobs(t, e.org), len(h.all()); j != 1 || r != i+1 {
					t.Fatalf("window %d: %d single messages and %d requests, want 1 and %d", i, j, r, i+1)
				}
			}
			e.drain(t)
			if n := len(h.all()); n != windows+2 {
				t.Errorf("%d requests in all, want %d: the 503, the page and a digest a window", n, windows+2)
			}
		})
	}
}

// TestDigestPageFirst (#789 code review r1 #2): a mail integration with a digest mode and one mail a minute. X's mail is
// retried, G's SEV4 news is collected, and a SEV1 alert joins G. Its mail takes the first token after X's, and
// the digest then has nothing left.
func TestDigestPageFirst(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain, On: func(conn int, at string) notifytest.SMTPStep {
				if conn == 1 && at == "DOT" {
					return notifytest.SMTPStep{Reply: "451 4.3.0 later"}
				}
				return notifytest.SMTPStep{}
			}})
			cp := e.digestMail(t, srv, 3600)
			e.limit(t, cp, 1, 60)
			e.activate(t)
			x, g := e.rule(t, e.org, "x", nil), e.rule(t, e.org, "g", nil)
			rules := map[uuid.UUID]string{x: "x", g: "g"}
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			step := func(s int, r uuid.UUID, sev, name string) {
				at := t0.Add(time.Duration(s) * time.Second)
				e.alerts(t, r, at, sev, name)
				e.passAt(t, d, w, at.Add(tt.GroupWait))
			}
			step(0, x, "SEV2", "A")
			srv.WaitData(t, 1, 15*time.Second)
			e.waiting(t, 1)
			step(5, g, "SEV4", "A")
			e.alerts(t, g, t0.Add(65*time.Second), "SEV1", "B")
			e.passesAt(t, d, w, t0.Add(65*time.Second+tt.GroupWait), func() bool { return e.plainJobs(t, e.org) == 2 })
			e.waiting(t, 2)
			// A token returns for X's retry, then one with everything due that waits.
			token := func(due string, args ...any) {
				storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM notify_rate_buckets WHERE org_id = $1 AND bucket LIKE 's:%'", uuid.UUID(e.org))
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() WHERE org_id = $1 AND done_at IS NULL"+due, append([]any{uuid.UUID(e.org)}, args...)...)
			}
			token(" AND payload->'alerts'->0->>'ruleId' = $2", x.String())
			srv.WaitData(t, 2, 15*time.Second)
			e.unfinished(t, 1)
			e.wantTold(t, rules, "x: A")
			token("")
			srv.WaitData(t, 3, 15*time.Second)
			e.settle(t)
			e.wantTold(t, rules, "x: A", "g: A B")
			if n := e.pendingJobs(t); n != 0 {
				t.Errorf("%d unfinished jobs, want none", n)
			}
			e.passAt(t, d, w, t0.Add(time.Hour+6*time.Second))
			e.drain(t)
			e.wantTold(t, rules, "x: A", "g: A B")
			if j, n := e.digestJobs(t, e.org), e.openDigests(t); j != 0 || n != 0 {
				t.Errorf("%d digest jobs and %d digests, want none", j, n)
			}
		})
	}
}

// TestDigestToldNewLeader (#789 §5): a leader that dies before its commit leaves the digest whole, a replay adds nothing, and
// the next leader sends what is left once.
func TestDigestToldNewLeader(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, srv, _, rs, _ := mixedHour(t, c, 2)
			// The second group's mail was not delivered, as far as the history knows.
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE notification_job_log SET outcome = 'failed' WHERE job_id IN (SELECT id FROM delivery_jobs WHERE payload->'alerts'->0->>'ruleId' = $1)", rs[1].String())
			e.clock.Set(e.clock.Now().Add(time.Hour))
			d, _ := e.limitDispatcher(t, nil, 0)
			_ = d.work(itestCtx(t), &rollback{twriter: e.leader(t)})
			if j, n := e.digestJobs(t, e.org), e.openDigests(t); j != 0 || n != 1 {
				t.Fatalf("after the lost commit: %d digest jobs and %d digests, want 0 and 1", j, n)
			}
			for i := range 2 {
				d, _ := e.limitDispatcher(t, nil, 0)
				w := e.leader(t)
				w.twice = i == 0
				e.pass(t, d, w)
			}
			e.drain(t)
			if a, b := e.digested(t, rs[0]), e.digested(t, rs[1]); a != "" || b != "A" {
				t.Errorf("the digest says %q and %q, want only the second group's A", a, b)
			}
			if j, n := e.digestJobs(t, e.org), len(srv.Data()); j != 1 || n != 3 {
				t.Errorf("%d digest jobs and %d mails, want 1 and 3", j, n)
			}
		})
	}
}

// TestDigestToldHistory (#789 §5): what was left out of a digest counts nowhere: the health and the delivery counts (#765) have
// the mails that were sent. The notification keeps the row that says it was collected.
func TestDigestToldHistory(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, _, cp, _, flush := mixedHour(t, c, 1)
			flush()
			e.drain(t)
			if got := e.q("SELECT sum(sent) || ' sent ' || sum(failed) || ' failed' FROM notification_hour_counts WHERE org_id = $1", uuid.UUID(e.org)); got != "1 sent 0 failed" {
				t.Errorf("the delivery counts: %s, want only the mail", got)
			}
			if got := e.q("SELECT count(*) || ' ' || min(outcome) FROM pipeline_integration_outcomes WHERE org_id = $1", uuid.UUID(e.org)); got != "1 delivered" {
				t.Errorf("health outcomes %q, want only the mail's", got)
			}
			if n := e.coalesced(t, e.org, ""); n != 1 {
				t.Errorf("%d collected rows, want 1", n)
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
			if j, n := e.digestJobs(t, e.org), e.openDigests(t); j != 0 || n != 0 {
				t.Errorf("%d digest jobs and %d digests, want none", j, n)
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
