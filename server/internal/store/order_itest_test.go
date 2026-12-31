//go:build itest

package store

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestOrderSeqFollowsLockOrder (#754, plan review r2 #2): two transactions enqueue a job of one
// order lane. The first starts earlier (its created_at, now(), is earlier) but takes the lane's
// lock after the second committed: its order_seq is the larger, so the lane follows the lock
// order, not the start order. A job without an order key gets no order_seq. The lane's state then
// reads the newer job and an earlier job in flight.
func TestOrderSeqFollowsLockOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-o")
			cp := seedContactPoint(t, d, org, "cp-o")
			lane := sha256.Sum256([]byte("lane"))
			job := func(name string, key []byte) NewDeliveryJob {
				j := newJob(cp, name)
				j.OrderKey = key
				return j
			}
			early, late := job("early", lane[:]), job("late", lane[:])
			started, second := make(chan struct{}), make(chan struct{})
			errs := make(chan error, 1)
			go func() {
				errs <- d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if _, err := tx.ClockNow(ctx); err != nil { // the transaction has started: now() is fixed
						return err
					}
					close(started)
					<-second
					if err := tx.LockOrderLane(ctx, lane[:]); err != nil {
						return err
					}
					_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{early})
					return err
				})
			}()
			<-started
			time.Sleep(50 * time.Millisecond)
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				if err := tx.LockOrderLane(ctx, lane[:]); err != nil {
					return err
				}
				_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{late, job("unordered", nil)})
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			close(second)
			if err := <-errs; err != nil {
				t.Fatal(err)
			}
			if storetest.QueryInt(t, db.SuperURL, `SELECT (e.created_at < l.created_at)::int FROM delivery_jobs e, delivery_jobs l
				WHERE e.id = $1 AND l.id = $2`, early.ID, late.ID) != 1 {
				t.Fatal("the early transaction's job is not the earlier created_at")
			}
			if storetest.QueryInt(t, db.SuperURL, `SELECT (e.order_seq > l.order_seq)::int FROM delivery_jobs e, delivery_jobs l
				WHERE e.id = $1 AND l.id = $2`, early.ID, late.ID) != 1 {
				t.Error("order_seq: want the later lock holder's job after the earlier one's, whatever their start")
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND order_seq IS NOT NULL AND order_key IS NULL",
				uuid.UUID(org)); n != 0 {
				t.Errorf("%d unordered jobs with an order_seq", n)
			}
			var ln OrderLane
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET claim_expires_at = now() + interval '1 minute' WHERE id = $1", late.ID)
				seq := int64(storetest.QueryInt(t, db.SuperURL, "SELECT order_seq FROM delivery_jobs WHERE id = $1", late.ID))
				ln, err = tx.OrderLaneState(ctx, lane[:], seq)
				return err
			})
			if err != nil || !ln.Newer || ln.InFlightUntil != nil {
				t.Errorf("lane at the late job: %+v, %v; want a newer job and none earlier in flight", ln, err)
			}
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				seq := int64(storetest.QueryInt(t, db.SuperURL, "SELECT order_seq FROM delivery_jobs WHERE id = $1", early.ID))
				ln, err = tx.OrderLaneState(ctx, lane[:], seq)
				return err
			})
			if err != nil || ln.Newer || ln.InFlightUntil == nil {
				t.Errorf("lane at the early job: %+v, %v; want no newer job and the late one in flight", ln, err)
			}
		})
	}
}

// testOrder is the claims' order in these tests: "latest" jobs never wait, the others at most 20 s.
var testOrder = ClaimOrder{LatestKinds: []string{"latest"}, PassAfter: 20 * time.Second}

// laneEnv is an organisation of its own with a contact point, for one case of TestClaimInOrder.
type laneEnv struct {
	t   *testing.T
	db  *storetest.TestDB
	d   *Db
	org core.OrgID
	cp  uuid.UUID
}

// add enqueues one job of kind in the lane key and returns its id.
func (l laneEnv) add(name, kind string, key []byte) uuid.UUID {
	l.t.Helper()
	j := newJob(l.cp, name)
	j.IntegrationKind, j.OrderKey = kind, key
	err := l.d.Tx(itestCtx(l.t), l.org, func(ctx context.Context, tx *OrgTx) error {
		_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j})
		return err
	})
	if err != nil {
		l.t.Fatal(err)
	}
	return j.ID
}

func (l laneEnv) set(id uuid.UUID, set string) {
	l.t.Helper()
	storetest.Exec(l.t, l.db.SuperURL, "UPDATE delivery_jobs SET "+set+" WHERE id = $1", id)
}

// claim claims up to 32 jobs and fails unless they are want.
func (l laneEnv) claim(step string, want ...uuid.UUID) {
	l.t.Helper()
	var got []ClaimedJob
	err := l.d.Tx(itestCtx(l.t), l.org, func(ctx context.Context, tx *OrgTx) error {
		var err error
		got, err = tx.ClaimDeliveryJobs(ctx, uuid.New(), 32, testOrder)
		return err
	})
	if err != nil {
		l.t.Fatalf("%s: %v", step, err)
	}
	ids := make([]uuid.UUID, 0, len(got))
	for _, j := range got {
		ids = append(ids, j.ID)
	}
	if len(ids) != len(want) || slices.ContainsFunc(want, func(id uuid.UUID) bool { return !slices.Contains(ids, id) }) {
		l.t.Errorf("%s: claimed %v, want %v", step, ids, want)
	}
}

// TestClaimInOrder (#772 §4.1): the next job of a lane is claimed only once every earlier one is
// finished, or is not due within 20 s. No worker runs, so each case is exact.
func TestClaimInOrder(t *testing.T) {
	const kind = "webhook"
	key, other := sha256.Sum256([]byte("lane")), sha256.Sum256([]byte("another lane"))
	k := key[:]
	for _, tc := range []struct {
		name string
		run  func(l laneEnv)
	}{
		{"a-both-due", func(l laneEnv) {
			m1, m2 := l.add("1", kind, k), l.add("2", kind, k)
			l.claim("both due", m1)
			l.claim("the first claimed")
			l.set(m1, "status = 'delivered', done_at = now(), claim_expires_at = NULL")
			l.claim("the first finished", m2)
		}},
		{"b-claimed", func(l laneEnv) {
			m1 := l.add("1", kind, k)
			l.claim("alone", m1)
			l.add("2", kind, k)
			l.claim("the first claimed")
		}},
		{"c-retry-in-5s", func(l laneEnv) {
			m1 := l.add("1", kind, k)
			l.add("2", kind, k)
			l.set(m1, "due_at = now() + interval '5 seconds'")
			l.claim("the first due in 5 s")
		}},
		{"d-retry-in-60s", func(l laneEnv) {
			m1, m2 := l.add("1", kind, k), l.add("2", kind, k)
			l.set(m1, "due_at = now() + interval '60 seconds'")
			l.claim("the first due in 60 s", m2)
		}},
		{"e-claim-expired", func(l laneEnv) {
			m1 := l.add("1", kind, k)
			l.claim("alone", m1)
			l.add("2", kind, k)
			l.set(m1, "claim_expires_at = now() - interval '1 second'")
			l.claim("the first one's worker died", m1)
		}},
		{"f-gated", func(l laneEnv) {
			m1, m2 := l.add("1", kind, k), l.add("2", kind, k)
			l.set(m2, "due_at = 'infinity', gate_due_at = now()")
			l.set(m1, "due_at = 'infinity', gate_due_at = now() + interval '5 seconds'")
			l.claim("the first gated, due in 5 s")
			l.set(m1, "gate_due_at = now() + interval '60 seconds'")
			l.claim("the first gated, due in 60 s", m2)
		}},
		{"g-other-lane", func(l laneEnv) {
			m1 := l.add("1", kind, other[:])
			l.claim("alone", m1)
			l.claim("another lane, and none", l.add("2", kind, k), l.add("3", kind, nil))
		}},
		{"h-other-organisation", func(l laneEnv) {
			l2 := l
			l2.org = newOrg(l.t, l.db, "org-h2")
			l2.cp = seedContactPoint(l.t, l.d, l2.org, "cp")
			l.add("1", kind, k)
			l2.claim("another organisation's lane", l2.add("2", kind, k))
		}},
		{"i-latest", func(l laneEnv) {
			l.claim("a latest-wins kind", l.add("1", "latest", k), l.add("2", "latest", k))
		}},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(tc.name+"/"+c.Name, func(t *testing.T) {
				db := migrated(t, c)
				d := openApp(t, db)
				org := newOrg(t, db, "org-l")
				tc.run(laneEnv{t: t, db: db, d: d, org: org, cp: seedContactPoint(t, d, org, "cp")})
			})
		}
	}
}

// TestClaimOrderedBacklog (#772 §4.5): 500 lanes, each with 200 finished jobs, one that is due in 10 s
// and one that waits for it. A claim takes none, reads the lanes by their index and stays under 500 ms.
func TestClaimOrderedBacklog(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-b")
			cp := seedContactPoint(t, d, org, "cp")
			storetest.Exec(t, db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx,
				integration_kind, kind, due_at, attempt, max_attempts, timeout_ms, expires_at, status, done_at, fencing, payload, order_key, order_seq)
				SELECT $1, gen_random_uuid(), sha256(convert_to(l || '/' || n, 'UTF8')), $2, 'hook', 0, 'webhook', 'notification', now(),
				CASE WHEN n <= 200 THEN 1 ELSE 0 END, 6, 10000, now() + interval '1 day', CASE WHEN n <= 200 THEN 'delivered' ELSE 'pending' END,
				CASE WHEN n <= 200 THEN now() END, 1, jsonb_build_object('v', 1, 'pad', repeat('x', 1000)), sha256(convert_to('lane' || l, 'UTF8')),
				n * 1000 + l FROM generate_series(1, 500) l, generate_series(1, 202) n`, uuid.UUID(org), cp)
			storetest.Exec(t, db.SuperURL, "ANALYZE delivery_jobs")
			rec := &planRecorder{}
			_, _ = dbgen.New(rec).ClaimDeliveryJobs(itestCtx(t), dbgen.ClaimDeliveryJobsParams{Worker: pgUUID(uuid.New()), OrgID: pgUUID(org), N: 32,
				LatestKinds: testOrder.LatestKinds, PassMs: testOrder.PassAfter.Milliseconds()})
			var plan string
			var took []time.Duration
			for range 5 {
				storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET due_at = now() + interval '10 seconds' WHERE org_id = $1 AND order_seq / 1000 = 201", uuid.UUID(org))
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if plan == "" {
						if err := tx.tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+rec.sql, rec.args...).Scan(&plan); err != nil {
							return err
						}
					}
					t0 := time.Now()
					got, err := tx.ClaimDeliveryJobs(ctx, uuid.New(), 32, testOrder)
					took = append(took, time.Since(t0))
					var jit string
					if err == nil {
						err = tx.tx.QueryRow(ctx, "SELECT current_setting('jit')").Scan(&jit)
					}
					if jit != "off" {
						t.Errorf("jit is %q: with more jobs waiting, each claim would be compiled first", jit)
					}
					if len(got) != 0 {
						t.Errorf("claimed %d jobs, want none: each waits for its lane's retry", len(got))
					}
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			t.Logf("claims of nothing over 500 waiting jobs: %v", took)
			slices.Sort(took)
			if took[2] > 500*time.Millisecond {
				t.Errorf("median claim %v, want at most 500 ms", took[2])
			}
			var doc []struct {
				Plan planNode `json:"Plan"`
			}
			if err := json.Unmarshal([]byte(plan), &doc); err != nil || len(doc) != 1 {
				t.Fatalf("plan %s: %v", plan, err)
			}
			byLane := false
			doc[0].Plan.walk(func(n planNode) { byLane = byLane || n.Index == "delivery_jobs_order" })
			if !byLane {
				t.Errorf("the claim does not read delivery_jobs_order: %s", plan)
			}
		})
	}
}

// TestClaimAfterMute (ADR-0098): jobs that only tell alerts after a mute are claimed after all others, however long they have been due, and at most
// AfterMute of them: in a lane or not, digest jobs and those of owners too.
func TestClaimAfterMute(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-m")
			l := laneEnv{t: t, db: db, d: d, org: org, cp: seedContactPoint(t, d, org, "cp")}
			add := func(name string, marked bool, mod func(j *NewDeliveryJob)) uuid.UUID {
				j := newJob(l.cp, name)
				j.IntegrationKind, j.AfterMute = "webhook", marked
				if mod != nil {
					mod(&j)
				}
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j})
					return err
				}); err != nil {
					t.Fatal(err)
				}
				return j.ID
			}
			lineage := uuid.New()
			digest, owner := func(j *NewDeliveryJob) { j.DigestDue = true }, func(j *NewDeliveryJob) { j.LineageID = &lineage }
			var marked []uuid.UUID
			for i, mod := range []func(*NewDeliveryJob){nil, digest, owner, nil} {
				marked = append(marked, add("marked"+string(rune('a'+i)), true, mod))
			}
			for i, set := range []string{"due_at", "digest_due_at", "gate_due_at", "due_at"} { // the oldest first
				l.set(marked[i], set+" = now() - interval '1 hour' * "+string(rune('9'-i)))
			}
			plain := []uuid.UUID{add("plain", false, nil), add("plain digest", false, digest), add("plain owner", false, owner)}
			claim := func(step string, n, afterMute int, want ...uuid.UUID) {
				t.Helper()
				o := testOrder
				o.AfterMute = afterMute
				var got []ClaimedJob
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) (err error) {
					got, err = tx.ClaimDeliveryJobs(ctx, uuid.New(), n, o)
					return err
				}); err != nil {
					t.Fatalf("%s: %v", step, err)
				}
				ok := len(got) == len(want)
				for _, j := range got {
					ok = ok && slices.Contains(want, j.ID) && j.AfterMute == slices.Contains(marked, j.ID)
				}
				if !ok {
					t.Errorf("%s: claimed %d jobs %+v, want %v", step, len(got), got, want)
				}
			}
			claim("two slots", 2, 2, plain[0], plain[1])
			claim("three slots, one for marked ones", 3, 1, plain[2], marked[0])
			claim("none for marked ones", 32, 0)
			claim("two for marked ones", 32, 2, marked[1], marked[2])
			claim("the rest", 32, 16, marked[3])
		})
	}
}

// TestAfterMuteBehindNew (ADR-0098): a marked message behind one of its lane that isn't, and that still waits, isn't marked: an on-call tool hears only the
// later of the two, which then tells the new alert too.
func TestAfterMuteBehindNew(t *testing.T) {
	key, other := sha256.Sum256([]byte("lane")), sha256.Sum256([]byte("other"))
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-b")
			l := laneEnv{t: t, db: db, d: d, org: org, cp: seedContactPoint(t, d, org, "cp")}
			page := l.add("page", "webhook", key[:])
			marked := func(name string, k []byte) bool {
				j := newJob(l.cp, name)
				j.OrderKey, j.AfterMute = k, true
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j})
					return err
				}); err != nil {
					t.Fatal(err)
				}
				return storetest.QueryString(t, db.SuperURL, "SELECT after_mute::text FROM delivery_jobs WHERE id = $1", j.ID) == "true"
			}
			if marked("behind it", key[:]) {
				t.Error("a message behind a new one is marked")
			}
			if !marked("in another lane", other[:]) || !marked("behind a marked one", other[:]) || !marked("without a lane", nil) {
				t.Error("a message without a new one before it isn't marked")
			}
			l.set(page, "done_at = now(), status = 'delivered'")
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET done_at = now(), status = 'delivered' WHERE order_key = $1", key[:])
			if !marked("once they were sent", key[:]) {
				t.Error("a message after one that was sent isn't marked")
			}
		})
	}
}

// TestClaimPassesMarked (ADR-0098): in a lane an ordinary message passes a marked one that waits, however long that has been due, but not one that is being sent; and a marked one lets a later
// ordinary one go first, unless that is put off.
func TestClaimPassesMarked(t *testing.T) {
	key := sha256.Sum256([]byte("lane"))
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-p")
			l := laneEnv{t: t, db: db, d: d, org: org, cp: seedContactPoint(t, d, org, "cp")}
			first, page, last := l.add("marked", "webhook", key[:]), l.add("page", "webhook", key[:]), l.add("marked too", "webhook", key[:])
			l.set(first, "after_mute = true")
			l.set(last, "after_mute = true")
			claim := func(step string, want ...uuid.UUID) {
				t.Helper()
				o := testOrder
				o.AfterMute = 16
				var got []uuid.UUID
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					js, err := tx.ClaimDeliveryJobs(ctx, uuid.New(), 32, o)
					for _, j := range js {
						got = append(got, j.ID)
					}
					return err
				}); err != nil {
					t.Fatal(err)
				}
				if !slices.Equal(got, want) {
					t.Errorf("%s: claimed %v, want %v", step, got, want)
				}
			}
			const free = "claim_expires_at = NULL"
			claim("all wait", page)
			claim("the page is being sent")
			l.set(page, free+", due_at = now() + interval '1 hour'")
			claim("the page is put off", first)
			l.set(page, "due_at = now()")
			claim("the first is being sent")
			l.set(first, free)
			l.set(page, "status = 'delivered', done_at = now()")
			claim("the page was sent", first)
			l.set(first, "status = 'delivered', done_at = now()")
			claim("the first was sent", last)
		})
	}
}

// TestEnqueueInLane (#790): a job enqueued at a place of its lane keeps that place, once whatever the number of
// inserts, gated when its group routes to owners, and only its organisation sees it. WakeEarlierInLane makes
// the earlier jobs of the lane due that wait for a retry, and no others.
func TestEnqueueInLane(t *testing.T) {
	const paused = "rule paused"
	key := sha256.Sum256([]byte("lane"))
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-e")
			l := laneEnv{t: t, db: db, d: d, org: org, cp: seedContactPoint(t, d, org, "cp")}
			names := []string{"parked", "gated", "paused", "claimed", "due", "refused", "later"}
			ids := map[string]uuid.UUID{}
			for _, n := range names {
				ids[n] = l.add(n, "webhook", key[:])
			}
			seq := int64(storetest.QueryInt(t, db.SuperURL, "SELECT order_seq FROM delivery_jobs WHERE id = $1", ids["refused"]))
			l.set(ids["refused"], "status = 'failed', done_at = now()")

			lineage := uuid.New()
			own, owner := newJob(l.cp, "own"), newJob(l.cp, "own of an owner's group")
			expires := time.Now().Add(3 * time.Hour).Truncate(time.Microsecond)
			for _, j := range []*NewDeliveryJob{&own, &owner} {
				j.OrderKey, j.Lifetime, j.ExpiresAt, j.Payload = key[:], 0, expires, []byte(`{"v":1,"alone":true}`)
			}
			owner.LineageID = &lineage
			created := time.Now().Add(-time.Minute).Truncate(time.Microsecond)
			for i, want := range []int64{2, 0} {
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					n, err := tx.EnqueueInLane(ctx, []LaneJob{{NewDeliveryJob: own, Seq: seq, CreatedAt: created}, {NewDeliveryJob: owner, Seq: seq, CreatedAt: created}})
					if n != want {
						t.Errorf("insert %d: %d jobs, want %d", i+1, n, want)
					}
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			state := `SELECT (order_seq = $2)::text || ' ' || (order_key = $3)::text || ' ' || attempt || ' ' || status || ' ' || (expires_at = $4 AND created_at = $5)::text
				|| ' ' || (due_at <= now())::text || ' ' || coalesce((gate_due_at <= now())::text, 'none') FROM delivery_jobs WHERE id = $1`
			for id, want := range map[uuid.UUID]string{own.ID: "true true 0 pending true true none", owner.ID: "true true 0 pending true false true"} {
				if rs := storetest.QueryRows(t, db.SuperURL, state, id, seq, key[:], expires, created); len(rs) != 1 || rs[0][0] != want {
					t.Errorf("job %s is %v, want %s", id, rs, want)
				}
			}

			const later = "now() + interval '1 hour'"
			l.set(ids["parked"], "due_at = "+later+", last_error = 'send failed'")
			l.set(ids["gated"], "due_at = 'infinity', gate_due_at = "+later)
			l.set(ids["paused"], "due_at = "+later+", last_error = '"+paused+"'")
			l.set(ids["claimed"], "due_at = "+later+", claim_expires_at = "+later)
			l.set(ids["later"], "due_at = "+later)
			l2 := l
			l2.org = newOrg(t, db, "org-e2")
			l2.cp = seedContactPoint(t, d, l2.org, "cp")
			foreign := l2.add("parked", "webhook", key[:])
			l2.set(foreign, "order_seq = 1, due_at = "+later)
			err := d.Tx(itestCtx(t), l2.org, func(ctx context.Context, tx *OrgTx) error {
				if _, ok, err := tx.PreviousInLane(ctx, key[:], seq+1, "stuck"); err != nil || !ok {
					t.Errorf("the other organisation's own job: %v, %v", ok, err)
				}
				var n int
				err := tx.tx.QueryRow(ctx, "SELECT count(*) FROM delivery_jobs WHERE id = $1", own.ID).Scan(&n)
				if n != 0 {
					t.Error("another organisation sees the job")
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				n, err := tx.WakeEarlierInLane(ctx, key[:], seq, false, "", []string{paused})
				if n != 2 {
					t.Errorf("%d jobs woken, want the parked and the gated one", n)
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			got := storetest.QueryRows(t, db.SuperURL, "SELECT id::text FROM delivery_jobs WHERE done_at IS NULL AND least(due_at, gate_due_at) > now()")
			waits := map[string]bool{}
			for _, r := range got {
				waits[r[0]] = true
			}
			for _, id := range []uuid.UUID{ids["paused"], ids["claimed"], ids["later"], foreign} {
				if !waits[id.String()] {
					t.Errorf("job %s was woken", id)
				}
			}
			if len(got) != 4 {
				t.Errorf("%d jobs still wait, want 4", len(got))
			}
			if s := storetest.QueryString(t, db.SuperURL, "SELECT due_at::text FROM delivery_jobs WHERE id = $1", ids["gated"]); s != "infinity" {
				t.Errorf("the gated job is due %s, which a worker of an earlier release would claim", s)
			}
			// The refused job and its own part share a place: the own part is read.
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				p, ok, err := tx.PreviousInLane(ctx, key[:], seq+1, "stuck")
				if !ok || !p.Carries || p.Seq != seq {
					t.Errorf("the job before the later one: %+v, %v; want the own part, not the refused one", p, ok)
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}

// TestWakeEarlierMarked (ADR-0098): after an ordinary message was refused no unfinished job before it in the lane is one after a mute any more, whatever it waits for, also while a worker has it. Due now are those that
// waited for the receiver or for a token of the marked ones; not one of a paused rule, nor one that a worker has. When the refused message was marked itself, all stay as they are but for the retry.
func TestWakeEarlierMarked(t *testing.T) {
	const paused, token = "rule paused", "waiting for a send token"
	key := sha256.Sum256([]byte("lane"))
	for _, c := range storetest.Clusters(t) {
		for _, ordinary := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/ordinary %v", c.Name, ordinary), func(t *testing.T) {
				db := migrated(t, c)
				d := openApp(t, db)
				org := newOrg(t, db, "org-e")
				l := laneEnv{t: t, db: db, d: d, org: org, cp: seedContactPoint(t, d, org, "cp")}
				names := []string{"done", "retry", "token", "paused", "claimed", "plain token", "refused", "later"}
				ids := map[string]uuid.UUID{}
				for _, n := range names {
					ids[n] = l.add(n, "webhook", key[:])
					l.set(ids[n], "after_mute = true, due_at = now() + interval '1 hour'")
				}
				l.set(ids["done"], "status = 'delivered', done_at = now()")
				l.set(ids["retry"], "last_error = 'send failed'")
				l.set(ids["token"], "last_error = '"+token+"'")
				l.set(ids["paused"], "last_error = '"+paused+"'")
				l.set(ids["claimed"], "claim_expires_at = now() + interval '1 hour'")
				l.set(ids["plain token"], "after_mute = false, last_error = '"+token+"'")
				seq := int64(storetest.QueryInt(t, db.SuperURL, "SELECT order_seq FROM delivery_jobs WHERE id = $1", ids["refused"]))
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.WakeEarlierInLane(ctx, key[:], seq, ordinary, token, []string{paused, token})
					return err
				}); err != nil {
					t.Fatal(err)
				}
				got := ""
				for _, n := range names {
					got += n + storetest.QueryString(t, db.SuperURL, "SELECT CASE WHEN after_mute THEN ' marked' ELSE '' END || CASE WHEN due_at <= now() THEN ' due' ELSE '' END FROM delivery_jobs WHERE id = $1", ids[n]) + ", "
				}
				want := "done marked, retry due, token due, paused, claimed, plain token, refused marked, later marked, "
				if !ordinary {
					want = "done marked, retry marked due, token marked, paused marked, claimed marked, plain token, refused marked, later marked, "
				}
				if got != want {
					t.Errorf("got  %s\nwant %s", got, want)
				}
			})
		}
	}
}

// TestDigestIndexReady: a server can tell at its start whether migrate has built the index that the check before each send needs.
func TestDigestIndexReady(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			want := func(when string, want bool) {
				t.Helper()
				if got, err := d.DigestIndexReady(itestCtx(t)); err != nil || got != want {
					t.Errorf("%s: %v, %v; want %v", when, got, err, want)
				}
			}
			want("after migrate", true)
			storetest.Exec(t, db.SuperURL, "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'delivery_jobs_digests'::regclass")
			want("its build broke off", false)
			storetest.Exec(t, db.SuperURL, "DROP INDEX delivery_jobs_digests")
			want("it is missing", false)
		})
	}
}
