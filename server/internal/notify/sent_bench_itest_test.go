//go:build itest

package notify_test

import (
	"context"
	"encoding/hex"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestOldNewsBench (DASH_BENCH=1) measures the check before each send (ADR-0086 §10) beside 100,000 finished messages of the integration in 1,000 groups: a single message with nothing newer,
// which is the usual case; one of a group of 2,000 alerts that was told in a digest since; and a digest of 100 groups, when half of their alerts were told since, in the lanes and in another digest, and after a backlog of digests of other groups.
func TestOldNewsBench(t *testing.T) {
	if os.Getenv("DASH_BENCH") != "1" {
		t.Skip("set DASH_BENCH=1")
	}
	eachCluster(t, "cost", func(t *testing.T, e *env) {
		rc := newReceiver(t, status(200))
		cp := e.digestPoint(t, rc.URL, 0)
		start := time.Now().UTC().Truncate(time.Millisecond)
		member := func(g string, alerts int, at time.Time) notify.Notification {
			m := digestMember(1)
			a := m.Alerts[0]
			a.StartsAt = start
			m.GroupKey, m.CollectedAt, m.Alerts = g, &at, nil
			for k := range alerts {
				b := a
				b.Key = hex.EncodeToString([]byte(fmt.Sprintf("%024d", k)))
				b.Labels = map[string]string{"alertname": "PodNotReady", "pulsus_state": "firing", "severity": "SEV2", "pod": fmt.Sprintf("shop-api-7d9f8b6c5-%05d", k), "namespace": "production",
					"cluster": "eu-west-1-prod", "job": "kubernetes-pods", "team": "platform"}
				b.Annotations = map[string]string{"summary": strings.Repeat("The pod is not ready. ", 5), "runbook": "https://runbooks.example.test/pods/not-ready"}
				m.Alerts = append(m.Alerts, b)
			}
			return m
		}
		var lanes [][]byte
		for g := range 1000 {
			lanes = append(lanes, notify.OrderKey(cp, "hook", fmt.Sprint("g", g)))
		}
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind, due_at, attempt, max_attempts, timeout_ms,
			expires_at, status, done_at, created_at, fencing, payload, order_key, order_seq)
			SELECT $1, gen_random_uuid(), sha256(convert_to(l || '/' || n, 'UTF8')), $2, 'hook', 0, 'webhook', 'notification', now(), 1, 6, 10000, now() + interval '1 day', 'delivered', now() - interval '1 hour',
			now() - interval '1 hour', 1, jsonb_build_object('v', 1, 'alerts', '[]'::jsonb, 'pad', repeat('x', 1000)), k, nextval('delivery_order_seq')
			FROM unnest($3::bytea[]) WITH ORDINALITY AS u(k, l), generate_series(1, 100) n`, uuid.UUID(e.org), cp, lanes)
		storetest.Exec(t, e.tdb.SuperURL, "ANALYZE delivery_jobs")
		done := func(id uuid.UUID) { e.set(t, id, "status = 'delivered', done_at = now()") }
		cost := func(what string, of notify.NewsOf, n notify.Notification) {
			t.Helper()
			var took []time.Duration
			olds := 0
			for range 7 {
				if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					t0 := time.Now()
					var groups []string
					var ls [][]byte
					if n.Digest == nil {
						groups = []string{n.GroupKey}
					} else {
						for _, m := range n.Digest.Members {
							groups, ls = append(groups, m.GroupKey), append(ls, notify.OrderKey(cp, "hook", m.GroupKey))
						}
					}
					for _, l := range ls {
						if err := tx.LockOrderLane(ctx, l); err != nil {
							return err
						}
					}
					if _, _, err := tx.GroupsInFlight(ctx, uuid.New(), cp, "hook", groups, ls); err != nil {
						return err
					}
					old, _, err := notify.OldNews(ctx, tx, of, &n)
					took = append(took, time.Since(t0))
					olds = 0
					for _, m := range old {
						for _, o := range m {
							if o {
								olds++
							}
						}
					}
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
			slices.Sort(took)
			t.Logf("%s: median %v, longest %v; %d alerts are old", what, took[3].Round(10*time.Microsecond), took[6].Round(10*time.Microsecond), olds)
			if took[3] > time.Second {
				t.Errorf("%s: %v, want at most a second", what, took[3])
			}
		}
		now := time.Now().UTC().Add(-time.Minute)
		single := func(alerts int) (notify.NewsOf, notify.Notification) {
			return notify.NewsOf{ContactPoint: cp, Integration: "hook", Lane: lanes[0], CreatedAt: now,
				Seq: storetest.QueryInt(t, e.tdb.SuperURL, "SELECT nextval('delivery_order_seq')")}, member("g0", alerts, now)
		}
		of, n := single(2000)
		cost("a message of 2,000 alerts, nothing newer", of, n)
		job, _ := e.digestJobOf(t, cp, "webhook", []notify.Notification{member("g0", 1000, now)})
		done(job)
		cost("the same, and a digest told half of them since", of, n)
		for _, per := range []int{1, 10, 50} {
			var ms []notify.Notification
			for g := range 100 {
				ms = append(ms, member(fmt.Sprint("g", g), per, now))
				ms[g].Seq = storetest.QueryInt(t, e.tdb.SuperURL, "SELECT nextval('delivery_order_seq')")
			}
			n := notify.Notification{GroupKey: "@digest|x", Digest: &model.Digest{Members: ms}}
			of := notify.NewsOf{ContactPoint: cp, Integration: "hook", CreatedAt: now}
			cost(fmt.Sprintf("a digest of 100 groups of %d, nothing newer", per), of, n)
			var next []notify.Notification
			for g := range 100 {
				m := member(fmt.Sprint("g", g), per/2, now)
				next = append(next, m)
				done(e.news(t, cp, m.GroupKey, m.Alerts...))
			}
			job, _ := e.digestJobOf(t, cp, "webhook", next)
			done(job)
			cost(fmt.Sprintf("a digest of 100 groups of %d, half of them told twice since", per), of, n)
			if per < 50 {
				continue
			}
			for d := range 20 { // a backlog of 2,000 groups that was sent before this one
				var ms []notify.Notification
				for g := range 100 {
					ms = append(ms, member(fmt.Sprint("g", 100+(d*100+g)%900, "/", d), per, now))
				}
				job, _ := e.digestJobOf(t, cp, "webhook", ms)
				done(job)
			}
			cost("the same after 20 such digests of other groups were delivered since", of, n)
		}
	})
}
