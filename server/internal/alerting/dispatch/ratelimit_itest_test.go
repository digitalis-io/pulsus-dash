//go:build itest

package dispatch

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// ts reads one timestamp of a superuser query (the query returns timestamptz).
func (e *henv) ts(t *testing.T, sql string, args ...any) time.Time {
	t.Helper()
	s := e.q(`SELECT to_char((`+sql+`) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, args...)
	v, err := time.Parse("2006-01-02T15:04:05.000000Z", s)
	if err != nil {
		t.Fatalf("%s: %q", sql, s)
	}
	return v
}

// TestRateLimitDigest (itest:rate-limit-digest, ALR-060, T16-015, T16-016): a webhook limited to
// 30 per W gets 30 jobs of 45 notifications fired in one tick; the other 15 are coalesced into
// one digest (their rows name its job) that is not enqueued before its due time and is sent as
// one webhook-v4 POST of 15 alerts, reason digest, a W after the first send. Nothing is dropped
// and the contact point stays healthy.
func TestRateLimitDigest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 30, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 45)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			// Admission on the leader's clock, held still while the 45 groups are decided; the
			// send log runs on the Postgres clock.
			t0 := e.clock.Now()
			e.clock.Set(t0)
			e.fire(t, e.org, rs...)
			e.passesAt(t, d, w, t0.Add(tt.GroupWait), func() bool { return e.plainJobs(t, e.org)+e.coalesced(t, e.org, "") >= 45 })
			if j, n := e.plainJobs(t, e.org), e.coalesced(t, e.org, "rate_limit"); j != 30 || n != 15 {
				t.Fatalf("jobs %d coalesced %d, want 30 and 15", j, n)
			}
			if n := e.count(t, `SELECT count(DISTINCT d.job_id) FROM notification_deliveries d JOIN notify_digests g ON g.org_id = d.org_id AND g.job_id = d.job_id
				WHERE d.org_id = $1 AND d.status = 'coalesced'`, uuid.UUID(e.org)); n != 1 {
				t.Errorf("coalesced rows name %d digest jobs, want 1", n)
			}
			due := e.ts(t, "SELECT due_at FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org))
			if !due.Equal(t0.Add(tt.GroupWait + W)) {
				t.Errorf("digest due %v, want the first token's return %v", due, t0.Add(tt.GroupWait+W))
			}
			e.passAt(t, d, w, due.Add(-time.Second))
			if n := e.digestJobs(t, e.org); n != 0 {
				t.Errorf("%d digest jobs a second before the due time, want 0", n)
			}
			e.passAt(t, d, w, due)
			if n := e.digestJobs(t, e.org); n != 1 {
				t.Errorf("%d digest jobs at the due time, want 1", n)
			}
			ps := e.rc.Wait(t, 31, 30*time.Second)
			e.quiet(t, 31, 500*time.Millisecond)
			bs := bodiesOf(t, ps)
			last := bs[30]
			if last.NotificationReason != "digest" || last.Title != "Digest: 15 notifications" || len(last.Alerts) != 15 || last.TruncatedAlerts != 0 {
				t.Errorf("digest POST reason %q title %q alerts %d truncated %d", last.NotificationReason, last.Title, len(last.Alerts), last.TruncatedAlerts)
			}
			if !windowed(ps, 30, W) || ps[30].At.Sub(ps[0].At) < W-slack {
				t.Errorf("POSTs break 30 per W: first %v, digest %v", ps[0].At, ps[30].At)
			}
			if got := len(slices.Compact(alertFingerprints(bs))); got != 45 {
				t.Errorf("%d distinct alerts delivered, want 45", got)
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
		})
	}
}

// TestRateLimitSpread (any arrival): one of 45 rules fires every W/50 under 30 per W: 30 POSTs,
// then one digest of the other 15 a W after the first send.
func TestRateLimitSpread(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 30, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 45)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			// One rule every W/45 on the leader's clock, each decided at its deadline.
			t0 := e.clock.Now()
			step := W / 45
			for i, r := range rs {
				at := t0.Add(time.Duration(i) * step)
				e.clock.Set(at)
				e.fire(t, e.org, r)
				e.passAt(t, d, w, at.Add(tt.GroupWait))
			}
			e.passAt(t, d, w, t0.Add(tt.GroupWait+W))
			ps := e.rc.Wait(t, 31, 30*time.Second)
			e.quiet(t, 31, 500*time.Millisecond)
			bs := bodiesOf(t, ps)
			for i, b := range bs[:30] {
				if b.NotificationReason == "digest" {
					t.Fatalf("POST %d is a digest, want 30 single sends first", i)
				}
			}
			if bs[30].Title != "Digest: 15 notifications" || len(bs[30].Alerts) != 15 || ps[30].At.Sub(ps[0].At) < W-slack {
				t.Errorf("last POST %q with %d alerts at %v after the first", bs[30].Title, len(bs[30].Alerts), ps[30].At.Sub(ps[0].At))
			}
			if !windowed(ps, 30, W) {
				t.Error("POSTs break 30 per W")
			}
		})
	}
}

// TestRateLimitNoOvertake (order): at 2 per W, 3 notifications at T make 2 jobs and a digest due
// T+W; a 4th decided at T+W, when tokens are free again, joins the pending digest (no overtaking).
// The digest takes one of the two tokens at T+W, so of two more decided just after, one is a job
// and the other opens a digest due a W after the first digest (T+2W).
func TestRateLimitNoOvertake(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 2, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 6)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.clock.Set(t0)
			e.fire(t, e.org, rs[:3]...)
			e.passAt(t, d, w, t0.Add(200*time.Millisecond))
			if j, n := e.plainJobs(t, e.org), e.coalesced(t, e.org, "rate_limit"); j != 2 || n != 1 {
				t.Fatalf("at T: jobs %d coalesced %d, want 2 and 1", j, n)
			}
			due := e.ts(t, "SELECT due_at FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org))
			if !due.Equal(t0.Add(200*time.Millisecond + W)) {
				t.Fatalf("digest due %v, want T+0.2 s+W %v", due, t0.Add(200*time.Millisecond+W))
			}
			// The 4th's deadline is the digest's due time: decided in the same pass, before the
			// digest phase, with the T tokens returned.
			e.clock.Set(due.Add(-tt.GroupWait))
			e.fire(t, e.org, rs[3])
			e.passAt(t, d, w, due)
			if j := e.plainJobs(t, e.org); j != 2 {
				t.Fatalf("the 4th overtook the digest: %d jobs, want 2", j)
			}
			if n := e.count(t, "SELECT count(*) FROM notify_digest_members WHERE org_id = $1", uuid.UUID(e.org)); n != 2 {
				t.Errorf("digest members %d, want 2", n)
			}
			if n := e.digestJobs(t, e.org); n != 1 {
				t.Fatalf("digest jobs %d after its due pass, want 1", n)
			}
			// The digest is pending until the worker freezes it, which the clock's jump leaves no time for.
			waitFor(t, 10*time.Second, "the digest's freeze", func() bool {
				return e.count(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org)) == 0
			})
			e.clock.Set(due.Add(time.Second - tt.GroupWait))
			e.fire(t, e.org, rs[4])
			e.passAt(t, d, w, due.Add(time.Second))
			e.clock.Set(due.Add(time.Second + 100*time.Millisecond - tt.GroupWait))
			e.fire(t, e.org, rs[5])
			e.passAt(t, d, w, due.Add(time.Second+100*time.Millisecond))
			if j := e.plainJobs(t, e.org); j != 3 {
				t.Errorf("jobs %d, want 3 (the 5th)", j)
			}
			next := e.ts(t, "SELECT due_at FROM notify_digests WHERE org_id = $1 AND state = 'open'", uuid.UUID(e.org))
			if !next.Equal(due.Add(W)) {
				t.Errorf("the 6th's digest due %v, want T+2W %v", next, due.Add(W))
			}
		})
	}
}

// TestDigestPendingUntilFrozen (pending): a digest flushed at T+W while no worker runs still
// holds the integration's order: a notification at T+W+ε coalesces into a new digest due a W
// later; the first digest's row goes at its freeze; the digests are sent in order, at most one
// per W.
func TestDigestPendingUntilFrozen(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 3)
			d, _ := e.limitDispatcher(t, nil, 0)
			e.run(t, d, e.leader(t))
			_, stop := e.startWorker(t, nil)
			e.fire(t, e.org, rs[0])
			e.rc.Wait(t, 1, 5*time.Second)
			stop()
			e.fire(t, e.org, rs[1])
			waitFor(t, 10*time.Second, "the first digest job", func() bool { return e.digestJobs(t, e.org) == 1 })
			first := e.q("SELECT id::text FROM delivery_jobs WHERE org_id = $1 AND digest_due_at IS NOT NULL", uuid.UUID(e.org))
			flushed := time.Now()
			e.fire(t, e.org, rs[2])
			waitFor(t, 5*time.Second, "the third coalesced", func() bool { return e.coalesced(t, e.org, "") == 2 })
			if j := e.plainJobs(t, e.org); j != 1 {
				t.Errorf("jobs %d, want 1: the third overtook the pending digest", j)
			}
			due := e.ts(t, "SELECT due_at FROM notify_digests WHERE org_id = $1 AND state = 'open'", uuid.UUID(e.org))
			if due.Before(flushed.Add(W - slack)) {
				t.Errorf("new digest due %v, want at least a W after the first digest's flush %v", due, flushed)
			}
			e.startWorker(t, nil)
			ps := e.rc.Wait(t, 3, 30*time.Second)
			e.quiet(t, 3, 500*time.Millisecond)
			if n := e.count(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1 AND job_id = $2", uuid.UUID(e.org), first); n != 0 {
				t.Errorf("the first digest's row is left after its freeze")
			}
			bs := bodiesOf(t, ps)
			var order []string
			for _, b := range bs {
				if b.NotificationReason == "digest" {
					order = append(order, alertFingerprints([]hookBody{b})...)
				}
			}
			if len(order) != 2 || !strings.HasPrefix(order[0], "Rule r-1") || !strings.HasPrefix(order[1], "Rule r-2") {
				t.Errorf("digest order %v, want r-1 then r-2", order)
			}
			if !windowed(ps, 1, W) {
				t.Error("more than one POST per W")
			}
		})
	}
}

// TestHostLimit (T16-015 host): two webhooks of one host share its limit of 2 per W: 3
// notifications at T make 2 jobs (A's and B's first) and two digests of A's and B's rest, which
// a 4th at T+W/2 joins; the digests are sent at T+W: 4 POSTs, at most 2 per W, and every alert of
// the 8 sends delivered once.
func TestHostLimit(t *testing.T) {
	hosts := map[string]RateLimit{"127.0.0.1": {Count: 2, Interval: W}}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, withHosts(hosts))
			cp := e.cp(t, e.org, "cp-a", true)
			e.addHook(t, e.org, cp, "hook-b", e.rc.URL+"/b")
			e.host(t, cp, "hook", "127.0.0.1")
			e.host(t, cp, "hook-b", "127.0.0.1")
			e.activate(t)
			rs := e.rules(t, e.org, "r", 4)
			d, _ := e.limitDispatcher(t, hosts, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.clock.Set(t0)
			e.fire(t, e.org, rs[:3]...)
			e.passesAt(t, d, w, t0.Add(tt.GroupWait), func() bool { return e.plainJobs(t, e.org)+e.coalesced(t, e.org, "") == 6 })
			if j := e.plainJobs(t, e.org); j != 2 {
				t.Errorf("jobs at T %d, want 2", j)
			}
			e.clock.Set(t0.Add(W / 2))
			e.fire(t, e.org, rs[3])
			e.passAt(t, d, w, t0.Add(W/2+tt.GroupWait))
			e.passAt(t, d, w, t0.Add(tt.GroupWait+W))
			ps := e.rc.Wait(t, 4, 20*time.Second)
			e.quiet(t, 4, W)
			for idx, want := range map[int]int{0: 3, 1: 3} {
				if n := e.count(t, "SELECT count(*) FROM notification_deliveries WHERE org_id = $1 AND status = 'coalesced' AND integration_idx = $2",
					uuid.UUID(e.org), idx); n != want {
					t.Errorf("integration %d coalesced %d, want %d", idx, n, want)
				}
			}
			if !windowed(ps, 2, W) {
				t.Error("more than 2 POSTs per W to the host")
			}
			per := map[string][]string{}
			for i, b := range bodiesOf(t, ps) {
				per[ps[i].Path] = append(per[ps[i].Path], alertFingerprints([]hookBody{b})...)
			}
			for _, path := range []string{"/cp-a", "/b"} {
				got := per[path]
				slices.Sort(got)
				if len(got) != 4 || len(slices.Compact(slices.Clone(got))) != 4 {
					t.Errorf("%s got alerts %v, want 4 distinct", path, got)
				}
			}
		})
	}
}

// TestHostPendingDue (due time): with A's digest pending at the host, B's first notification is
// due when A's is (opened after it); at that time A takes the host's token and B moves a W on.
// The same holds when A's pending digest is a sealed one of 100 members.
func TestHostPendingDue(t *testing.T) {
	hosts := map[string]RateLimit{"127.0.0.1": {Count: 1, Interval: W}}
	for _, c := range storetest.Clusters(t) {
		for _, sealed := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/sealed=%v", c.Name, sealed), func(t *testing.T) {
				e := newEnv(t, c, withHosts(hosts), noWorker)
				cp := e.cp(t, e.org, "cp-a", true)
				e.addHook(t, e.org, cp, "hook-b", e.rc.URL+"/b")
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{1,disabled}', 'true') WHERE id = $1", cp)
				e.host(t, cp, "hook", "127.0.0.1")
				e.host(t, cp, "hook-b", "127.0.0.1")
				e.activate(t)
				rs := e.rules(t, e.org, "r", 3)
				d, _ := e.limitDispatcher(t, hosts, 0)
				w := e.leader(t)
				t0 := e.clock.Now()
				var aDue time.Time
				if sealed {
					aDue = t0.Add(W)
					e.sealedDigest(t, cp, "hook", 0, aDue)
				} else {
					e.clock.Set(t0)
					e.fire(t, e.org, rs[:2]...)
					e.passAt(t, d, w, t0.Add(200*time.Millisecond))
					aDue = e.ts(t, "SELECT due_at FROM notify_digests WHERE org_id = $1 AND integration_uid = 'hook'", uuid.UUID(e.org))
				}
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{1,disabled}', 'false') WHERE id = $1", cp)
				e.clock.Set(t0.Add(W / 6))
				e.fire(t, e.org, rs[2])
				e.passAt(t, d, w, t0.Add(W/6+200*time.Millisecond))
				bDue := e.ts(t, "SELECT due_at FROM notify_digests WHERE org_id = $1 AND integration_uid = 'hook-b'", uuid.UUID(e.org))
				if !bDue.Equal(aDue) {
					t.Fatalf("B's digest due %v, want A's %v", bDue, aDue)
				}
				if e.q("SELECT (b.opened_at > a.opened_at)::text FROM notify_digests a, notify_digests b WHERE a.integration_uid = 'hook' AND a.sealed = $1 AND b.integration_uid = 'hook-b'", sealed) != "true" {
					t.Error("B's digest is not opened after A's")
				}
				e.passAt(t, d, w, aDue)
				if n := e.count(t, "SELECT count(*) FROM delivery_jobs j JOIN notify_digests g ON g.org_id = j.org_id AND g.job_id = j.id WHERE g.integration_uid = 'hook'"); n != 1 {
					t.Errorf("A's digest jobs %d at its due time, want 1", n)
				}
				if got := e.ts(t, "SELECT due_at FROM notify_digests WHERE integration_uid = 'hook-b'"); !got.Equal(aDue.Add(W)) {
					t.Errorf("B moved to %v, want %v", got, aDue.Add(W))
				}
			})
		}
	}
}

// sealedDigest writes a sealed, open rate_limit digest of 100 members of the integration, due at
// due (superuser SQL).
func (e *henv) sealedDigest(t *testing.T, cp uuid.UUID, uid string, idx int, due time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `WITH d AS (INSERT INTO notify_digests (org_id, id, job_id, contact_point_id, integration_uid, integration_idx,
		integration_kind, host, cause, state, opened_at, due_at, members, sealed, fencing)
		SELECT org_id, gen_random_uuid(), gen_random_uuid(), id, $2, $3, 'webhook', '127.0.0.1', 'rate_limit', 'open', $4, $4, 100, true, 1
		FROM contact_points WHERE id = $1 RETURNING org_id, id)
		INSERT INTO notify_digest_members (org_id, digest_id, seq, idem_key, payload, coalesced_at)
		SELECT d.org_id, d.id, s, sha256(convert_to(d.id::text || s::text, 'UTF8')),
		  '{"v":1,"groupKey":"g","status":"firing","routeId":"default","reason":"first","routePath":[],"groupLabels":{},"commonLabels":{},"commonAnnotations":{},"alerts":[]}'::jsonb, $4
		FROM d, generate_series(1, 100) s`, cp, uid, idx, due.Add(-W))
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE notify_digests SET due_at = $2 WHERE contact_point_id = $1 AND sealed", cp, due)
}

// TestHostUnknown and TestHostRepairFails (fail closed): with host limits set and no current host
// row for the integration (deleted, or stale after a version bump), its notifications coalesce
// (host_unknown); the digest job repairs the row and is sent under the send log, or fails secret
// not usable, sending nothing, when its url secret is gone.
func TestHostUnknown(t *testing.T) {
	hosts := map[string]RateLimit{"127.0.0.1": {Count: 5, Interval: W}}
	for _, c := range storetest.Clusters(t) {
		for _, stale := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/stale=%v", c.Name, stale), func(t *testing.T) {
				e := newEnv(t, c, withHosts(hosts))
				cp := e.cp(t, e.org, "cp-a", true)
				if stale {
					e.host(t, cp, "hook", "127.0.0.1")
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET version = version + 1 WHERE id = $1", cp)
				}
				e.activate(t)
				rs := e.rules(t, e.org, "r", 2)
				d, _ := e.limitDispatcher(t, hosts, 0)
				e.run(t, d, e.leader(t))
				e.fire(t, e.org, rs...)
				ps := e.rc.Wait(t, 1, 15*time.Second)
				e.quiet(t, 1, 500*time.Millisecond)
				if n := e.coalesced(t, e.org, "host_unknown"); n != 2 {
					t.Errorf("host_unknown rows %d, want 2", n)
				}
				if b := bodiesOf(t, ps)[0]; b.NotificationReason != "digest" || len(b.Alerts) != 2 {
					t.Errorf("POST reason %q with %d alerts, want one digest of 2", b.NotificationReason, len(b.Alerts))
				}
				if got := e.q(`SELECT h.host || '/' || (h.cp_version = c.version)::text FROM notify_integration_hosts h JOIN contact_points c
					ON c.org_id = h.org_id AND c.id = h.contact_point_id WHERE h.contact_point_id = $1`, cp); got != "127.0.0.1/true" {
					t.Errorf("host row %q, want 127.0.0.1 at the current version", got)
				}
				if n := e.count(t, "SELECT count(*) FROM notify_rate_buckets WHERE org_id = $1 AND bucket = 's:h:127.0.0.1'", uuid.UUID(e.org)); n != 1 {
					t.Errorf("send log rows of the host %d, want 1", n)
				}
			})
		}
	}
}

func TestHostRepairFails(t *testing.T) {
	hosts := map[string]RateLimit{"127.0.0.1": {Count: 5, Interval: W}}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, withHosts(hosts))
			cp := e.cp(t, e.org, "cp-a", true)
			storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM secrets WHERE owner_id = $1", cp)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 2)
			d, _ := e.limitDispatcher(t, hosts, 0)
			e.run(t, d, e.leader(t))
			e.fire(t, e.org, rs...)
			waitFor(t, 15*time.Second, "the digest job to fail", func() bool {
				return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND digest_due_at IS NOT NULL AND status = 'failed' AND last_error = 'secret not usable'",
					uuid.UUID(e.org)) == 1
			})
			if n := e.coalesced(t, e.org, "host_unknown"); n != 2 {
				t.Errorf("host_unknown rows %d, want 2", n)
			}
			e.quiet(t, 0, 500*time.Millisecond)
		})
	}
}

// TestDigestSplitAlertLimit (lossless): with a webhook's maxAlerts 4 at 1 per W, 6 rules of 2
// instances each make one job and a digest of 5 members, sent as 2, 2 and 1 members (4, 4 and 2
// alerts), none truncated.
func TestDigestSplitAlertLimit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.MaxAlerts = 4 })
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 6)
			d, _ := e.limitDispatcher(t, nil, 0)
			e.run(t, d, e.leader(t))
			at := e.clock.Now()
			for _, r := range rs {
				e.emit(t, e.org, r, 1, "firing", at, time.Time{})
				e.emit(t, e.org, r, 2, "firing", at, time.Time{})
			}
			ps := e.rc.Wait(t, 4, 30*time.Second)
			e.quiet(t, 4, W)
			var got []string
			for _, b := range bodiesOf(t, ps)[1:] {
				if b.TruncatedAlerts != 0 {
					t.Errorf("truncatedAlerts %d", b.TruncatedAlerts)
				}
				got = append(got, fmt.Sprintf("%s/%d", b.Title, len(b.Alerts)))
			}
			if want := "Digest: 2 notifications/4,Digest: 2 notifications/4,Digest: 1 notification/2"; strings.Join(got, ",") != want {
				t.Errorf("digest POSTs %v, want %s", got, want)
			}
			if n := e.coalesced(t, e.org, "digest_split"); n != 3+1 {
				t.Errorf("digest_split rows %d, want 4 (3 then 1)", n)
			}
		})
	}
}

// TestDigestOversizedMember (lossless): a member whose own alerts exceed the webhook's maxAlerts is
// sent alone as its single send would be (4 alerts, truncatedAlerts 2); the next member follows
// whole in its own digest.
func TestDigestOversizedMember(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.MaxAlerts = 4 })
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 3)
			d, _ := e.limitDispatcher(t, nil, 0)
			e.run(t, d, e.leader(t))
			e.fire(t, e.org, rs[0])
			waitFor(t, 5*time.Second, "the first job", func() bool { return e.plainJobs(t, e.org) == 1 })
			at := e.clock.Now()
			for lh := range byte(6) {
				e.emit(t, e.org, rs[1], lh+1, "firing", at, time.Time{})
			}
			waitFor(t, 5*time.Second, "member 1", func() bool { return e.coalesced(t, e.org, "") == 1 })
			at = e.clock.Now()
			e.emit(t, e.org, rs[2], 1, "firing", at, time.Time{})
			e.emit(t, e.org, rs[2], 2, "firing", at, time.Time{})
			ps := e.rc.Wait(t, 3, 30*time.Second)
			e.quiet(t, 3, W)
			bs := bodiesOf(t, ps)
			if len(bs[1].Alerts) != 4 || bs[1].TruncatedAlerts != 2 || bs[1].NotificationReason == "digest" {
				t.Errorf("member 1 sent as %q with %d alerts, %d truncated; want its single send, 4 and 2", bs[1].NotificationReason, len(bs[1].Alerts), bs[1].TruncatedAlerts)
			}
			if bs[2].Title != "Digest: 1 notification" || len(bs[2].Alerts) != 2 || bs[2].TruncatedAlerts != 0 {
				t.Errorf("member 2 sent as %q with %d alerts", bs[2].Title, len(bs[2].Alerts))
			}
		})
	}
}

// TestDigestSplitOversized (oversize): 41 rules whose texts are 8 000 characters at 1 per W: the
// digest of 40 is sent in at least two POSTs a W apart, each message at most 256 KiB, with every
// member once, in order, intact.
func TestDigestSplitOversized(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) {
				c.Templates = `{"text":"{{ range .Alerts }}{{ .Annotations.description }}{{ end }}"}`
			})
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			var rs []uuid.UUID
			for i := range 41 {
				desc := fmt.Sprintf("<%02d>", i) + strings.Repeat(string(rune('a'+i%26)), 8000-4)
				rs = append(rs, e.rule(t, e.org, fmt.Sprintf("r-%02d", i), map[string]any{"annotations": map[string]string{"description": desc}}))
			}
			d, _ := e.limitDispatcher(t, nil, 0)
			e.run(t, d, e.leader(t))
			e.fire(t, e.org, rs[0])
			waitFor(t, 5*time.Second, "the first job", func() bool { return e.plainJobs(t, e.org) == 1 })
			for _, r := range rs[1:] {
				e.fire(t, e.org, r)
				time.Sleep(10 * time.Millisecond)
			}
			members := func(ps []notifytest.Post) []string {
				var out []string
				if len(ps) < 2 {
					return nil
				}
				for _, b := range bodiesOf(t, ps)[1:] {
					for _, part := range strings.Split(b.Message, "\n") {
						if strings.HasPrefix(part, "<") && len(part) == 8000 {
							out = append(out, part[:4])
						}
					}
				}
				return out
			}
			waitFor(t, 30*time.Second, "40 members delivered", func() bool { return len(members(e.rc.Posts())) >= 40 })
			ps := e.rc.Posts()
			for i, b := range bodiesOf(t, ps)[1:] {
				if len(b.Message) > 256<<10 {
					t.Errorf("POST %d message %d bytes, over 256 KiB", i+1, len(b.Message))
				}
			}
			seen := members(ps)
			if len(seen) != 40 || !slices.IsSorted(seen) || len(slices.Compact(slices.Clone(seen))) != 40 {
				t.Errorf("members %v, want 40 intact, once each, in order", seen)
			}
			if ps[2].At.Sub(ps[1].At) < W-slack {
				t.Errorf("digest POSTs %v apart, want at least W", ps[2].At.Sub(ps[1].At))
			}
		})
	}
}

// TestDigestFlushReplay, TestDigestHeldByPause and TestDigestContactPointDeleted (failures): a
// replayed flush enqueues one job and leaves the digest sending; a digest member's paused rule
// holds the digest job until the resume; a digest of a deleted contact point fails "contact point
// deleted" and its row is pruned.
func TestDigestFlushReplay(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 2)
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.clock.Set(t0)
			e.fire(t, e.org, rs...)
			e.passAt(t, d, w, t0.Add(200*time.Millisecond))
			w.mu.Lock()
			w.twice = true
			w.mu.Unlock()
			e.passAt(t, d, w, t0.Add(200*time.Millisecond+W))
			if n := e.digestJobs(t, e.org); n != 1 {
				t.Errorf("digest jobs %d after a replayed flush, want 1", n)
			}
			if st := e.q("SELECT state FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org)); st != "sending" {
				t.Errorf("digest state %q, want sending", st)
			}
		})
	}
}

func TestDigestHeldByPause(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 2)
			d, _ := e.limitDispatcher(t, nil, 0)
			e.run(t, d, e.leader(t))
			e.fire(t, e.org, rs[0])
			waitFor(t, 5*time.Second, "the first job", func() bool { return e.plainJobs(t, e.org) == 1 })
			e.fire(t, e.org, rs[1])
			waitFor(t, 5*time.Second, "the digest", func() bool { return e.coalesced(t, e.org, "") == 1 })
			e.pauseAt(t, rs[1], time.Now())
			waitFor(t, 15*time.Second, "the digest job held", func() bool {
				return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND digest_due_at IS NOT NULL AND last_error = 'rule paused'",
					uuid.UUID(e.org)) == 1
			})
			e.quiet(t, 1, 500*time.Millisecond)
			e.resumeAt(t, rs[1], time.Now())
			if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				_, err := tx.WakeHeldJobs(ctx, rs[1], core.DeliveryHeldRulePaused)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			ps := e.rc.Wait(t, 2, 10*time.Second)
			if b := bodiesOf(t, ps)[1]; b.NotificationReason != "digest" {
				t.Errorf("after the resume: %q, want the digest", b.NotificationReason)
			}
		})
	}
}

func TestDigestContactPointDeleted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			rs := e.rules(t, e.org, "r", 2)
			d, _ := e.limitDispatcher(t, nil, 0)
			e.run(t, d, e.leader(t))
			e.fire(t, e.org, rs...)
			waitFor(t, 15*time.Second, "the digest job", func() bool { return e.digestJobs(t, e.org) == 1 })
			e.oldCP(t, e.org, oldSoftDeleteContactPoint, uuid.UUID(e.org), cp)
			e.startWorker(t, nil)
			waitFor(t, 15*time.Second, "the digest job to fail", func() bool {
				return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND digest_due_at IS NOT NULL AND status = 'failed' AND last_error = 'contact point deleted'",
					uuid.UUID(e.org)) == 1
			})
			if _, err := d.Prune(itestCtx(t), time.Now()); err != nil {
				t.Fatal(err)
			}
			if n := e.count(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org)); n != 0 {
				t.Errorf("digest rows %d after the prune, want 0", n)
			}
		})
	}
}

// TestRateLimitTenancy (T11-003): two organisations share a host limit of 1 per W, each with its
// own logs: B's notification is sent at once while A's are coalesced, and under B's binding none
// of A's rows is visible.
func TestRateLimitTenancy(t *testing.T) {
	hosts := map[string]RateLimit{"127.0.0.1": {Count: 1, Interval: W}}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, withHosts(hosts))
			a := e.cp(t, e.org, "cp-a", true)
			b := e.cp(t, e.orgP, "cp-b", true)
			e.host(t, a, "hook", "127.0.0.1")
			e.host(t, b, "hook", "127.0.0.1")
			e.activate(t)
			ra := e.rules(t, e.org, "ra", 5)
			rb := e.rule(t, e.orgP, "rb", nil)
			d, _ := e.limitDispatcher(t, hosts, 0)
			e.run(t, d, e.leader(t))
			e.fire(t, e.org, ra...)
			waitFor(t, 5*time.Second, "A's decisions", func() bool { return e.plainJobs(t, e.org)+e.coalesced(t, e.org, "") == 5 })
			e.fire(t, e.orgP, rb)
			waitFor(t, 5*time.Second, "B's job", func() bool { return e.plainJobs(t, e.orgP) == 1 })
			if n := e.coalesced(t, e.org, ""); n != 4 {
				t.Errorf("A coalesced %d, want 4", n)
			}
			var leaked int64
			err := e.db.Tx(itestCtx(t), e.orgP, func(ctx context.Context, tx *store.OrgTx) error {
				for _, tbl := range []string{"notify_digests", "notify_digest_members", "notify_rate_buckets", "notify_integration_hosts"} {
					n, err := tx.QueryIntForTest(ctx, "SELECT count(*) FROM "+tbl+" WHERE org_id = $1", uuid.UUID(e.org))
					if err != nil {
						return err
					}
					leaked += n
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if leaked != 0 {
				t.Errorf("%d of A's rows visible under B's binding", leaked)
			}
		})
	}
}
