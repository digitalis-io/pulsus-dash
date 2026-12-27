//go:build itest

package dispatch

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/watchdog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The activation itests (itest:rate-limit-activation, #633 §4.1, §4.7): capability-gated
// activation, the atomic deactivation by an older binary's heartbeat, and digest jobs under an
// older binary, a foreign lease and the delivery lifetime.

// gauge reads a gauge of reg (0 when absent).
func gauge(t *testing.T, reg *prometheus.Registry, name string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() == name && len(mf.GetMetric()) > 0 {
			return mf.GetMetric()[0].GetGauge().GetValue()
		}
	}
	return 0
}

// memberPayload is a digest member: one firing alert of rule r (its key, so the freeze records it)
// named name.
func memberPayload(r uuid.UUID, name string, lh byte) []byte {
	key := hex.EncodeToString(append(r[:], lhBytes(lh)...))
	rules := []uuid.UUID{r}
	n := notify.Notification{V: 1, GroupKey: GroupKey(r), Status: "firing", RouteID: routeID, Reason: "first", RoutePath: []string{routeID},
		GroupLabels: map[string]string{}, CommonLabels: map[string]string{}, CommonAnnotations: map[string]string{}, PauseCheckRules: &rules,
		Alerts: []notify.Alert{{Status: "firing", Labels: map[string]string{"alertname": name, "pulsus_state": "firing"}, Annotations: map[string]string{},
			StartsAt: time.Now().UTC().Truncate(time.Millisecond), Fingerprint: fmt.Sprintf("%016x", lh), RuleID: r, Key: key}}}
	b, _ := json.Marshal(n)
	return b
}

// digest writes an open rate_limit digest of the integration with members (rule, name) through
// the store, due at due.
func (e *henv) digest(t *testing.T, org core.OrgID, cp uuid.UUID, uid string, idx int16, sealed bool, due time.Time, ms ...string) uuid.UUID {
	t.Helper()
	id, job := uuid.New(), uuid.New()
	err := e.db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.CreateDigest(ctx, store.Digest{ID: id, JobID: job, ContactPointID: cp, IntegrationUID: uid, IntegrationIdx: idx,
			IntegrationKind: "webhook", Cause: "rate_limit", State: "open", Host: "127.0.0.1", OpenedAt: time.Now(), DueAt: due, Sealed: sealed}, 1); err != nil {
			return err
		}
		for i, name := range ms {
			k := make([]byte, 32)
			copy(k, id[:])
			k[31] = byte(i + 1)
			if _, err := tx.AddDigestMember(ctx, id, k, memberPayload(uuid.New(), name, byte(i+1)), time.Now()); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("digest: %v", err)
	}
	return id
}

// TestNoEnforcementWithOldMember (r4: no enforcement): while an older binary is a live member,
// limits, host limits and digest mode are stored but not enforced: every notification is a job,
// none is coalesced or held, and the status shows pending_upgrade with one non-capable member.
func TestNoEnforcementWithOldMember(t *testing.T) {
	hosts := map[string]RateLimit{"127.0.0.1": {Count: 1, Interval: W}}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, withHosts(hosts))
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 30, Wsec)
			e.host(t, cp, "hook", "127.0.0.1")
			e.cp(t, e.org, "cp-mail", false, func(c *notifytest.ContactPoint) {
				c.Hook = notifytest.Hook{Kind: "email", Email: map[string]any{"host": "127.0.0.1", "port": 2525, "security": "none",
					"from": "alerts@example.test", "to": []string{"ops@example.test"}, "digest": map[string]any{"severities": []string{"SEV2"}, "intervalSeconds": 3600}}}
			})
			e.oldMember(t, uuid.New())
			rs := e.rules(t, e.org, "r", 45)
			d, _ := e.limitDispatcher(t, hosts, 0)
			e.run(t, d, e.leader(t))
			e.fire(t, e.org, rs...)
			e.rc.Wait(t, 45, 30*time.Second)
			e.quiet(t, 45, 500*time.Millisecond)
			if j, n := e.plainJobs(t, e.org), e.coalesced(t, e.org, ""); j != 45 || n != 0 {
				t.Errorf("jobs %d coalesced %d, want 45 and 0", j, n)
			}
			if n := e.count(t, "SELECT count(*) FROM notify_rate_buckets"); n != 0 {
				t.Errorf("%d rate buckets written while pending", n)
			}
			st := e.limitsStatus(t, e.org)
			if st.State != core.LimitsPendingUpgrade || st.NonCapable != 1 {
				t.Errorf("status %+v, want pending_upgrade with 1 non-capable member", st)
			}
		})
	}
}

// TestActivationDelay (r5: clock): an older binary's heartbeat at C keeps the limits pending until
// TTL (15 s) plus the longest claim lease (100 s) have passed: pending at C+114 s, active at
// C+116 s (since then), and the gauge reads 1.
func TestActivationDelay(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			storetest.Exec(t, e.tdb.SuperURL, "CREATE TABLE test_clock (t timestamptz NOT NULL)")
			storetest.Exec(t, e.tdb.SuperURL, "GRANT SELECT ON test_clock TO pulsus_app")
			storetest.Exec(t, e.tdb.SuperURL, `CREATE OR REPLACE FUNCTION pulsus_activation_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT t FROM public.test_clock $$`)
			c0 := time.Now().UTC().Truncate(time.Millisecond)
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO test_clock VALUES ($1)", c0)
			e.oldMember(t, uuid.New())
			d, reg := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE test_clock SET t = $1", c0.Add(114*time.Second))
			e.pass(t, d, w)
			if st := e.q("SELECT state FROM delivery_activation"); st != "pending" {
				t.Fatalf("at C+114 s: %s, want pending", st)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE test_clock SET t = $1", c0.Add(116*time.Second))
			e.pass(t, d, w)
			if st := e.q("SELECT state FROM delivery_activation"); st != "active" {
				t.Fatalf("at C+116 s: %s, want active", st)
			}
			if since := e.ts(t, "SELECT since FROM delivery_activation"); !since.Equal(c0.Add(116 * time.Second)) {
				t.Errorf("since %v, want C+116 s", since)
			}
			if g := gauge(t, reg, "dash_alerting_rate_limits_active"); g != 1 {
				t.Errorf("gauge %v, want 1", g)
			}
			// An older binary rejoins: its heartbeat deactivates the limits, and the next pass's
			// gauge follows (review r1 #2).
			e.oldMember(t, uuid.New())
			e.pass(t, d, w)
			if st := e.q("SELECT state FROM delivery_activation"); st != "deactivated" {
				t.Fatalf("after the rejoin: %s, want deactivated", st)
			}
			if g := gauge(t, reg, "dash_alerting_rate_limits_active"); g != 0 {
				t.Errorf("gauge %v after the deactivation, want 0", g)
			}
		})
	}
}

// TestActivationAfterUpgrade (review r1 #1): an older member and its claim that predate migration
// 22, with no heartbeat on the new schema, still hold activation off for the TTL plus the longest
// claim from the upgrade: pending at M+20 s and M+114 s, active at M+116 s (M the migration's time).
func TestActivationAfterUpgrade(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			tdb := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 20), Seed: seed}.BindDefaultsForTest()); err != nil {
				t.Fatalf("migrate to 20: %v", err)
			}
			// The older release: its member row and a job its worker holds a claim on.
			b, err := os.ReadFile(filepath.Join("testdata", "upsert_member_v21.sql"))
			if err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, tdb.AppURL, string(b), uuid.New(), "old-host", []string{"all"}, "0.20.0", time.Now(), nil)
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, kind, due_at,
				max_attempts, timeout_ms, expires_at, claimed_by, claim_token, claim_expires_at, fencing, payload)
				SELECT bootstrap_org_id, gen_random_uuid(), sha256('old'::bytea), gen_random_uuid(), 'hook', 0, 'notification', now(), 6, 30000,
				now() + interval '1 day', gen_random_uuid(), 1, now() + interval '100 seconds', 1, '{}' FROM install_state`)
			if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			lnc := storetest.QueryString(t, tdb.SuperURL,
				`SELECT coalesce(to_char(last_noncapable_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') FROM delivery_activation`)
			if lnc == "" {
				t.Fatal("last_noncapable_at is NULL after an upgrade with older members: activation would not wait for their claims")
			}
			m, err := time.Parse("2006-01-02T15:04:05.000000Z", lnc)
			if err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, tdb.SuperURL, "CREATE TABLE test_clock (t timestamptz NOT NULL)")
			storetest.Exec(t, tdb.SuperURL, "GRANT SELECT ON test_clock TO pulsus_app")
			storetest.Exec(t, tdb.SuperURL, `CREATE OR REPLACE FUNCTION pulsus_activation_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT t FROM public.test_clock $$`)
			storetest.Exec(t, tdb.SuperURL, "INSERT INTO test_clock VALUES ($1)", m)
			db, err := store.Open(itestCtx(t), tdb.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			for _, step := range []struct {
				after time.Duration
				want  string
			}{{20 * time.Second, "pending"}, {114 * time.Second, "pending"}, {116 * time.Second, "active"}} {
				storetest.Exec(t, tdb.SuperURL, "UPDATE test_clock SET t = $1", m.Add(step.after))
				if _, err := db.Activate(itestCtx(t)); err != nil {
					t.Fatal(err)
				}
				if got := storetest.QueryString(t, tdb.SuperURL, "SELECT state FROM delivery_activation"); got != step.want {
					t.Errorf("at M+%v: %s, want %s", step.after, got, step.want)
				}
			}
		})
	}
}

// TestDeactivationAtomic (r5 finding 1): an older binary's heartbeat while a mark transaction that
// read the limits active is still open commits only after it; every attempt made while active has
// its send-log entry, and none after the deactivation has one.
func TestDeactivationAtomic(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			for range 20 {
				notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			}
			reached, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			e.startWorker(t, func(o *notify.Options) {
				notify.SetHooks(o, func(p notify.HookPoint, _ *notify.HookInfo) bool {
					if p == notify.HookLimits {
						first := false
						once.Do(func() { first = true })
						if first {
							close(reached)
							<-release
						}
					}
					return true
				}, nil)
			})
			select {
			case <-reached:
			case <-time.After(15 * time.Second):
				t.Fatal("no mark reached the activation read")
			}
			if st := e.q("SELECT state FROM delivery_activation"); st != "active" {
				t.Fatalf("state %s before the heartbeat, want active", st)
			}
			// The heartbeat in its own transaction: its statement returns once every mark that read
			// active has committed; the clock read then, before its COMMIT, bounds the attempts
			// that read active (each started before it) from those that read deactivated (each
			// started after the COMMIT).
			sql, err := os.ReadFile(filepath.Join("testdata", "upsert_member_v21.sql"))
			if err != nil {
				t.Fatal(err)
			}
			var beat atomic.Int64
			var cut time.Time
			done := make(chan struct{})
			go func() {
				defer close(done)
				commit := storetest.InTx(t, e.tdb.AppURL, string(sql), uuid.New(), "old-host", []string{"all"}, "0.21.0", time.Now(), nil)
				beat.Store(time.Now().UnixNano())
				cut = e.ts(t, "SELECT clock_timestamp()")
				commit()
			}()
			time.Sleep(time.Second)
			if beat.Load() != 0 {
				t.Fatal("the heartbeat went through while a mark that read active was open")
			}
			released := time.Now()
			close(release)
			<-done
			if time.Unix(0, beat.Load()).Before(released) {
				t.Error("the heartbeat went through before the paused mark committed")
			}
			if st := e.q("SELECT state FROM delivery_activation"); st != "deactivated" {
				t.Errorf("state %s after the heartbeat, want deactivated", st)
			}
			e.rc.Wait(t, 20, 30*time.Second)
			active := e.count(t, `SELECT count(*) FROM notification_deliveries WHERE org_id = $1 AND attempt >= 1 AND at < $2`, uuid.UUID(e.org), cut)
			logged := e.count(t, "SELECT coalesce(sum(cardinality(sent_at)), 0) FROM notify_rate_buckets WHERE org_id = $1 AND bucket LIKE 's:%'", uuid.UUID(e.org))
			if active != logged || active > 1 {
				t.Errorf("%d attempts while active, %d send-log entries; want equal and at most 1", active, logged)
			}
		})
	}
}

// oldClaimLoop runs the schema-21 claim for org every 100 ms until stop, counting the jobs it
// claimed.
func (e *henv) oldClaimLoop(t *testing.T, org core.OrgID) (claimed *atomic.Int64, stop func()) {
	t.Helper()
	claimed = &atomic.Int64{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil {
			claimed.Add(int64(len(e.oldClaim(t, org))))
			select {
			case <-ctx.Done():
			case <-time.After(100 * time.Millisecond):
			}
		}
	}()
	var once sync.Once
	stop = func() { once.Do(func() { cancel(); <-done }) }
	t.Cleanup(stop)
	return claimed, stop
}

// TestRejoinDelivers (r5 findings 3, 4): an older binary rejoining while digests are pending
// deactivates the limits at once and never claims a digest job; while the lease is foreign no
// digest is sent; the next capable leader flushes every digest without tokens and each of the 7
// members is delivered exactly once; rate_limits_inactive fires.
func TestRejoinDelivers(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.addHook(t, e.org, cp, "hook-b", e.rc.URL+"/b")
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			now := time.Now()
			e.digest(t, e.org, cp, "hook", 0, false, now.Add(time.Hour), "m1", "m2", "m3")
			e.digest(t, e.org, cp, "hook-b", 1, false, now.Add(time.Hour), "m4", "m5")
			e.digest(t, e.org, cp, "hook", 0, true, now, "m6", "m7")
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			e.clock.Real()
			e.pass(t, d, w)
			if n := e.digestJobs(t, e.org); n != 1 {
				t.Fatalf("digest jobs %d, want the sending one", n)
			}
			claimed, stopOld := e.oldClaimLoop(t, e.org)
			e.oldMember(t, uuid.New())
			if st := e.q("SELECT state FROM delivery_activation"); st != "deactivated" {
				t.Fatalf("state %s after the rejoin, want deactivated", st)
			}
			e.lease(t) // a foreign holder that never dispatches
			time.Sleep(2 * time.Second)
			if e.rc.Count() != 0 {
				t.Errorf("%d POSTs while the lease is foreign", e.rc.Count())
			}
			e.startWorker(t, nil)
			w2 := e.leader(t)
			e.run(t, d, w2)
			ps := e.rc.Wait(t, 3, 20*time.Second)
			e.quiet(t, 3, time.Second)
			stopOld()
			if claimed.Load() != 0 {
				t.Errorf("the schema-21 claim took %d jobs, want 0", claimed.Load())
			}
			got := alertFingerprints(bodiesOf(t, ps))
			if want := "[m1/0000000000000001 m2/0000000000000002 m3/0000000000000003 m4/0000000000000001 m5/0000000000000002 m6/0000000000000001 m7/0000000000000002]"; fmt.Sprint(got) != want {
				t.Errorf("delivered %v, want %s", got, want)
			}
			wd, err := watchdog.New(watchdog.Options{DB: e.db, Bootstrap: e.org, DeliveryEnabled: true, Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			if err := wd.Pass(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			if n := e.count(t, "SELECT count(*) FROM pipeline_alerts WHERE org_id = $1 AND kind = 'rate_limits_inactive' AND state = 'firing'",
				uuid.UUID(e.org)); n != 1 {
				t.Errorf("rate_limits_inactive firing %d, want 1", n)
			}
		})
	}
}

// statusAnswer answers every request with code and Retry-After ra, counting them.
func statusAnswer(t *testing.T, code int, ra string) (*httptest.Server, *atomic.Int64) {
	t.Helper()
	var n atomic.Int64
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n.Add(1)
		if ra != "" {
			w.Header().Set("Retry-After", ra)
		}
		w.WriteHeader(code)
	}))
	t.Cleanup(s.Close)
	return s, &n
}

// TestDigestOutlivesLifetime (r6/r7 expiry): (a) a digest job no capable worker can claim keeps
// expires_at infinity through three lifetimes of a foreign lease after an older binary rejoined,
// is counted in the backlog all along, and is delivered once a capable leader and worker return;
// (b) once claimed it is an ordinary job: a Retry-After beyond its lifetime ends it expired, its
// members recorded in the job log, and nothing is recreated.
func TestDigestOutlivesLifetime(t *testing.T) {
	const life = 2 * time.Second
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name+"/unclaimable", func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			e.digest(t, e.org, cp, "hook", 0, false, time.Now(), "m1", "m2", "m3")
			d, _ := e.limitDispatcher(t, nil, life)
			e.clock.Real()
			e.pass(t, d, e.leader(t))
			if n := e.digestJobs(t, e.org); n != 1 {
				t.Fatalf("digest jobs %d, want 1", n)
			}
			e.oldMember(t, uuid.New())
			e.lease(t)
			for end := time.Now().Add(3 * life); time.Now().Before(end); time.Sleep(life / 4) {
				if e.q("SELECT (expires_at = 'infinity')::text FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)) != "true" {
					t.Fatal("the unclaimed digest job's expires_at is not infinity")
				}
				a, err := e.db.Activation(itestCtx(t))
				if err != nil {
					t.Fatal(err)
				}
				if a.OpenDigests+a.PendingDigestJobs < 1 {
					t.Fatalf("backlog %+v, want at least 1", a)
				}
			}
			e.startWorker(t, nil)
			e.run(t, d, e.leader(t))
			ps := e.rc.Wait(t, 1, 15*time.Second)
			e.quiet(t, 1, 500*time.Millisecond)
			if got := fmt.Sprint(alertFingerprints(bodiesOf(t, ps))); got != "[m1/0000000000000001 m2/0000000000000002 m3/0000000000000003]" {
				t.Errorf("delivered %s", got)
			}
		})
		t.Run(c.Name+"/retry-after", func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			srv, hits := statusAnswer(t, http.StatusTooManyRequests, "30")
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = srv.URL })
			e.limit(t, cp, 1, Wsec)
			e.activate(t)
			e.digest(t, e.org, cp, "hook", 0, false, time.Now(), "m1", "m2")
			d, _ := e.limitDispatcher(t, nil, life)
			e.clock.Real()
			e.pass(t, d, e.leader(t))
			e.startWorker(t, nil)
			waitFor(t, 15*time.Second, "the digest job to end", func() bool {
				return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NOT NULL", uuid.UUID(e.org)) == 1
			})
			if st := e.q("SELECT status || '/' || last_error FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); st != "expired/retry-after beyond delivery lifetime" {
				t.Errorf("job %s, want expired/retry-after beyond delivery lifetime", st)
			}
			if hits.Load() != 1 {
				t.Errorf("%d sends, want 1", hits.Load())
			}
			if o := e.q("SELECT outcome FROM notification_job_log WHERE org_id = $1", uuid.UUID(e.org)); o != "expired" {
				t.Errorf("job log outcome %q, want expired", o)
			}
			if n := e.count(t, "SELECT count(*) FROM alert_notifications WHERE org_id = $1", uuid.UUID(e.org)); n != 2 {
				t.Errorf("alert_notifications %d, want the 2 members", n)
			}
			time.Sleep(500 * time.Millisecond)
			e.pass(t, d, e.leader(t))
			if n := e.count(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org)) +
				e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); n != 1 {
				t.Errorf("digests and jobs %d after the expiry, want the one job", n)
			}
			if a, err := e.db.Activation(itestCtx(t)); err != nil || a.OpenDigests+a.PendingDigestJobs != 0 {
				t.Errorf("backlog %+v %v, want 0", a, err)
			}
		})
	}
}

// pausedDigest writes a digest of two members, the second of rule r, flushes it into a job and
// returns the rule of the first.
func (e *henv) twoMemberDigest(t *testing.T, cp uuid.UUID, r uuid.UUID) {
	t.Helper()
	id, job := uuid.New(), uuid.New()
	err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.CreateDigest(ctx, store.Digest{ID: id, JobID: job, ContactPointID: cp, IntegrationUID: "hook", IntegrationKind: "webhook",
			Cause: "rate_limit", State: "open", Host: "127.0.0.1", OpenedAt: time.Now(), DueAt: time.Now()}, 1); err != nil {
			return err
		}
		for i, rule := range []uuid.UUID{uuid.New(), r} {
			k := make([]byte, 32)
			copy(k, id[:])
			k[31] = byte(i + 1)
			if _, err := tx.AddDigestMember(ctx, id, k, memberPayload(rule, fmt.Sprintf("m%d", i+1), byte(i+1)), time.Now()); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// TestDigestResumeWake (r8 finding 1): a digest job held because a member's rule is paused is sent
// within 2 s of the resume (not at the 10-minute recheck), its due_at stays infinity and the
// schema-21 claim never takes it.
func TestDigestResumeWake(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 5, Wsec)
			e.activate(t)
			r := e.rule(t, e.org, "paused", nil)
			e.pauseAt(t, r, time.Now())
			e.twoMemberDigest(t, cp, r)
			d, _ := e.limitDispatcher(t, nil, 0)
			e.clock.Real()
			e.pass(t, d, e.leader(t))
			claimed, stopOld := e.oldClaimLoop(t, e.org)
			e.startWorker(t, func(o *notify.Options) { notify.SetPauseRecheck(o, 10*time.Minute) })
			waitFor(t, 15*time.Second, "the digest job held", func() bool {
				return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND last_error = 'rule paused'", uuid.UUID(e.org)) == 1
			})
			time.Sleep(time.Second)
			e.resumeAt(t, r, time.Now())
			resumed := time.Now()
			if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				_, err := tx.WakeHeldJobs(ctx, r, core.DeliveryHeldRulePaused)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			ps := e.rc.Wait(t, 1, 5*time.Second)
			if ps[0].At.Sub(resumed) > 2*time.Second {
				t.Errorf("sent %v after the resume, want within 2 s", ps[0].At.Sub(resumed))
			}
			if e.q("SELECT (due_at = 'infinity')::text FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)) != "true" {
				t.Error("the digest job's due_at is not infinity")
			}
			stopOld()
			if claimed.Load() != 0 {
				t.Errorf("the schema-21 claim took %d jobs", claimed.Load())
			}
		})
	}
}

// TestDigestLifetimeStored (r8 finding 2): a digest job keeps the lifetime in force at its enqueue:
// enqueued under a 2-second lifetime and first claimed after the dispatcher and worker restarted
// with 10 seconds, its expires_at is the claim plus 2 seconds, so a 3-second Retry-After ends it
// expired.
func TestDigestLifetimeStored(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			srv, _ := statusAnswer(t, http.StatusTooManyRequests, "3")
			cp := e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.Hook.URL = srv.URL })
			e.limit(t, cp, 5, Wsec)
			e.activate(t)
			e.digest(t, e.org, cp, "hook", 0, false, time.Now(), "m1")
			d, _ := e.limitDispatcher(t, nil, 2*time.Second)
			e.clock.Real()
			e.pass(t, d, e.leader(t))
			d2, _ := e.limitDispatcher(t, nil, 10*time.Second)
			e.run(t, d2, e.leader(t))
			start := time.Now()
			e.startWorker(t, nil)
			waitFor(t, 15*time.Second, "the digest job to end", func() bool {
				return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NOT NULL", uuid.UUID(e.org)) == 1
			})
			if st := e.q("SELECT status FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); st != "expired" {
				t.Errorf("status %s, want expired", st)
			}
			claim := e.ts(t, "SELECT expires_at - digest_lifetime FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org))
			if e.q("SELECT extract(epoch FROM digest_lifetime)::text FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)) != "2.000000" ||
				claim.Before(start.Add(-time.Second)) || claim.After(time.Now()) {
				t.Errorf("expires_at − lifetime %v, want the first claim after %v", claim, start)
			}
		})
	}
}

// TestDigestPausedPastLifetime (r8 finding 3): a digest job held by a paused member rule past its
// 2-second lifetime ends not sent within delivery lifetime, with exactly one expired row, which names
// the pause (#765), no attempt and no POST, and nothing is created afterwards.
func TestDigestPausedPastLifetime(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 5, Wsec)
			e.activate(t)
			r := e.rule(t, e.org, "paused", nil)
			e.pauseAt(t, r, time.Now())
			e.twoMemberDigest(t, cp, r)
			d, _ := e.limitDispatcher(t, nil, 2*time.Second)
			e.clock.Real()
			e.pass(t, d, e.leader(t))
			e.startWorker(t, func(o *notify.Options) { notify.SetPauseRecheck(o, 500*time.Millisecond) })
			time.Sleep(3 * time.Second)
			waitFor(t, 10*time.Second, "the digest job to expire", func() bool {
				return e.q("SELECT status FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)) == "expired"
			})
			e.pass(t, d, e.leader(t))
			// The row names the pause, so health leaves it out (#765); the job keeps the worker's text.
			if n := e.count(t, "SELECT count(*) FROM notification_deliveries WHERE org_id = $1 AND status = 'expired' AND reason = 'rule paused'",
				uuid.UUID(e.org)); n != 1 {
				t.Errorf("expired rows for the pause %d, want 1", n)
			}
			if why := e.q("SELECT last_error FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); why != "not sent within delivery lifetime" {
				t.Errorf("the job's last_error %q, want not sent within delivery lifetime", why)
			}
			if n := e.count(t, "SELECT count(*) FROM notification_deliveries WHERE org_id = $1 AND attempt >= 1", uuid.UUID(e.org)); n != 0 {
				t.Errorf("attempts %d, want 0", n)
			}
			if n := e.count(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org)) +
				e.count(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); n != 1 {
				t.Errorf("digests and jobs %d, want the one job", n)
			}
			e.quiet(t, 0, 0)
		})
	}
}

// TestRollbackDrain (rollback): removing the contact point's rate limit through the API and the
// host limits (a restart) flushes the open digests within one pass; the status then shows
// openDigests 0, and pendingDigestJobs 0 once they are delivered.
func TestRollbackDrain(t *testing.T) {
	hosts := map[string]RateLimit{"127.0.0.1": {Count: 1, Interval: time.Hour}}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := e.cp(t, e.org, "cp-a", true)
			e.limit(t, cp, 1, 3600)
			e.host(t, cp, "hook", "127.0.0.1")
			e.activate(t)
			rs := e.rules(t, e.org, "r", 3)
			d, _ := e.limitDispatcher(t, hosts, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.clock.Set(t0)
			e.fire(t, e.org, rs...)
			e.passAt(t, d, w, t0.Add(200*time.Millisecond))
			if n := e.count(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1 AND state = 'open'", uuid.UUID(e.org)); n != 1 {
				t.Fatalf("open digests %d, want 1", n)
			}
			svc := contacts.New(e.db, e.sec, e.logger, true, nil)
			body := `{"name":"cp-a","isDefault":true,"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"keep":true}}}],` +
				`"delivery":{"retries":2,"timeoutSeconds":10,"sendResolved":true}}`
			rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), Principal: core.LocalPrincipal, RequestID: "rollback"}
			if _, err := svc.SaveContactPoint(itestCtx(t), rc, "cp-a", 1, []byte(body)); err != nil {
				t.Fatalf("save: %v", err)
			}
			d2, _ := e.limitDispatcher(t, nil, 0)
			e.passAt(t, d2, e.leader(t), t0.Add(time.Second))
			if st := e.limitsStatus(t, e.org); st.OpenDigests != 0 || st.PendingDigestJobs != 1 {
				t.Errorf("after one pass: %+v, want openDigests 0 and pendingDigestJobs 1", st)
			}
			e.startWorker(t, nil)
			e.rc.Wait(t, 2, 15*time.Second)
			waitFor(t, 10*time.Second, "pendingDigestJobs 0", func() bool { return e.limitsStatus(t, e.org).PendingDigestJobs == 0 })
		})
	}
}
