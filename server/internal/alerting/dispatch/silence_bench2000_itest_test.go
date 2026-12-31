//go:build itest

package dispatch

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestSilences2000Bench (bench:silences-2000): 2,000 groups with a firing alert, all silenced; the silence ends. The dispatcher runs a pass every 500 ms and
// the worker has its default 16 slots; PagerDuty takes 10 s for each message, or is limited to 30 a minute. All groups must be decided within 90 s, and a
// new page every 5 s of the burst must be on the wire at most 5 s later than one without it. Then 5,000 marked messages wait: a claim takes at most 20 ms at p95.
// Runs only with DASH_BENCH=1.
func TestSilences2000Bench(t *testing.T) {
	if os.Getenv("DASH_BENCH") != "1" {
		t.Skip("bench:silences-2000 runs with DASH_BENCH=1")
	}
	const groups, most, later = 2000, 90 * time.Second, 5 * time.Second
	at := func(d []time.Duration, q float64) time.Duration { return d[int(float64(len(d)-1)*q)] }
	for _, slow := range []bool{true, false} {
		t.Run(map[bool]string{true: "a slow receiver", false: "30 a minute"}[slow], func(t *testing.T) {
			for _, c := range storetest.Clusters(t) {
				t.Run(c.Name, func(t *testing.T) {
					x := newSilEnv(t, c, noWorkerEnv(false, longTiming, ""))
					cp := x.only(t, "pagerduty")
					if slow {
						x.slowly(t, cp, 30)
					} else {
						x.limit(t, cp, 30, 60)
						x.activate(t)
					}
					x.bulk(t, groups)
					x.startWorker(t, func(o *notify.Options) { o.Workers, o.Poll = 16, time.Second })
					// From here on the clock runs, and passes with it, as those of a leader.
					run := func(from int) (stop func()) {
						x.clock.At(x.at(from))
						x.d.o.Budget = defaultBudget
						ctx, cancel := context.WithCancel(context.Background())
						var done sync.WaitGroup
						done.Go(func() {
							for ctx.Err() == nil {
								next := time.Now().Add(500 * time.Millisecond)
								if err := x.d.work(ctx, x.w); err != nil && ctx.Err() == nil {
									t.Errorf("pass: %v", err)
									return
								}
								select {
								case <-ctx.Done():
								case <-time.After(time.Until(next)):
								}
							}
						})
						return func() { cancel(); done.Wait() }
					}
					rules := map[string]uuid.UUID{}
					for _, when := range []string{"Before", "During"} {
						for i := range 16 {
							title := fmt.Sprintf("%s%02d", when, i)
							rules[title] = x.ruleT(t, x.org, strings.ToLower(title), title)
						}
					}
					// pages fires n pages, 5 s apart, and returns how long each took to the wire, sorted.
					pages := func(when string, n int) []time.Duration {
						var out []time.Duration
						for i := range n {
							next := time.Now().Add(5 * time.Second)
							title, start := fmt.Sprintf("%s%02d", when, i), time.Now()
							x.emitL(t, x.org, rules[title], 1, "firing", x.clock.Now(), map[string]string{"app": title})
							out = append(out, x.waitPage(t, title).Sub(start))
							time.Sleep(time.Until(next))
						}
						slices.Sort(out)
						return out
					}
					stop := run(5)
					before := pages("Before", 5)
					stop()
					if slow {
						x.pd.SetDelay(func(int) time.Duration { return 10 * time.Second })
					}

					const h = 3600
					x.silence(t, "all", `{"everything":true}`, 60, 13*h)
					for x.d.o.Budget = passBudget; x.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1 AND look_at IS NOT NULL", uuid.UUID(x.org)) < groups; {
						x.passS(t, 12*h+100)
					}
					stop = run(13*h - 1)
					var all time.Duration
					var counted sync.WaitGroup
					counted.Go(func() {
						for start := time.Now().Add(time.Second); time.Since(start) < 2*most; time.Sleep(250 * time.Millisecond) {
							n := storetest.QueryInt(t, x.tdb.SuperURL, "SELECT count(*) FROM nflog WHERE org_id = $1 AND reason = 'unmuted'", uuid.UUID(x.org))
							if n >= groups {
								all = time.Since(start)
								return
							}
						}
					})
					time.Sleep(3 * time.Second)
					during := pages("During", 16)
					counted.Wait()
					stop()
					waiting := x.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND after_mute", uuid.UUID(x.org))
					t.Logf("bench:silences-2000: %d groups decided in %v; %d messages still wait; a page: before p50 %v max %v, in the burst p50 %v max %v", groups, all.Round(time.Millisecond), waiting,
						at(before, 0.5), at(before, 1), at(during, 0.5), at(during, 1))
					if all == 0 || all > most {
						t.Errorf("bench:silences-2000 MISS: all decided in %v > %v", all, most)
					}
					if more := at(during, 1) - at(before, 0.5); more > later {
						t.Errorf("bench:silences-2000 MISS: a page in the burst takes %v more > %v", more, later)
					}
					if waiting < groups/2 {
						t.Errorf("only %d messages of the burst still waited: nothing is measured", waiting)
					}
				})
			}
		})
	}
	t.Run("claim", func(t *testing.T) {
		for _, c := range storetest.Clusters(t) {
			t.Run(c.Name, func(t *testing.T) {
				x := newSilEnv(t, c, noWorkerEnv(false, silTiming, ""))
				x.podIs(t, 1, "n1", "firing", 0)
				x.pass(t, 0, 1)
				storetest.Exec(t, x.tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind, due_at,
						max_attempts, timeout_ms, expires_at, fencing, payload, order_key, order_seq, after_mute)
					SELECT j.org_id, gen_random_uuid(), sha256(int4send(g)), j.contact_point_id, j.integration_uid, j.integration_idx, j.integration_kind, 'notification',
						now() - interval '1 minute' + g * interval '1 millisecond', 3, 10000, now() + interval '1 day', 1, j.payload, sha256(int4send(g)), nextval('delivery_order_seq'), true
					FROM (SELECT * FROM delivery_jobs WHERE integration_kind = 'webhook' LIMIT 1) j, generate_series(1, 5000) g`)
				storetest.Exec(t, x.tdb.SuperURL, "ANALYZE delivery_jobs")
				var took []time.Duration
				for range 200 {
					if err := x.db.Tx(itestCtx(t), x.org, func(ctx context.Context, tx *store.OrgTx) error {
						start := time.Now()
						_, err := tx.ClaimDeliveryJobs(ctx, uuid.New(), 16, store.ClaimOrder{LatestKinds: []string{"pagerduty"}, PassAfter: 20 * time.Second, AfterMute: 8})
						took = append(took, time.Since(start))
						return err
					}); err != nil {
						t.Fatal(err)
					}
				}
				slices.Sort(took)
				t.Logf("bench:silences-2000: a claim beside 5,000 marked messages: p50 %v, p95 %v, max %v", at(took, 0.5), at(took, 0.95), at(took, 1))
				if p95 := at(took, 0.95); p95 > 20*time.Millisecond {
					t.Errorf("bench:silences-2000 MISS: a claim takes %v at p95 > 20ms", p95)
				}
			})
		}
	})
}
