//go:build itest

package dispatch

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:silence-order (ADR-0098 §4): whatever form the message after a silence has while it waits its turn, nobody hears an end too early, and a receiver's
// last word on an alert is true.

// ends are the ends that the contact point oncall was told.
func (x *silEnv) ends(t *testing.T) int {
	t.Helper()
	n := 0
	for _, m := range x.messages(t, 1) {
		if m == "oncall "+over1 {
			n++
		}
	}
	return n
}

// spent takes n tokens of the contact point's log, at the second s of the leader's clock or, for the worker's, now.
func (x *silEnv) spent(t *testing.T, log string, cp uuid.UUID, n int, at time.Time) {
	t.Helper()
	ts := make([]time.Time, n)
	for i := range ts {
		ts[i] = at
	}
	storetest.Exec(t, x.tdb.SuperURL, `INSERT INTO notify_rate_buckets (org_id, bucket, sent_at, updated_at, fencing) VALUES ($1, $2 || ':' || $3::text || ':hook', $4, now(), 1)
		ON CONFLICT (org_id, bucket) DO UPDATE SET sent_at = EXCLUDED.sent_at`, uuid.UUID(x.org), log, cp.String(), ts)
}

// TestMovedWaits: a told alert has gone to another group in the silence, whose message about it waits, in every form that a message can have. As long as it does,
// the old group doesn't tell the end; once it was sent, it does.
func TestMovedWaits(t *testing.T) {
	const waiting = `org_id = $1 AND done_at IS NULL AND contact_point_id = (SELECT id FROM contact_points WHERE uid = 'second')`
	const frozen = `body = 'x', body_hash = sha256('x')`
	job := func(set string) func(*testing.T, *silEnv) {
		return func(t *testing.T, x *silEnv) {
			t.Helper()
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE delivery_jobs SET "+set+" WHERE "+waiting, uuid.UUID(x.org))
		}
	}
	freeze := func(set string) func(*testing.T, *silEnv) {
		return func(t *testing.T, x *silEnv) {
			t.Helper()
			job(frozen+", "+set)(t, x)
			storetest.Exec(t, x.tdb.SuperURL, "DELETE FROM notify_digests WHERE org_id = $1 AND state = 'sending'", uuid.UUID(x.org))
		}
	}
	// refuse ends the job that waits, as one that was refused, and has fn add what follows it.
	refuse := func(fn func(ctx context.Context, tx *store.OrgTx, was store.NewDeliveryJob, refused uuid.UUID, seq int64) error) func(*testing.T, *silEnv) {
		return func(t *testing.T, x *silEnv) {
			t.Helper()
			id := uuid.MustParse(x.q("SELECT id::text FROM delivery_jobs WHERE "+waiting, uuid.UUID(x.org)))
			was := store.NewDeliveryJob{ID: uuid.New(), ContactPointID: uuid.MustParse(x.q("SELECT contact_point_id::text FROM delivery_jobs WHERE id = $1", id)), IntegrationUID: "hook",
				IntegrationKind: "webhook", Kind: "notification", MaxAttempts: 6, TimeoutMs: 1000, Lifetime: time.Hour, Payload: []byte(x.q("SELECT payload::text FROM delivery_jobs WHERE id = $1", id)), AfterMute: true}
			if x.q("SELECT (order_key IS NOT NULL)::text FROM delivery_jobs WHERE id = $1", id) == "true" {
				was.OrderKey, _ = hex.DecodeString(x.q("SELECT encode(order_key, 'hex') FROM delivery_jobs WHERE id = $1", id))
			}
			was.IdemKey = sha256.Sum256(append([]byte("next"), id[:]...))
			seq := x.n(t, "SELECT coalesce(order_seq, 0) FROM delivery_jobs WHERE id = $1", id)
			freeze("status = 'failed', done_at = now()")(t, x)
			if err := x.db.Tx(itestCtx(t), x.org, func(ctx context.Context, tx *store.OrgTx) error { return fn(ctx, tx, was, id, int64(seq)) }); err != nil {
				t.Fatal(err)
			}
		}
	}
	const held, failed = "last_error = 'waiting for a send token'", "last_error = 'send failed: receiver answered HTTP 503'"
	for _, k := range []struct {
		name   string
		digest bool
		run    func(t *testing.T, x *silEnv)
	}{
		{"waits for a slot", false, func(*testing.T, *silEnv) {}},
		{"held, no longer marked", false, job("after_mute = false, " + held)},
		{"retried, no longer marked", false, job("after_mute = false, " + frozen + ", " + failed + ", due_at = now() + interval '1 hour'")},
		{"own part", false, refuse(func(ctx context.Context, tx *store.OrgTx, was store.NewDeliveryJob, refused uuid.UUID, seq int64) error {
			_, err := tx.EnqueueInLane(ctx, []store.LaneJob{{NewDeliveryJob: was, Seq: seq, CreatedAt: time.Now(), Refused: refused}})
			return err
		})},
		{"digest on its way", true, func(*testing.T, *silEnv) {}},
		{"frozen digest, held", true, freeze(held)},
		{"frozen digest, retried", true, freeze(failed + ", digest_due_at = now() + interval '1 hour'")},
		{"frozen digest, retried, no longer marked", true, freeze("after_mute = false, " + failed + ", digest_due_at = now() + interval '1 hour'")},
		{"rest of a digest", true, func(t *testing.T, x *silEnv) {
			t.Helper()
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE notify_digests SET state = 'open', sealed = true, due_at = $2, job_id = gen_random_uuid() WHERE org_id = $1", uuid.UUID(x.org), x.at(9000))
			x.delivered(t)
		}},
		{"rest of a digest, no longer marked", true, func(t *testing.T, x *silEnv) {
			t.Helper()
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE notify_digests SET state = 'open', sealed = true, due_at = $2, job_id = gen_random_uuid(), cause = 'rate_limit' WHERE org_id = $1", uuid.UUID(x.org), x.at(9000))
			x.delivered(t)
		}},
		{"short form of a digest", true, refuse(func(ctx context.Context, tx *store.OrgTx, was store.NewDeliveryJob, _ uuid.UUID, _ int64) error {
			_, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{was})
			return err
		})},
	} {
		for _, edited := range []bool{false, true} {
			if edited && k.digest {
				continue // a digest's member keeps its key too, and "frozen digest" goes by that
			}
			for _, c := range storetest.Clusters(t) {
				t.Run(fmt.Sprintf("%s/%s/edited %v", c.Name, k.name, edited), func(t *testing.T) {
					t.Parallel()
					x := newSilEnv(t, c, noWorkerEnv(false, silTiming, silTree(silTiming, byState, "")))
					second := uuid.MustParse(x.q("SELECT id::text FROM contact_points WHERE uid = 'second'"))
					if edited { // another integration before the one whose message waits
						x.addHook(t, x.org, second, "gone", x.rc.URL+"/gone")
						storetest.Exec(t, x.tdb.SuperURL, "UPDATE contact_points SET integrations = jsonb_build_array(integrations->1, integrations->0) WHERE id = $1", second)
					}
					x.podIs(t, 1, "n1", "firing", 0)
					x.pass(t, 0, 1)
					x.delivered(t)
					if k.digest {
						x.limit(t, second, 1, 300)
						x.activate(t)
						x.spent(t, "a:i", second, 1, x.at(60))
					}
					x.silence(t, "s", podsScope, 10, 90)
					x.podIs(t, 1, "n1", "nodata", 20)
					x.pass(t, 20, 61, 92)
					if k.digest {
						x.pass(t, 121, 181, 361)
					}
					if edited {
						storetest.Exec(t, x.tdb.SuperURL, "UPDATE delivery_jobs SET status = 'delivered', done_at = now() WHERE org_id = $1 AND integration_uid = 'gone'", uuid.UUID(x.org))
						storetest.Exec(t, x.tdb.SuperURL, "UPDATE contact_points SET integrations = integrations - 0, version = version + 1, updated_at = now() WHERE id = $1", second)
					}
					k.run(t, x)
					s := 93
					if k.digest {
						s = 362
					}
					x.pass(t, s, s+2, s+6, s+15, s+25) // until the next deadline of the new group
					if k.digest {
						x.pass(t, s+31, s+50)
					}
					if n := x.ends(t); n != 0 {
						t.Fatalf("the old group tells the end while the new one's message waits: %q", x.messages(t, 1))
					}
					x.delivered(t)
					storetest.Exec(t, x.tdb.SuperURL, "DELETE FROM notify_digests WHERE org_id = $1", uuid.UUID(x.org))
					x.pass(t, s+85, s+86)
					if n := x.ends(t); n != 1 {
						t.Errorf("after it was sent the old group tells %d ends, want one: %q", n, x.messages(t, 1))
					}
				})
			}
		}
	}
}

// hears are the states of the alerts with the label value in the bodies that the webhook got, in their order.
func (x *silEnv) hears(t *testing.T, name, value string) string {
	t.Helper()
	var out []string
	for _, b := range posted(t, x.rc.Posts()) {
		for _, a := range alertsOf(b) {
			if label(a, name) == value {
				out = append(out, a["status"].(string))
			}
		}
	}
	return strings.Join(out, " ")
}

// sendAll lets a worker send all that waits and comes, over the seconds from until until.
func (x *silEnv) sendAll(t *testing.T, from, until int) {
	t.Helper()
	x.startWorker(t, nil)
	for s := from; s < until; s += 5 {
		x.passS(t, s)
		x.refill(t)
		waitCond(t, "no pending job", func() bool { return x.pendingJobs(t) == 0 })
	}
}

// TestBurstLastWord: the page of an alert waits in a digest of new alerts while an older one collects messages after a mute. When the alert ends, the webhook
// hears that last, whatever else goes on in its group or in another one.
func TestBurstLastWord(t *testing.T) {
	for _, k := range []struct {
		name   string
		second bool // pod 1 fires before, in its group
		run    func(t *testing.T, x *silEnv)
	}{
		{"a second silence in its group ends", true, func(t *testing.T, x *silEnv) {
			x.silence(t, "one", podScope(1), 10, 150)
			x.pass(t, 61, 92)
			x.page(t, "NewA", 93)
			x.page(t, "NewB", 95)
			x.podIs(t, 2, "n2", "firing", 97)
			x.pass(t, 98, 122, 152, 153)
			x.podIs(t, 2, "n2", "resolved", 160)
			x.pass(t, 183)
		}},
		{"an alert of another group ends", false, func(t *testing.T, x *silEnv) {
			x.pass(t, 61, 92)
			rule := uuid.MustParse(x.q(`SELECT m.payload->'alerts'->0->>'ruleId' FROM notify_digest_members m JOIN notify_digests d ON d.id = m.digest_id
				WHERE d.cause = 'after_mute' ORDER BY m.seq LIMIT 1`))
			x.page(t, "NewA", 93)
			x.page(t, "NewB", 95)
			x.podIs(t, 2, "n2", "firing", 97)
			x.pass(t, 98, 122)
			x.emitL(t, x.org, rule, 1, "resolved", x.at(125), map[string]string{"app": "x"})
			x.pass(t, 125, 153)
			x.podIs(t, 2, "n2", "resolved", 160)
			x.pass(t, 183)
		}},
	} {
		t.Run(k.name, func(t *testing.T) {
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
				cp := x.only(t, "webhook")
				if k.second {
					x.podIs(t, 1, "n1", "firing", 0)
				}
				x.bulk(t, 6)
				x.limit(t, cp, 4, 600)
				x.activate(t)
				x.silence(t, "all", `{"everything":true}`, 10, 90)
				k.run(t, x)
				if n := x.n(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1 AND state = 'open'", uuid.UUID(x.org)); n < 2 {
					t.Fatalf("%d digests wait: nothing is tested: %s", n, x.q("SELECT coalesce(string_agg(cause || ' ' || members || ' ' || sealed || ' ' || (due_at - $2), ' | '), '') FROM notify_digests WHERE org_id = $1", uuid.UUID(x.org), x.t0))
				}
				x.delivered(t)
				x.spent(t, "a:i", cp, 4, x.at(100)) // the token for which both digests wait
				x.spent(t, "a:m:i", cp, 2, x.at(100))
				x.sendAll(t, 690, 760)
				if got := x.hears(t, "pod", "shop-2"); !strings.HasSuffix(got, "resolved") {
					t.Errorf("the webhook hears %q of pod 2, want its end last", got)
				}
			})
		})
	}
}

// TestBurstLaneThenDigest: the message after the mute, M1, waits for the only send token, M2 tells a new alert of its group, and M3 its end, which waits in a digest. In whatever order
// they get their tokens, the webhook hears last that the new alert is over.
func TestBurstLaneThenDigest(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
		cp := x.only(t, "webhook")
		x.podIs(t, 1, "n1", "firing", 0)
		x.pass(t, 0, 1)
		x.delivered(t)
		x.limit(t, cp, 1, 300)
		x.activate(t)
		x.silence(t, "one", podScope(1), 10, 90)
		x.pass(t, 61, 92) // M1, with the admission's token
		x.podIs(t, 2, "n2", "firing", 100)
		x.pass(t, 121) // M2
		x.podIs(t, 2, "n2", "resolved", 150)
		x.pass(t, 181) // M3
		storetest.Exec(t, x.tdb.SuperURL, "UPDATE delivery_jobs SET status = 'delivered', done_at = now() WHERE org_id = $1 AND payload->>'reason' = 'unmuted'", uuid.UUID(x.org))
		x.pass(t, 393)
		x.spent(t, "s:i", cp, 1, time.Now().Add(-296*time.Second)) // the next one in some seconds, for all that wait
		x.startWorker(t, nil)
		waitCond(t, "the first", func() bool { return len(x.rc.Posts()) == 1 })
		waitCond(t, "all", func() bool { x.refill(t); return x.pendingJobs(t) == 0 && x.openDigests(t) == 0 })
		if got := x.hears(t, "pod", "shop-2"); !strings.HasSuffix(got, "resolved") {
			t.Errorf("the webhook hears %q of pod 2, want its end last", got)
		}
	})
}

// TestBurstFrozenDigest: the digest after a mute was tried, and waits for its next attempt, when an alert in it ends. The webhook hears the end without waiting for
// the digest, and the digest then doesn't say any more that the alert fires; it says so of the others.
func TestBurstFrozenDigest(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
		cp := x.only(t, "webhook")
		x.bulk(t, 6)
		x.limit(t, cp, 4, 20)
		x.activate(t)
		x.silence(t, "all", `{"everything":true}`, 10, 90)
		x.pass(t, 61, 92)
		app := x.q(`SELECT m.payload->'alerts'->0->'labels'->>'app' FROM notify_digest_members m JOIN notify_digests d ON d.id = m.digest_id WHERE d.cause = 'after_mute' ORDER BY m.seq LIMIT 1`)
		rule := uuid.MustParse(x.q("SELECT m.payload->'alerts'->0->>'ruleId' FROM notify_digest_members m WHERE m.payload->'alerts'->0->'labels'->>'app' = $1", app))
		x.delivered(t)
		x.pass(t, 115)
		x.spent(t, "s:i", cp, 4, time.Now())
		_, stop := x.startWorker(t, nil)
		waitCond(t, "the digest is frozen", func() bool {
			return x.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND after_mute AND body IS NOT NULL AND claim_expires_at IS NULL", uuid.UUID(x.org)) == 1
		})
		stop()
		storetest.Exec(t, x.tdb.SuperURL, `UPDATE delivery_jobs SET digest_due_at = now() + interval '1 hour', attempt = 1, last_error = 'send failed: receiver answered HTTP 503'
			WHERE org_id = $1 AND done_at IS NULL`, uuid.UUID(x.org))
		x.emitL(t, x.org, rule, 1, "resolved", x.at(118), map[string]string{"app": "x"})
		x.startWorker(t, nil)
		for s := 121; s < 200 && x.hears(t, "app", app) == ""; s += 5 {
			x.passS(t, s)
			x.refill(t)
			time.Sleep(300 * time.Millisecond)
		}
		if got := x.hears(t, "app", app); got != "resolved" {
			t.Fatalf("the webhook hears %q while the digest waits, want the end", got)
		}
		storetest.Exec(t, x.tdb.SuperURL, "UPDATE delivery_jobs SET digest_due_at = now() WHERE org_id = $1 AND done_at IS NULL AND digest_due_at > now()", uuid.UUID(x.org))
		waitCond(t, "the digest is sent", func() bool { x.refill(t); return x.pendingJobs(t) == 0 })
		if got := x.hears(t, "app", app); got != "resolved" {
			t.Errorf("the webhook hears %q in the end, want that the alert is over", got)
		}
		others := 0
		for _, b := range posted(t, x.rc.Posts()) {
			for _, a := range alertsOf(b) {
				if a["status"] == "firing" {
					others++
				}
			}
		}
		if others != 3 {
			t.Errorf("the digest tells %d other alerts, want 3", others)
		}
		// The history says what was sent.
		if n := x.n(t, `SELECT count(*) FROM alert_notifications n JOIN delivery_jobs j ON j.org_id = n.org_id AND j.id = n.job_id WHERE n.org_id = $1 AND n.rule_id = $2 AND n.sent_as = 'firing'
			AND j.payload->'digest' IS NOT NULL`, uuid.UUID(x.org), rule); n != 0 {
			t.Error("the history says that the digest told the alert as firing")
		}
	})
}

// TestAfterMuteOnce: at an integration a message is marked only as long as nothing else of its group waits there without a mark, single or in a digest.
func TestAfterMuteOnce(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
		cp := x.only(t, "webhook")
		x.podIs(t, 1, "n1", "firing", 0)
		x.pass(t, 0, 1)
		x.delivered(t)
		x.limit(t, cp, 4, 600)
		x.activate(t)
		x.spent(t, "a:i", cp, 4, x.at(60))
		x.silence(t, "s", podScope(1), 10, 90)
		x.podIs(t, 2, "n2", "firing", 20)
		x.pass(t, 61, 92)
		if got := x.q("SELECT coalesce(string_agg(cause || ':' || members, ' ' ORDER BY cause), '') FROM notify_digests WHERE org_id = $1 AND state = 'open'", uuid.UUID(x.org)); got != "rate_limit:2" {
			t.Errorf("digests %q, want both messages of the group in one of new alerts", got)
		}
	})
}

// TestAskedMoves: a copy that another group waits for goes on to a third one, by the policy, before its group was decided: it still counts as one that may be new.
func TestAskedMoves(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			x := newSilEnv(t, c, noWorkerEnv(false, longTiming, ""))
			x.podIs(t, 1, "n1", "firing", 0)
			x.pass(t, 0)
			if err := x.db.Tx(itestCtx(t), x.org, func(ctx context.Context, tx *store.OrgTx) error {
				if err := tx.MarkDispatcher(ctx); err != nil {
					return err
				}
				return tx.ExecForTest(ctx, "UPDATE notify_alerts SET muted_by = 'asked' WHERE org_id = $1", uuid.UUID(x.org))
			}); err != nil {
				t.Fatal(err)
			}
			x.route(t, x.d, x.w, x.org, silTree(longTiming, podTo("shop-1"), ""))
			got := x.q(`SELECT coalesce(string_agg(coalesce(a.muted_by, 'none'), ' '), '') FROM notify_alerts a JOIN notify_groups g USING (org_id, group_hash)
				WHERE a.org_id = $1 AND a.ends_at IS NULL AND g.receiver_ref LIKE '%second%'`, uuid.UUID(x.org))
			if got != askedMark {
				t.Errorf("the copy in the new group is marked %q, want asked", got)
			}
		})
	}
}
