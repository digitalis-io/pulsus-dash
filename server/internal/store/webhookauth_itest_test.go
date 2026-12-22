//go:build itest

package store

import (
	"context"
	"crypto/rand"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The rollback and the receiver_unknown accounting of #602 (code review r1 #1 and #2).

// authIntegrations is a heartbeat-style contact point's integrations: one OAuth2 webhook "hook".
const authIntegrations = `[{"uid":"hook","kind":"webhook","disabled":false,"settings":{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"},` +
	`"urlScheme":"https","auth":{"kind":"oauth2","tokenUrl":"https://idp.example.test/token","clientId":"dash",` +
	`"clientSecret":{"ref":"01890000-0000-7000-8000-0000000000a2"}}}}]`

// oldTx runs fn in a transaction bound to org as a binary of the previous release binds it
// (pulsus_bind_org, no pulsus.caps).
func oldTx(t *testing.T, appURL string, org core.OrgID, fn func(ctx context.Context, tx pgx.Tx, q *dbgen.Queries) error) error {
	t.Helper()
	conn, err := pgx.Connect(itestCtx(t), appURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	return pgx.BeginFunc(itestCtx(t), conn, func(tx pgx.Tx) error {
		if _, err := tx.Exec(itestCtx(t), "SELECT public.pulsus_bind_org($1::uuid, now() - interval '13 months')", org.String()); err != nil {
			return err
		}
		return fn(itestCtx(t), tx, dbgen.New(tx))
	})
}

// TestRollbackHeartbeatEnqueue (#602 code review r1 #1): during a rollback, a previous-release
// leader's ingest transaction enqueues a heartbeat job for an OAuth2 contact point (INSERT …
// RETURNING) next to its ordinary work and commits: the events are consumed and the ordinary job
// is claimed, while the OAuth2 job is never claimed, locked or updated by the previous release
// and is claimed by this one.
func TestRollbackHeartbeatEnqueue(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			tdb := migrated(t, c)
			org := bootstrapOrg(t, tdb)
			authCP, plainCP := uuid.New(), uuid.New()
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at)
				VALUES ($1, $2, 'hb', 'hb', $3::jsonb, '{}', 1, now(), now()), ($1, $4, 'plain', 'plain', '[{"uid":"hook","kind":"webhook","disabled":false,"settings":{}}]', '{}', 1, now(), now())`,
				uuid.UUID(org), authCP, authIntegrations, plainCP)
			rule := uuid.New()
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, kind, idem_key, fencing, body)
				SELECT $1, $2::uuid, 'transition', sha256($2::uuid::text::bytea), 1, '{}'`, uuid.UUID(org), rule)
			hbJob, plainJob := uuid.New(), uuid.New()
			key := func() []byte { k := make([]byte, 32); _, _ = rand.Read(k); return k }
			now := time.Now()
			err := oldTx(t, tdb.AppURL, org, func(ctx context.Context, tx pgx.Tx, q *dbgen.Queries) error {
				// The ingest: events consumed, an ordinary job, and the heartbeat schedule's job.
				if _, err := tx.Exec(ctx, "UPDATE alert_events SET consumed_at = now() WHERE org_id = $1 AND consumed_at IS NULL", uuid.UUID(org)); err != nil {
					return err
				}
				if _, err := q.EnqueueDeliveryJobs(ctx, dbgen.EnqueueDeliveryJobsParams{OrgID: pgUUID(org), Ids: []pgtype.UUID{pgUUID(plainJob)},
					IdemKeys: [][]byte{key()}, ContactPoints: []pgtype.UUID{pgUUID(plainCP)}, IntegrationUids: []string{"hook"}, IntegrationIdxs: []int16{0},
					IntegrationKinds: []string{"webhook"}, Kinds: []string{"notification"}, MaxAttempts: []int64{3}, TimeoutsMs: []int64{5000},
					LifetimesMs: []int64{3600000}, ExpiresAts: []pgtype.Timestamptz{{}}, Fencings: []int64{1}, Payloads: []string{"{}"},
					Digests: []bool{false}, Lineages: []pgtype.UUID{{}}}); err != nil {
					return err
				}
				r, err := q.EnqueueHeartbeatJobs(ctx, dbgen.EnqueueHeartbeatJobsParams{FreshUntil: ts(now.Add(time.Minute)), OrgID: pgUUID(org), Fencing: 1,
					Ids: []pgtype.UUID{pgUUID(hbJob)}, IdemKeys: [][]byte{key()}, ContactPoints: []pgtype.UUID{pgUUID(authCP)}, IntegrationUids: []string{"hook"},
					IntegrationIdxs: []int16{0}, IntegrationKinds: []string{"webhook"}, MaxAttempts: []int64{1}, TimeoutsMs: []int64{5000},
					SendAts: []pgtype.Timestamptz{ts(now.Add(-time.Second))}, EMs: []int64{60000}, Payloads: []string{"{}"}})
				if err == nil && r.Inserted != 1 {
					t.Errorf("heartbeat enqueue inserted %d rows, want 1", r.Inserted)
				}
				return err
			})
			if err != nil {
				t.Fatalf("the previous release's ingest transaction: %v", err)
			}
			if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", uuid.UUID(org)); n != 0 {
				t.Errorf("%d events left unconsumed, want 0", n)
			}
			if v := storetest.QueryString(t, tdb.SuperURL, "SELECT needs_webhook_auth::text FROM delivery_jobs WHERE id = $1", hbJob); v != "true" {
				t.Errorf("heartbeat job needs_webhook_auth %s, want true", v)
			}
			// The previous release's claim and writes never reach the OAuth2 job.
			var claimed []uuid.UUID
			err = oldTx(t, tdb.AppURL, org, func(ctx context.Context, tx pgx.Tx, q *dbgen.Queries) error {
				rows, err := q.ClaimDeliveryJobs(ctx, dbgen.ClaimDeliveryJobsParams{Worker: pgUUID(uuid.New()), OrgID: pgUUID(org), N: 32})
				for _, r := range rows {
					claimed = append(claimed, uuid.UUID(r.ID.Bytes))
				}
				if err != nil {
					return err
				}
				if n, err := q.LockDeliveryJob(ctx, dbgen.LockDeliveryJobParams{OrgID: pgUUID(org), ID: pgUUID(hbJob)}); err != nil || n != 0 {
					t.Errorf("the previous release locked the OAuth2 job (%d rows, %v)", n, err)
				}
				ct, err := tx.Exec(ctx, "UPDATE delivery_jobs SET status = 'failed', done_at = now() WHERE org_id = $1 AND id = $2", uuid.UUID(org), hbJob)
				if err != nil || ct.RowsAffected() != 0 {
					t.Errorf("the previous release updated the OAuth2 job (%d rows, %v)", ct.RowsAffected(), err)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if len(claimed) != 1 || claimed[0] != plainJob {
				t.Errorf("the previous release claimed %v, want only the ordinary job %v", claimed, plainJob)
			}
			// This release claims it.
			d, err := Open(itestCtx(t), tdb.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			var got []ClaimedJob
			if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var err error
				got, err = tx.ClaimDeliveryJobs(ctx, uuid.New(), 32, ClaimOrder{})
				return err
			}); err != nil {
				t.Fatal(err)
			}
			if len(got) != 1 || got[0].ID != hbJob {
				t.Errorf("this release claimed %v, want the OAuth2 heartbeat job", got)
			}
		})
	}
}

// TestReceiverUnknownNewestLost (#602 code review r1 #2): a late outcome of an older attempt keeps
// receiver_unknown while a newer attempt's outcome is lost; the newer attempt's outcome clears it.
func TestReceiverUnknownNewestLost(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			tdb := migrated(t, c)
			org := bootstrapOrg(t, tdb)
			d, err := Open(itestCtx(t), tdb.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			cp, job := uuid.New(), uuid.New()
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at)
				VALUES ($1, $2, 'cp', 'cp', '[{"uid":"hook","kind":"webhook","disabled":false,"settings":{}}]', '{}', 1, now(), now())`, uuid.UUID(org), cp)
			var key [32]byte
			_, _ = rand.Read(key[:])
			tx := func(fn func(ctx context.Context, tx *OrgTx) error) {
				t.Helper()
				if err := d.Tx(itestCtx(t), org, fn); err != nil {
					t.Fatal(err)
				}
			}
			tx(func(ctx context.Context, tx *OrgTx) error {
				_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{{ID: job, IdemKey: key, ContactPointID: cp, IntegrationUID: "hook",
					IntegrationKind: "webhook", Kind: "notification", MaxAttempts: 3, TimeoutMs: 1000, Lifetime: time.Hour, Fencing: 1, Payload: []byte("{}")}})
				return err
			})
			// claimMark claims the job and writes a send mark; it returns the attempt.
			claimMark := func() int64 {
				var attempt int64
				tx(func(ctx context.Context, tx *OrgTx) error {
					js, err := tx.ClaimDeliveryJobs(ctx, uuid.New(), 1, ClaimOrder{})
					if err != nil || len(js) != 1 {
						t.Fatalf("claim: %v, %d jobs", err, len(js))
					}
					attempt, _, err = tx.MarkSendStarted(ctx, job, js[0].ClaimToken, DeliveryAttempt{GroupKey: []byte{1}, RouteID: "root", Fencing: js[0].ClaimToken})
					return err
				})
				storetest.Exec(t, tdb.SuperURL, "UPDATE delivery_jobs SET claim_expires_at = now() - interval '1 second' WHERE id = $1", job)
				return attempt
			}
			flag := func() string {
				return storetest.QueryString(t, tdb.SuperURL, "SELECT receiver_unknown::text FROM delivery_jobs WHERE id = $1", job)
			}
			a1 := claimMark()                               // attempt 1, its claim lost
			a2 := claimMark()                               // the reclaim converts attempt 1; attempt 2, its claim lost too
			tx(func(ctx context.Context, tx *OrgTx) error { // the next reclaim converts attempt 2
				_, err := tx.ClaimDeliveryJobs(ctx, uuid.New(), 1, ClaimOrder{})
				return err
			})
			if flag() != "true" {
				t.Fatalf("receiver_unknown %s after two lost marks, want true", flag())
			}
			tx(func(ctx context.Context, tx *OrgTx) error { // attempt 1's late result
				_, err := tx.FinishAttempt(ctx, job, a1, AttemptOutcome{Status: "retrying", Answered: true, ResponseCode: 503, LatencyMs: 5})
				return err
			})
			if flag() != "true" {
				t.Errorf("receiver_unknown %s after an older attempt's late outcome, want still true (attempt %d is lost)", flag(), a2)
			}
			tx(func(ctx context.Context, tx *OrgTx) error { // attempt 2's late result
				_, err := tx.FinishAttempt(ctx, job, a2, AttemptOutcome{Status: "retrying", Answered: true, ResponseCode: 503, LatencyMs: 5})
				return err
			})
			if flag() != "false" {
				t.Errorf("receiver_unknown %s after the newest lost attempt's outcome, want false", flag())
			}
		})
	}
}
