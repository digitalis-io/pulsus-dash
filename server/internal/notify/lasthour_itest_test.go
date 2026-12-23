//go:build itest

package notify_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// lastHour is what the three surfaces say of contact point uid: GET, the list and the alerting
// status. It fails when GET and the status disagree about the hour, or GET and the list about the
// mark.
func (e *env) lastHour(t *testing.T, uid string) string {
	t.Helper()
	ctx := itestCtx(t)
	svc := contacts.New(e.db, e.sec, e.logger, true, nil)
	rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-hour", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
	cp, err := svc.GetContactPoint(ctx, rc, uid)
	if err != nil {
		t.Fatal(err)
	}
	list, _, err := svc.ListContactPoints(ctx, rc)
	if err != nil {
		t.Fatal(err)
	}
	st, err := e.db.AlertingStatus(ctx, e.org)
	if err != nil {
		t.Fatal(err)
	}
	hour := func(o core.DeliveryOutcomes) string {
		state, _, delivered, failed, _, _ := core.DeliveryHealth(o)
		return fmt.Sprintf("%s delivered %d failed %d unsent %d", state, delivered, failed, o.Unsent)
	}
	got := hour(cp.Health.Outcomes)
	for _, c := range st.ContactPoints {
		if s := hour(c.Outcomes); c.UID == uid && s != got {
			t.Errorf("the status says %q, GET %q", s, got)
		}
	}
	var marked []string
	for _, i := range cp.Health.Week.Integrations {
		if i.LastFailed {
			marked = append(marked, i.UID)
		}
	}
	for _, c := range list {
		if c.UID == uid && fmt.Sprint(c.LastFailed) != fmt.Sprint(marked) {
			t.Errorf("the list marks %v, GET %v", c.LastFailed, marked)
		}
	}
	why := "-"
	if f := cp.Health.Week.LastFailure; f != nil {
		why = f.Class + "/" + f.Reason
	}
	return fmt.Sprintf("%s reason %q marked %v week %d/%d %s", got, cp.Health.Reason, marked, cp.Health.Week.Sent, cp.Health.Week.Failed, why)
}

// TestLastHourPausedRule (#765 §3.4, T16-016): a message held for a paused rule until its lifetime
// ended is no failure of the contact point anywhere, also when it was tried more than an hour ago;
// a message delivered then is counted, so the week is known to be read.
func TestLastHourPausedRule(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rule := e.seedRule(t)
			pause := func(on bool) {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = $2 WHERE id = $1", rule, on)
			}
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					pause(true) // the retry of the first request is held
					w.WriteHeader(http.StatusInternalServerError)
				}
			})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{UID: "ops", Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.Alerts[0].RuleID = rule
			e.start(t, wopts{pauseRecheck: 300 * time.Millisecond})
			const nothing = `unknown delivered 0 failed 0 unsent 0 reason "" marked [] week 0/0 -`

			pause(true)
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, Lifetime: 3 * time.Second})
			waitFor(t, 60*time.Second, "the held message to expire", e.done(t, id))
			if rows := e.rows(t, id); len(rows) != 1 || rows[0].status != "expired" || rows[0].reason != "rule paused" || e.job(t, id).lastErr != "not sent within delivery lifetime" {
				t.Errorf("rows %+v, job %+v; want one expired decision for the paused rule", rows, e.job(t, id))
			}
			if got := e.lastHour(t, "ops"); got != nothing {
				t.Errorf("after a paused rule's expiry: %s, want %s", got, nothing)
			}

			pause(false)
			id, _ = notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			waitFor(t, 60*time.Second, "the retry to be held", func() bool { return e.job(t, id).lastErr == core.DeliveryHeldRulePaused })
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE notification_deliveries SET at = at - interval '2 hours' WHERE job_id = $1", id)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET created_at = created_at - interval '3 hours' WHERE id = $1", id)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET expires_at = now() WHERE id = $1", id)
			waitFor(t, 60*time.Second, "the retry to expire", e.done(t, id))
			if got := e.lastHour(t, "ops"); got != nothing {
				t.Errorf("after a tried message of a paused rule expired: %s, want %s", got, nothing)
			}

			pause(false)
			id, _ = notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			waitFor(t, 60*time.Second, "a delivery", e.done(t, id))
			if got, want := e.lastHour(t, "ops"), `healthy delivered 1 failed 0 unsent 0 reason "" marked [] week 1/0 -`; got != want {
				t.Errorf("after a delivery: %s, want %s", got, want)
			}
		})
	}
}

// TestLastHourUnsent (#765 §3.4): a message that had a try counts its tries, not its expiry; one
// that had none counts once, as unsent.
func TestLastHourUnsent(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Retry-After", "7200")
				w.WriteHeader(http.StatusTooManyRequests)
			})
			seed := func(uid string) uuid.UUID {
				return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{UID: uid, Name: uid, Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			}
			check := func(uid, want string) {
				t.Helper()
				if got := e.lastHour(t, uid); got != want {
					t.Errorf("%s: %s, want %s", uid, got, want)
				}
			}
			// (a) A 429 whose Retry-After is past the lifetime: one try.
			tried, _ := notifytest.Enqueue(t, e.db, e.org, seed("tried"), notifytest.Job{Notification: notifytest.Fixture(1), Lifetime: time.Hour})
			// (b) Expired before a worker took it: no try.
			late, _ := notifytest.Enqueue(t, e.db, e.org, seed("late"), notifytest.Job{Notification: notifytest.Fixture(1), Lifetime: time.Millisecond})
			time.Sleep(100 * time.Millisecond)
			w := e.start(t, wopts{})
			waitFor(t, 60*time.Second, "the 429", e.done(t, tried))
			waitFor(t, 60*time.Second, "the late message", e.done(t, late))
			w.stop()
			check("tried", `failing delivered 0 failed 1 unsent 0 reason "" marked [hook] week 0/1 http_status/`)
			check("late", `failing delivered 0 failed 1 unsent 1 reason "" marked [hook] week 0/1 not_sent/expired`)

			// (c) The redaction policy unreadable until the message expired: no try, one message.
			blocked, _ := notifytest.Enqueue(t, e.db, e.org, seed("blocked"), notifytest.Job{Notification: notifytest.Fixture(1)})
			e.start(t, wopts{redaction: loaderFunc(func(context.Context, core.OrgID, redact.Source) (redact.Policy, error) {
				return nil, errors.New("read")
			})})
			waitFor(t, 60*time.Second, "a deferral", func() bool { return len(e.rows(t, blocked)) == 1 && !e.job(t, blocked).claimed })
			check("blocked", `failing delivered 0 failed 1 unsent 1 reason "" marked [] week 0/0 -`)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET expires_at = now() WHERE id = $1", blocked)
			waitFor(t, 60*time.Second, "the blocked message to expire", e.done(t, blocked))
			check("blocked", `failing delivered 0 failed 1 unsent 1 reason "" marked [hook] week 0/1 not_sent/redaction_unavailable`)
		})
	}
}

// TestPruneJobsHourCounts (#765 §3.2): the daily prune of the finished jobs prunes the hourly counts
// of every organisation too.
func TestPruneJobsHourCounts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			for _, org := range []core.OrgID{e.org, e.newOrg(t)} {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_hour_counts (org_id, contact_point_id, hour, integration_uid, sent)
					SELECT $1, gen_random_uuid(), now() - make_interval(days => d), 'hook', 1 FROM unnest(ARRAY[1, 9]) d`, uuid.UUID(org))
			}
			if _, err := notify.PruneJobs(itestCtx(t), e.db, 24*time.Hour); err != nil {
				t.Fatal(err)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_hour_counts"); n != 2 {
				t.Errorf("%d hour rows left, want each organisation's newest", n)
			}
		})
	}
}

// TestLastHourNeverContacted (#765 review r1 #5): an attempt that never contacted the receiver is not
// a try. A message counts once as unsent while none did, whatever its rows, and not at all once one
// did; a test send stays apart.
func TestLastHourNeverContacted(t *testing.T) {
	type try struct {
		attempt       int
		status, class string
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			for i, x := range []struct {
				name string
				kind string
				rows []try
				want string
			}{
				{"its redaction policy failed", "", []try{{0, "failed", "redaction"}}, "failing delivered 0 failed 1 unsent 1"},
				{"its policy cannot be read", "", []try{{0, "retrying", "redaction_unavailable"}}, "failing delivered 0 failed 1 unsent 1"},
				{"the token expired twice before the wire", "", []try{{1, "retrying", "not_sent"}, {2, "retrying", "not_sent"}}, "failing delivered 0 failed 1 unsent 1"},
				{"then it expired", "", []try{{1, "retrying", "not_sent"}, {0, "expired", ""}}, "failing delivered 0 failed 1 unsent 1"},
				{"a 500, then the token expired", "", []try{{1, "retrying", "http_status"}, {2, "retrying", "not_sent"}}, "failing delivered 0 failed 1 unsent 0"},
				{"the policy was read again, then delivered", "", []try{{0, "retrying", "redaction_unavailable"}, {1, "delivered", ""}}, "healthy delivered 1 failed 0 unsent 0"},
				{"a lost send may have arrived", "", []try{{1, "unknown", "lost"}}, "failing delivered 0 failed 1 unsent 0"},
				{"a test never sent", "test", []try{{0, "expired", ""}}, "unknown delivered 0 failed 0 unsent 0"},
			} {
				uid := "nc-" + strconv.Itoa(i)
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{UID: uid, Name: uid, Hook: notifytest.Hook{URL: "https://hook.example.test/x"}})
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), Kind: x.kind})
				for n, r := range x.rows {
					storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id,
						attempt, status, error_class, job_id, fencing)
						VALUES ($1, 13, now() - make_interval(secs => $2), gen_random_uuid(), '\x00', 'default', '{}', $3, $4, $5, nullif($6, ''), $7, 1)`,
						uuid.UUID(e.org), 60-n, cp, r.attempt, r.status, r.class, id)
				}
				if got := e.lastHour(t, uid); !strings.HasPrefix(got, x.want+" ") {
					t.Errorf("%s: %s, want %s", x.name, got, x.want)
				}
			}
		})
	}
}

// TestPauseSeenAtExpiry (#765 review r2 #4): a paused rule's message that is first looked at as its
// lifetime ends cannot be held any more. It still counts as held for the pause.
func TestPauseSeenAtExpiry(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			rule := e.seedRule(t)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", rule)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{UID: "ops", Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.Alerts[0].RuleID = rule
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			e.start(t, wopts{at: func(p notify.HookPoint, _ *notify.HookInfo) bool {
				if p == notify.HookBeforeMark {
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET expires_at = now() WHERE id = $1", id)
				}
				return true
			}})
			waitFor(t, 30*time.Second, "the message to expire", e.done(t, id))
			if j, rows := e.job(t, id), e.rows(t, id); rc.count() != 0 || j.status != "expired" || j.lastErr != "not sent within delivery lifetime" ||
				len(rows) != 1 || rows[0].reason != "rule paused" {
				t.Errorf("%d requests, job %+v, rows %+v; want expired, one decision for the pause", rc.count(), j, rows)
			}
			if got, want := e.lastHour(t, "ops"), `unknown delivered 0 failed 0 unsent 0 reason "" marked [] week 0/0 -`; got != want {
				t.Errorf("%s, want %s", got, want)
			}
		})
	}
}
