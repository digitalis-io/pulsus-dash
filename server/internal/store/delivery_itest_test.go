//go:build itest

package store

import (
	"context"
	"crypto/sha256"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// seedContactPoint inserts a live contact point of org through the app role.
func seedContactPoint(t *testing.T, d *Db, org core.OrgID, uid string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	now := time.Now().UTC()
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		return tx.InsertContactPoint(ctx, ContactPointRow{ID: id, UID: uid, Name: uid,
			Integrations: []byte(`[{"uid":"hook","kind":"webhook","settings":{}}]`), Delivery: []byte(`{"retries":5,"timeoutSeconds":10,"sendResolved":true}`),
			Version: 1, CreatedAt: now, UpdatedAt: now})
	})
	if err != nil {
		t.Fatalf("insert contact point: %v", err)
	}
	return id
}

func newJob(cp uuid.UUID, name string) NewDeliveryJob {
	return NewDeliveryJob{ID: uuid.New(), IdemKey: sha256.Sum256([]byte(name)), ContactPointID: cp, IntegrationUID: "hook",
		IntegrationKind: "webhook", Kind: "notification", MaxAttempts: 6, TimeoutMs: 10000, Lifetime: 24 * time.Hour, Fencing: 1, Payload: []byte(`{"v":1}`)}
}

// enqueue enqueues n due jobs of org and returns their ids.
func enqueue(t *testing.T, d *Db, org core.OrgID, cp uuid.UUID, n int) []uuid.UUID {
	t.Helper()
	var jobs []NewDeliveryJob
	var ids []uuid.UUID
	for i := range n {
		j := newJob(cp, org.String()+"/"+string(rune('a'+i)))
		jobs = append(jobs, j)
		ids = append(ids, j.ID)
	}
	var got int64
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		var err error
		got, err = tx.EnqueueDeliveryJobs(ctx, jobs)
		return err
	})
	if err != nil || got != int64(n) {
		t.Fatalf("enqueue = %d, %v; want %d", got, err, n)
	}
	return ids
}

// TestDeliveryClaimTenancy: claims, finalisers and the lost-mark conversion of one organisation
// never touch another's jobs; alerting_org_ids() returns ids only (T11-003).
func TestDeliveryClaimTenancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			cpA, cpB := seedContactPoint(t, d, a, "cp-a"), seedContactPoint(t, d, b, "cp-b")
			idsA := enqueue(t, d, a, cpA, 5)
			idsB := enqueue(t, d, b, cpB, 5)
			worker := uuid.New()
			var claimed []ClaimedJob
			err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				var err error
				claimed, err = tx.ClaimDeliveryJobs(ctx, worker, 32, ClaimOrder{})
				return err
			})
			if err != nil || len(claimed) != 5 {
				t.Fatalf("claim in A = %d jobs, %v; want 5", len(claimed), err)
			}
			mine := map[uuid.UUID]bool{}
			for _, id := range idsA {
				mine[id] = true
			}
			for _, j := range claimed {
				if !mine[j.ID] || j.ClaimToken != 1 || j.Lost {
					t.Errorf("claimed %v token %d lost %v; want one of A's jobs, token 1, not lost", j.ID, j.ClaimToken, j.Lost)
				}
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND claim_token <> 0", uuid.UUID(b)); n != 0 {
				t.Errorf("%d of B's jobs claimed, want 0", n)
			}
			err = d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				for _, id := range idsB {
					var total int64
					for _, f := range []func() (int64, error){
						func() (int64, error) { return tx.FinishDeliveryJob(ctx, id, 0, "failed", "x") },
						func() (int64, error) { return tx.RetryDeliveryJob(ctx, id, 0, time.Second, "x") },
						func() (int64, error) { return tx.ReleaseDeliveryJob(ctx, id, 0) },
						func() (int64, error) { return tx.SetDeliveryJobBody(ctx, id, 0, []byte("{}"), sha256.Sum256(nil), "") },
						func() (int64, error) { return tx.FinishAttempt(ctx, id, 1, AttemptOutcome{Status: "failed"}) },
					} {
						n, err := f()
						if err != nil {
							return err
						}
						total += n
					}
					if ok, err := tx.MarkLostUnknown(ctx, id); err != nil || ok {
						t.Errorf("MarkLostUnknown(B's job) from A = %v, %v; want false", ok, err)
					}
					if _, ok, err := tx.MarkSendStarted(ctx, id, 0, DeliveryAttempt{JobID: id, Status: "in_flight", GroupKey: []byte("g"), RouteID: "r", RoutePath: []string{}}); err != nil || ok {
						t.Errorf("MarkSendStarted(B's job) from A = %v, %v; want not ok", ok, err)
					}
					if total != 0 {
						t.Errorf("finalisers on B's job %v from A changed %d rows, want 0", id, total)
					}
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND (status <> 'pending' OR attempt <> 0)", uuid.UUID(b)); n != 0 {
				t.Errorf("%d of B's jobs changed, want 0", n)
			}
			var seen int
			err = d.Tx(itestCtx(t), b, func(ctx context.Context, tx *OrgTx) error {
				jobs, err := tx.ClaimDeliveryJobs(ctx, worker, 32, ClaimOrder{})
				for _, j := range jobs {
					if mine[j.ID] {
						seen++
					}
				}
				if len(jobs) != 5 {
					t.Errorf("claim in B = %d jobs, want B's 5", len(jobs))
				}
				return err
			})
			if err != nil || seen != 0 {
				t.Errorf("Tx(B) claimed %d of A's jobs, %v; want 0", seen, err)
			}
			cols := storetest.QueryRows(t, db.SuperURL, `SELECT pg_catalog.format_type(p.prorettype, NULL), p.proretset::text, p.prosecdef::text
				FROM pg_proc p WHERE p.proname = 'alerting_org_ids'`)
			if len(cols) != 1 || cols[0][0] != "uuid" || cols[0][1] != "true" || cols[0][2] != "true" {
				t.Errorf("alerting_org_ids() signature %v, want SETOF uuid, security definer", cols)
			}
			ids, err := d.AlertingOrgIDs(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			got := map[core.OrgID]bool{}
			for _, id := range ids {
				got[id] = true
			}
			if !got[a] || !got[b] || !got[bootstrapOrg(t, db)] || len(got) != 3 {
				t.Errorf("AlertingOrgIDs = %v, want A, B and the bootstrap organisation", ids)
			}
			if n := storetest.QueryInt(t, db.AppURL, "SELECT count(*) FROM orgs"); n != 0 {
				t.Errorf("a plain SELECT on orgs as the app role sees %d rows, want 0", n)
			}
		})
	}
}

// TestEnqueueIdempotent: a job enqueued twice under one key is one row (T16-038).
func TestEnqueueIdempotent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := bootstrapOrg(t, db)
			cp := seedContactPoint(t, d, org, "cp")
			j := newJob(cp, "once")
			var first, second int64
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var err error
				first, err = tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j})
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			j2 := j
			j2.ID = uuid.New()
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var err error
				second, err = tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j2})
				return err
			})
			if err != nil || first != 1 || second != 0 {
				t.Errorf("enqueue twice = %d, %d, %v; want 1, 0", first, second, err)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs"); n != 1 {
				t.Errorf("%d rows, want 1", n)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE expires_at BETWEEN now() + interval '23 hours' AND now() + interval '25 hours' AND due_at <= now()"); n != 1 {
				t.Errorf("expires_at not now() + lifetime or due_at not now()")
			}
		})
	}
}

// TestGateOwnerTrigger (#703 §3.1, r5 #1, #3): the roll barrier keeps every gated row (an owner job,
// or a digest job inserted with an owner member) at due_at 'infinity' with send_at and
// digest_due_at NULL, whichever statement writes it, any finite due written moving into
// gate_due_at (the earliest); an ungated row is untouched.
func TestGateOwnerTrigger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-a")
			cp := seedContactPoint(t, d, org, "cp-a")
			ctx := itestCtx(t)
			lineage := uuid.New()
			insert := func(name string, lin *uuid.UUID, digest bool) uuid.UUID {
				t.Helper()
				j := newJob(cp, name)
				j.LineageID, j.DigestDue = lin, digest
				if digest {
					j.Lifetime = time.Hour
				}
				if err := d.Tx(ctx, org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j})
					return err
				}); err != nil {
					t.Fatalf("enqueue %s: %v", name, err)
				}
				return j.ID
			}
			q := func(sql string, args ...any) string {
				t.Helper()
				return storetest.QueryString(t, db.SuperURL, sql, args...)
			}
			gated := func(what string, id uuid.UUID, gate time.Time) {
				t.Helper()
				got := q(`SELECT (due_at = 'infinity')::text || '|' || (send_at IS NULL)::text || '|' || (digest_due_at IS NULL)::text || '|' ||
					(gate_due_at = $2)::text FROM delivery_jobs WHERE id = $1`, id, gate)
				if got != "true|true|true|true" {
					t.Errorf("%s: due infinity|send null|digest null|gate = %s: %s (gate %s)", what, gate.Format(time.RFC3339Nano), got,
						q("SELECT gate_due_at::text FROM delivery_jobs WHERE id = $1", id))
				}
			}
			base := time.Now().UTC().Truncate(time.Millisecond)
			at := func(d time.Duration) time.Time { return base.Add(d) }
			g := insert("g", &lineage, false)
			if got := q(`SELECT (due_at = 'infinity')::text || '|' || (gate_due_at BETWEEN now() - interval '1 minute' AND now() + interval '1 minute')::text || '|' ||
				(gate_expires_at = expires_at AND isfinite(expires_at))::text || '|' || (lineage_id = $2)::text FROM delivery_jobs WHERE id = $1`, g, lineage); got != "true|true|true|true" {
				t.Errorf("insert: %s, want due infinity, gate now, gate_expires_at = expires_at, lineage", got)
			}
			far := at(time.Hour)
			push := func() {
				t.Helper()
				storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET gate_due_at = $2 WHERE id = $1", g, far)
			}
			push()
			gated("gate_due_at written", g, far)
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET due_at = $2 WHERE id = $1", g, at(10*time.Minute))
			gated("due_at = t", g, at(10*time.Minute))
			push()
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET due_at = least(due_at, $2) WHERE id = $1", g, at(5*time.Minute))
			gated("least(due_at, t) (an older wake)", g, at(5*time.Minute))
			push()
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET send_at = $2 WHERE id = $1", g, at(4*time.Minute))
			gated("send_at", g, at(4*time.Minute))
			push()
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET digest_due_at = $2 WHERE id = $1", g, at(3*time.Minute))
			gated("digest_due_at", g, at(3*time.Minute))
			push()
			storetest.Exec(t, db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, kind, due_at,
				max_attempts, timeout_ms, expires_at, fencing, payload)
				SELECT org_id, gen_random_uuid(), idem_key, contact_point_id, integration_uid, integration_idx, kind, $2, max_attempts, timeout_ms, expires_at, fencing, payload
				FROM delivery_jobs WHERE id = $1
				ON CONFLICT (org_id, idem_key) DO UPDATE SET due_at = EXCLUDED.due_at`, g, at(2*time.Minute))
			gated("ON CONFLICT DO UPDATE", g, at(2*time.Minute))
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET gate_due_at = $2, due_at = $3 WHERE id = $1", g, far, at(time.Minute))
			gated("gate_due_at later than a written due_at", g, at(time.Minute))
			p := insert("p", nil, false)
			due := q("SELECT due_at::text FROM delivery_jobs WHERE id = $1", p)
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET lineage_id = gen_random_uuid() WHERE id = $1", p)
			if got := q("SELECT (due_at = 'infinity')::text || '|' || (gate_due_at = $2::timestamptz)::text FROM delivery_jobs WHERE id = $1", p, due); got != "true|true" {
				t.Errorf("lineage_id set on a plain row: %s, want due infinity and gate_due_at its due", got)
			}
			u := insert("u", nil, false)
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET due_at = $2 WHERE id = $1", u, at(7*time.Minute))
			if got := q("SELECT (due_at = $2)::text || '|' || (gate_due_at IS NULL)::text FROM delivery_jobs WHERE id = $1", u, at(7*time.Minute)); got != "true|true" {
				t.Errorf("an ungated row: %s, want its due_at and no gate", got)
			}
			// Digest jobs: gated on INSERT when a member of their digest has a lineage.
			digestJob := func(name string, lin *uuid.UUID) uuid.UUID {
				t.Helper()
				job := uuid.New()
				err := d.Tx(ctx, org, func(ctx context.Context, tx *OrgTx) error {
					dg := Digest{ID: uuid.New(), JobID: job, ContactPointID: cp, IntegrationUID: "hook", IntegrationKind: "webhook", Cause: "rate_limit",
						State: "open", OpenedAt: base, DueAt: base, Sealed: true}
					if err := tx.CreateDigest(ctx, dg, 1); err != nil {
						return err
					}
					k := sha256.Sum256([]byte(name + "/member"))
					if _, err := tx.AddDigestMemberOf(ctx, dg.ID, k[:], []byte(`{"v":1}`), base, lin); err != nil {
						return err
					}
					j := newJob(cp, name)
					j.ID, j.DigestDue, j.Lifetime = job, true, time.Hour
					_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j})
					return err
				})
				if err != nil {
					t.Fatalf("digest job %s: %v", name, err)
				}
				return job
			}
			od := digestJob("owner-digest", &lineage)
			if got := q(`SELECT (due_at = 'infinity')::text || '|' || (digest_due_at IS NULL)::text || '|' ||
				(gate_due_at BETWEEN now() - interval '1 minute' AND now() + interval '1 minute')::text || '|' ||
				(gate_expires_at BETWEEN now() + interval '59 minutes' AND now() + interval '61 minutes')::text || '|' || (lineage_id IS NULL)::text
				FROM delivery_jobs WHERE id = $1`, od); got != "true|true|true|true|true" {
				t.Errorf("a digest job with an owner member: %s, want gated with gate_expires_at at enqueue + lifetime", got)
			}
			pd := digestJob("plain-digest", nil)
			if got := q("SELECT (digest_due_at IS NOT NULL)::text || '|' || (gate_due_at IS NULL)::text FROM delivery_jobs WHERE id = $1", pd); got != "true|true" {
				t.Errorf("a digest job without an owner member: %s, want ungated", got)
			}
		})
	}
}
