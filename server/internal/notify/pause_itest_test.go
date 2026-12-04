//go:build itest

package notify_test

import (
	"context"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// seedRule inserts a live rule of the organisation (superuser SQL) and returns its id.
func (e *env) seedRule(t *testing.T) uuid.UUID {
	t.Helper()
	id := uuid.New()
	storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", uuid.UUID(e.org))
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, gen_random_uuid(), 'Paused rule', 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`,
		uuid.UUID(e.org), id, "r-"+id.String()[:8])
	spec, err := os.ReadFile("../../../wire/fixtures/alert-rule-spec/valid-standalone.json")
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
		VALUES ($1, $2, 1, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui')`, uuid.UUID(e.org), id, string(spec))
	return id
}

// TestDeliveryHeldWhilePaused (#632 review r1 #2): a notification whose first attempt was rate
// limited falls due again after its rule was paused: the worker checks the rule before marking
// the attempt, sends nothing and defers the job (no attempt row, last_error "rule paused"); after
// the resume the retry is sent once with the same key.
func TestDeliveryHeldWhilePaused(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					w.Header().Set("Retry-After", "2")
					w.WriteHeader(http.StatusTooManyRequests)
					return
				}
				w.WriteHeader(http.StatusOK)
			})
			rule := e.seedRule(t)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.Alerts[0].RuleID = rule
			id, key := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			e.start(t, wopts{pauseRecheck: 500 * time.Millisecond})
			waitFor(t, 30*time.Second, "the rate-limited attempt", func() bool { return rc.count() == 1 })
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", rule)
			time.Sleep(4 * time.Second) // past the 2 s Retry-After, several rechecks
			if got := rc.count(); got != 1 {
				t.Fatalf("receiver got %d requests while the rule was paused, want 1 (the attempt before the pause)", got)
			}
			if js := e.job(t, id); js.status != "pending" || js.lastErr != "rule paused" || js.attempt != 1 {
				t.Fatalf("job while paused %+v, want pending, last_error rule paused, attempt 1", js)
			}
			if rows := e.rows(t, id); len(rows) != 1 {
				t.Fatalf("rows while paused %+v, want the one rate-limited attempt", rows)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = false WHERE id = $1", rule)
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if js := e.job(t, id); js.status != "delivered" || rc.count() != 2 || rc.keys()[quotedKey(key)] != 2 {
				t.Fatalf("after the resume: job %+v, %d requests, keys %v; want delivered, 2 with one key", js, rc.count(), rc.keys())
			}
		})
	}
}

// TestPauseSerialisesWithMark (#632 review r2 R1-2): the worker's rule read in the mark
// transaction and SetPaused's row lock serialise. (a) A pause issued while a mark is in flight
// commits only after the mark commits (that attempt is sent). (b) A mark that starts while a pause
// holds the rule waits for it, reads paused and sends nothing.
func TestPauseSerialisesWithMark(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			rule := e.seedRule(t)
			uid := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM alert_rules WHERE id = $1", rule)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			svc := rules.New(e.db, nil)
			rctx := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-mark", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}

			// (a) The mark first.
			var mu sync.Mutex
			var order []string
			pauseDone := make(chan error, 1)
			first := true
			at := func(p notify.HookPoint, _ *notify.HookInfo) bool {
				if p != notify.HookInMark {
					return true
				}
				mu.Lock()
				run := first
				first = false
				mu.Unlock()
				if run {
					go func() {
						_, err := svc.SetPaused(context.Background(), rctx, uid, 1, core.PauseOn)
						mu.Lock()
						order = append(order, "pause")
						mu.Unlock()
						pauseDone <- err
					}()
					time.Sleep(time.Second) // the pause is issued and waits on the rule row
					mu.Lock()
					order = append(order, "mark")
					mu.Unlock()
				}
				return true
			}
			n := notifytest.Fixture(1)
			n.Alerts[0].RuleID = rule
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			w := e.start(t, wopts{at: at, pauseRecheck: 300 * time.Millisecond})
			if err := <-pauseDone; err != nil {
				t.Fatalf("pause: %v", err)
			}
			mu.Lock()
			got := strings.Join(order, ",")
			mu.Unlock()
			if got != "mark,pause" {
				t.Fatalf("commit order %s, want mark,pause (the pause waits for the mark)", got)
			}
			waitFor(t, 30*time.Second, "the marked job to finish", e.done(t, id))
			if rc.count() != 1 {
				t.Fatalf("receiver got %d requests, want 1 (the attempt marked before the pause)", rc.count())
			}
			w.stop()

			// (b) The pause first: it holds the rule row (as SetPaused does) while a job is claimed.
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = false WHERE id = $1", rule)
			s := storetest.OpenSession(t, e.tdb.SuperURL)
			for _, q := range []string{"BEGIN", "SELECT id::text FROM alert_rules WHERE id = '" + rule.String() + "' FOR UPDATE",
				"UPDATE alert_rules SET paused = true WHERE id = '" + rule.String() + "'"} {
				if _, err := s.Rows(q); err != nil {
					t.Fatalf("%s: %v", q, err)
				}
			}
			id2, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			e.start(t, wopts{pauseRecheck: 300 * time.Millisecond})
			time.Sleep(2 * time.Second)
			if rc.count() != 1 {
				t.Fatalf("receiver got %d requests while the pause held the rule, want 1", rc.count())
			}
			if _, err := s.Rows("COMMIT"); err != nil {
				t.Fatal(err)
			}
			waitFor(t, 10*time.Second, "the job to be held", func() bool { return e.job(t, id2).lastErr == "rule paused" })
			time.Sleep(time.Second)
			if rc.count() != 1 || len(e.rows(t, id2)) != 0 {
				t.Fatalf("after the pause committed: %d requests, rows %+v; want 1 and none for the held job", rc.count(), e.rows(t, id2))
			}
		})
	}
}

// TestPausedJobUntilExpiry (#632 review r2 N2, r3 N2): with a 4 s lifetime and a 10 s recheck, a
// held job is deferred to its expires_at. Paused through it, it ends expired, never before its
// expires_at; resumed before it, the resume route wakes the job and it is delivered once.
func TestPausedJobUntilExpiry(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			rule := e.seedRule(t)
			uid := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM alert_rules WHERE id = $1", rule)
			svc := rules.New(e.db, nil)
			rctx := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-expiry", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			res, err := svc.SetPaused(context.Background(), rctx, uid, 1, core.PauseOn)
			if err != nil {
				t.Fatal(err)
			}
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.Alerts[0].RuleID = rule
			e.start(t, wopts{pauseRecheck: 10 * time.Second})

			// Paused through expiry.
			idB, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, Lifetime: 4 * time.Second})
			waitFor(t, 10*time.Second, "job B to be held", func() bool { return e.job(t, idB).lastErr == core.DeliveryHeldRulePaused })
			if js := e.job(t, idB); js.status != "pending" {
				t.Fatalf("job B %+v, want pending", js)
			}
			waitFor(t, 30*time.Second, "job B to expire", e.done(t, idB))
			if js := e.job(t, idB); js.status != "expired" {
				t.Fatalf("job B %+v, want expired", js)
			}
			if early := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (done_at < expires_at)::text FROM delivery_jobs WHERE id = $1", idB); early != "false" {
				t.Fatal("job B ended before its expires_at")
			}

			// Resumed before expiry: the resume wakes the job deferred to its expires_at.
			idA, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, Lifetime: 4 * time.Second})
			waitFor(t, 10*time.Second, "job A to be held", func() bool { return e.job(t, idA).lastErr == core.DeliveryHeldRulePaused })
			if _, err := svc.SetPaused(context.Background(), rctx, uid, res.Rule.ETag, core.PauseOff); err != nil {
				t.Fatal(err)
			}
			waitFor(t, 10*time.Second, "job A to finish", e.done(t, idA))
			if js := e.job(t, idA); js.status != "delivered" || rc.count() != 1 {
				t.Fatalf("job A %+v with %d requests, want delivered once", js, rc.count())
			}
		})
	}
}

// TestHeldJobExpiryOnDatabaseClock (#632 review r3 R3-3, r4/r5 R4-3): the worker's pool has one
// connection. Armed after the worker has started, the hook at a claim pass's entry (after the
// organisation lookup) enqueues a held job with a 6 s lifetime and then takes that connection for
// 4 s, so the claim waits for its connection longer than half the job's remaining lifetime: its
// local start predates the claim's database time by that wait. The job is held (pending) after the
// claim, and ends expired no earlier than its expires_at: the expiry is decided on the database
// clock.
func TestHeldJobExpiryOnDatabaseClock(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			rule := e.seedRule(t)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", rule)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.Alerts[0].RuleID = rule
			db, err := store.Open(context.Background(), e.tdb.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			var armed atomic.Bool
			jobs := make(chan uuid.UUID, 1)
			var entered time.Time
			at := func(p notify.HookPoint, _ *notify.HookInfo) bool {
				if p != notify.HookClaimStart || !armed.CompareAndSwap(true, false) {
					return true
				}
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, Lifetime: 6 * time.Second})
				held := make(chan struct{})
				go func() {
					_ = db.Tx(context.Background(), e.org, func(context.Context, *store.OrgTx) error {
						close(held)
						time.Sleep(4 * time.Second) // > half of the 6 s lifetime
						return nil
					})
				}()
				<-held
				entered = time.Now()
				jobs <- id
				return true
			}
			e.start(t, wopts{db: db, at: at, pauseRecheck: 10 * time.Second})
			armed.Store(true)
			var id uuid.UUID
			select {
			case id = <-jobs:
			case <-time.After(15 * time.Second):
				t.Fatal("no claim pass reached the hook")
			}
			waitFor(t, 15*time.Second, "the delayed claim", func() bool {
				js := e.job(t, id)
				return js.token > 0 && (js.lastErr != "NULL" || js.status != "pending")
			})
			if waited := time.Since(entered); waited < 3*time.Second {
				t.Fatalf("the claim waited %v for its connection, want more than half the lifetime", waited)
			}
			if js := e.job(t, id); js.status != "pending" || js.lastErr != core.DeliveryHeldRulePaused {
				t.Fatalf("job after the delayed claim %+v, want pending and held", js)
			}
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if js := e.job(t, id); js.status != "expired" || rc.count() != 0 {
				t.Fatalf("job %+v with %d requests, want expired, unsent", js, rc.count())
			}
			if early := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (done_at < expires_at)::text FROM delivery_jobs WHERE id = $1", id); early != "false" {
				t.Fatal("the held job ended before its expires_at")
			}
		})
	}
}

// TestResumeWakesIdleWorker (#632 review r4 N2): the worker polls every 10 s and listens on
// dash_delivery_jobs; a held job has 4 s of lifetime left when the rule is resumed. The resume
// wakes it and notifies the workers at commit, so it is delivered once, before its expiry.
func TestResumeWakesIdleWorker(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			if err := e.db.UseLeaseURL(context.Background(), e.tdb.AppURL); err != nil {
				t.Fatal(err)
			}
			rc := newReceiver(t, status(200))
			rule := e.seedRule(t)
			uid := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM alert_rules WHERE id = $1", rule)
			svc := rules.New(e.db, nil)
			rctx := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-wake", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			res, err := svc.SetPaused(context.Background(), rctx, uid, 1, core.PauseOn)
			if err != nil {
				t.Fatal(err)
			}
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.Alerts[0].RuleID = rule
			e.start(t, wopts{poll: 10 * time.Second, pauseRecheck: 10 * time.Second})
			time.Sleep(time.Second) // the worker is idle, listening
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, Lifetime: 5 * time.Second})
			waitFor(t, 3*time.Second, "the job to be held", func() bool { return e.job(t, id).lastErr == core.DeliveryHeldRulePaused })
			left := time.Until(time.Unix(0, int64(e.job(t, id).expires*1e9)))
			if left < 3*time.Second {
				t.Fatalf("%v left after the hold, want about 4 s", left)
			}
			if _, err := svc.SetPaused(context.Background(), rctx, uid, res.Rule.ETag, core.PauseOff); err != nil {
				t.Fatal(err)
			}
			waitFor(t, left, "the woken job to finish", e.done(t, id))
			if js := e.job(t, id); js.status != "delivered" || rc.count() != 1 {
				t.Fatalf("job %+v with %d requests, want delivered once", js, rc.count())
			}

			// #632 review r5 R5-2: a held job already due (its due_at passed just after the idle
			// worker's poll) and expiring before the next poll: the resume still wakes the worker.
			res, err = svc.SetPaused(context.Background(), rctx, uid, res.Rule.ETag+1, core.PauseOn)
			if err != nil {
				t.Fatal(err)
			}
			id2, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, Lifetime: 5 * time.Second})
			waitFor(t, 3*time.Second, "job 2 to be held", func() bool { return e.job(t, id2).lastErr == core.DeliveryHeldRulePaused })
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() - interval '1 second' WHERE id = $1", id2)
			left = time.Until(time.Unix(0, int64(e.job(t, id2).expires*1e9)))
			if _, err := svc.SetPaused(context.Background(), rctx, uid, res.Rule.ETag, core.PauseOff); err != nil {
				t.Fatal(err)
			}
			waitFor(t, left, "the already-due job to finish", e.done(t, id2))
			if js := e.job(t, id2); js.status != "delivered" || rc.count() != 2 {
				t.Fatalf("job 2 %+v with %d requests in all, want delivered once more", js, rc.count())
			}
		})
	}
}
