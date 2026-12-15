//go:build itest

package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// ownerRoutingMigration is the schema version of owner-of-origin routing's gated rows (#703).
const ownerRoutingMigration = 37

// ownerEnv is a policyEnv with this release serving (delivery on), contact points cp-a and cp-b
// posting to the receiver at /a and /b, and the rule R (quiet), paused.
type ownerRollEnv struct {
	*policyEnv
	cur  *served
	cps  map[string]uuid.UUID
	rule uuid.UUID
	uid  string
}

func newOwnerRollEnv(t *testing.T, c storetest.Cluster) *ownerRollEnv {
	t.Helper()
	p := newPolicyEnv(t, c)
	o := &ownerRollEnv{policyEnv: p, cur: p.startLeader(t), cps: map[string]uuid.UUID{}}
	for _, uid := range []string{"a", "b"} {
		body := []byte(`{"uid":"cp-` + uid + `","name":"cp-` + uid + `","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
			"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/` + uid + `"}}}]}`)
		if code, _, b := doAt(t, o.cur.addr, "POST", "/api/dash/v1/alerting/contact-points", body); code != 201 {
			t.Fatalf("create cp-%s = %d %s", uid, code, b)
		}
		o.cps[uid] = uuid.MustParse(storetest.QueryString(t, p.db.SuperURL, "SELECT id::text FROM contact_points WHERE uid = $1", "cp-"+uid))
	}
	o.rule = p.quietRule(t, o.cur.addr, "R")
	o.uid = storetest.QueryString(t, p.db.SuperURL, "SELECT uid FROM alert_rules WHERE id = $1", o.rule)
	o.pause(t, o.cur.addr, "pause")
	return o
}

// pause pauses or resumes R through the API at addr.
func (o *ownerRollEnv) pause(t *testing.T, addr, op string) {
	t.Helper()
	_, h, _ := doAt(t, addr, "GET", "/api/dash/v1/alerting/rules/"+o.uid, nil)
	if code, _, b := doAt(t, addr, "POST", "/api/dash/v1/alerting/rules/"+o.uid+"/"+op, []byte(`{}`), "If-Match", h.Get("ETag")); code/100 != 2 {
		t.Fatalf("%s R at %s = %d %s", op, addr, code, b)
	}
}

// payload is a firing notification of rule (its pause rule), in group key.
func ownerPayload(rule uuid.UUID, groupKey string) notify.Notification {
	n := notifytest.Fixture(1)
	n.GroupKey = groupKey
	n.Alerts[0].RuleID = rule
	n.PauseCheckRules = &[]uuid.UUID{rule}
	return n
}

// enqueue enqueues n for the contact point's hook, gated on lineage when it is not nil.
func (o *ownerRollEnv) enqueue(t *testing.T, cp string, n notify.Notification, lineage *uuid.UUID) uuid.UUID {
	t.Helper()
	b, _ := json.Marshal(n)
	var key [32]byte
	_, _ = rand.Read(key[:])
	id := uuid.New()
	err := o.app.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: id, IdemKey: key, ContactPointID: o.cps[cp], IntegrationUID: "hook",
			IntegrationKind: "webhook", Kind: "notification", MaxAttempts: 3, TimeoutMs: 5000, Lifetime: time.Hour, Fencing: 1, Payload: b, LineageID: lineage}})
		return err
	})
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	return id
}

// openDigest creates an open digest of cp-a's hook, due now, whose one member is n on lineage.
func (o *ownerRollEnv) openDigest(t *testing.T, n notify.Notification, lineage *uuid.UUID) store.Digest {
	t.Helper()
	b, _ := json.Marshal(n)
	dg := store.Digest{ID: uuid.New(), JobID: uuid.New(), ContactPointID: o.cps["a"], IntegrationUID: "hook", IntegrationKind: "webhook",
		Cause: "rate_limit", State: "open", OpenedAt: time.Now().UTC(), DueAt: time.Now().UTC()}
	err := o.app.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.CreateDigest(ctx, dg, 1); err != nil {
			return err
		}
		k := sha256.Sum256(dg.ID[:])
		_, err := tx.AddDigestMemberOf(ctx, dg.ID, k[:], b, time.Now().UTC(), lineage)
		return err
	})
	if err != nil {
		t.Fatalf("open digest: %v", err)
	}
	return dg
}

// job is status|due_at infinity|gate_due_at within 5 s of now|claim_token of the job.
func (o *ownerRollEnv) job(t *testing.T, id uuid.UUID) string {
	t.Helper()
	return storetest.QueryString(t, o.db.SuperURL, `SELECT status || '|' || (due_at = 'infinity')::text || '|' ||
		coalesce((gate_due_at BETWEEN now() - interval '5 seconds' AND now() + interval '5 seconds')::text, 'null') || '|' || claim_token::text
		FROM delivery_jobs WHERE id = $1`, id)
}

// startOld starts the previous release (delivery on) and returns it.
func (o *ownerRollEnv) startOld(t *testing.T, bin string) oldLeader {
	t.Helper()
	return startOldLeader(t, bin, o.db, o.org.String(), o.kek)
}

// TestGateHeldDigestOldResume (#703 §3.3, r6 #1): a gated digest job (lifetime 1 h) is held by this
// release's worker for its paused rule; the previous release resumes the rule (its wake misses a
// gated digest): the held digest's poll sends it within 35 s of the resume, before its
// gate_expires_at.
func TestGateHeldDigestOldResume(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= ownerRoutingMigration {
		t.Skip("the gated rows need a previous release before migration 37")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOwnerRollEnv(t, c)
			lineage := uuid.New()
			n := ownerPayload(o.rule, "r1|@owner:fallback|@incident=00000000-0000-0000-0000-000000000001")
			dg := o.openDigest(t, n, &lineage)
			// The digest's job as the dispatcher's flush enqueues it (a digest job with an owner member).
			digest := notifytest.Fixture(1)
			digest.Reason, digest.GroupKey = "digest", "@digest|"+o.cps["a"].String()+"|hook"
			digest.PauseCheckRules = &[]uuid.UUID{o.rule}
			digest.Alerts = nil
			digest.Digest = &model.Digest{Cause: "rate_limit", Members: []notify.Notification{n},
				Keys: []string{hexKey(sha256.Sum256(dg.ID[:]))}, From: time.Now().UTC(), To: time.Now().UTC()}
			b, _ := json.Marshal(digest)
			err := o.app.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
				var k [32]byte
				_, _ = rand.Read(k[:])
				if _, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: dg.JobID, IdemKey: k, ContactPointID: o.cps["a"], IntegrationUID: "hook",
					IntegrationKind: "webhook", Kind: "notification", MaxAttempts: 3, TimeoutMs: 5000, Lifetime: time.Hour, Fencing: 1, Payload: b,
					DigestDue: true}}); err != nil {
					return err
				}
				return tx.MarkDigestSending(ctx, dg.ID, 1)
			})
			if err != nil {
				t.Fatal(err)
			}
			waitUntil(t, 60*time.Second, "the digest held for R", func() bool {
				return storetest.QueryString(t, o.db.SuperURL, `SELECT (last_error = $2 AND done_at IS NULL AND gate_due_at > now() + interval '5 seconds')::text
					FROM delivery_jobs WHERE id = $1`, dg.JobID, core.DeliveryHeldRulePaused) == "true"
			})
			old := o.startOld(t, bin)
			resumed := time.Now()
			o.pause(t, old.addr, "resume")
			ps := o.rc.Wait(t, 1, 45*time.Second)
			if took := ps[0].At.Sub(resumed); took > 35*time.Second {
				t.Errorf("sent %v after the previous release's resume, want ≤ 35 s", took)
			}
			// The request arrives before the finalise commits.
			waitUntil(t, 30*time.Second, "the digest job finalised", func() bool {
				return storetest.QueryString(t, o.db.SuperURL, "SELECT (done_at IS NOT NULL)::text FROM delivery_jobs WHERE id = $1", dg.JobID) == "true"
			})
			if got := storetest.QueryString(t, o.db.SuperURL, "SELECT (status = 'delivered' AND done_at < gate_expires_at)::text FROM delivery_jobs WHERE id = $1",
				dg.JobID); got != "true" {
				t.Errorf("the digest job delivered before gate_expires_at: %s", got)
			}
		})
	}
}

// hexKey is k in hex.
func hexKey(k [32]byte) string { return hex.EncodeToString(k[:]) }

// TestOwnerMixedVersion (#703 §3.1, r4 #1, r5 #1): the previous release's worker beside this
// release's leader and worker. A (lineage LA, R paused) is held; the owner moves (LA superseded, B
// enqueued on LB); the previous release resumes R, then this release: after each resume A stays at
// due_at infinity with gate_due_at now. The previous release, leading, flushes a digest holding an
// A member: its job is gated too. The previous release claims none of A, B and the digest; this
// release sends B only (A and the digest's member are refused); plain jobs are claimed by both.
func TestOwnerMixedVersion(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= ownerRoutingMigration {
		t.Skip("the gated rows need a previous release before migration 37")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOwnerRollEnv(t, c)
			la, lb := uuid.New(), uuid.New()
			key := "r1|@owner:fallback|@incident=00000000-0000-0000-0000-000000000001"
			for cp, l := range map[string]uuid.UUID{"a": la, "b": lb} {
				o.exec(t, `INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq, msgid_domain)
					VALUES ($1, $2, $3, sha256(convert_to($4, 'UTF8')), 1, 'dash.example.test')`, uuid.UUID(o.org), l, o.cps[cp], key)
			}
			a := o.enqueue(t, "a", ownerPayload(o.rule, key), &la)
			waitUntil(t, 60*time.Second, "A held for R", func() bool {
				return storetest.QueryString(t, o.db.SuperURL, "SELECT (last_error = $2 AND done_at IS NULL)::text FROM delivery_jobs WHERE id = $1",
					a, core.DeliveryHeldRulePaused) == "true"
			})
			o.cur.stop(t)
			// The owner moves: LA superseded, B on LB.
			if err := o.app.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
				if err := tx.MarkDispatcher(ctx); err != nil {
					return err
				}
				return tx.SupersedeLineage(ctx, la, time.Now())
			}); err != nil {
				t.Fatal(err)
			}
			free := uuid.New()
			b := o.enqueue(t, "b", ownerPayload(free, key), &lb)
			old := o.startOld(t, bin)
			plainOld := o.enqueue(t, "a", ownerPayload(free, "plain-old"), nil)
			o.pause(t, old.addr, "resume")
			if got := o.job(t, a); got != "pending|true|true|"+storetest.QueryString(t, o.db.SuperURL, "SELECT claim_token::text FROM delivery_jobs WHERE id = $1", a) {
				t.Errorf("A after the previous release's resume: %s, want pending, due_at infinity, gate_due_at now", got)
			}
			tokens := storetest.QueryString(t, o.db.SuperURL, "SELECT string_agg(claim_token::text, ',' ORDER BY id) FROM delivery_jobs WHERE id = ANY($1)", []uuid.UUID{a, b})
			waitUntil(t, 60*time.Second, "the previous release's plain job", func() bool {
				return storetest.QueryString(t, o.db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", plainOld) == "delivered"
			})
			// The previous release leads: it flushes an open digest holding an A member.
			old.stop()
			dg := o.openDigest(t, ownerPayload(free, key), &la)
			storetest.Exec(t, o.db.SuperURL, "UPDATE job_leases SET expires_at = now() - interval '1 second' WHERE job_key = $1", core.JobAlertingLeader)
			old = o.startOld(t, bin)
			waitUntil(t, 60*time.Second, "the previous release's digest flush", func() bool {
				return storetest.QueryInt(t, o.db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE id = $1", dg.JobID) == 1
			})
			if got := storetest.QueryString(t, o.db.SuperURL, `SELECT (due_at = 'infinity')::text || '|' || (digest_due_at IS NULL)::text || '|' ||
				(gate_due_at IS NOT NULL)::text FROM delivery_jobs WHERE id = $1`, dg.JobID); got != "true|true|true" {
				t.Errorf("the previous release's digest job: %s, want gated", got)
			}
			o.pause(t, old.addr, "pause")
			time.Sleep(5 * time.Second) // the previous release's worker polls
			if got := storetest.QueryString(t, o.db.SuperURL, "SELECT string_agg(claim_token::text, ',' ORDER BY id) FROM delivery_jobs WHERE id = ANY($1)",
				[]uuid.UUID{a, b}); got != tokens || storetest.QueryInt(t, o.db.SuperURL, "SELECT claim_token FROM delivery_jobs WHERE id = $1", dg.JobID) != 0 {
				t.Errorf("the previous release claimed a gated job (tokens %s → %s)", tokens, got)
			}
			old.stop()
			// This release: held again, then resumed by this release.
			storetest.Exec(t, o.db.SuperURL, "UPDATE delivery_jobs SET gate_due_at = now() + interval '1 hour', last_error = $2 WHERE id = $1", a,
				core.DeliveryHeldRulePaused)
			cur := o.startLeader(t)
			defer cur.stop(t)
			o.pause(t, cur.addr, "resume")
			if got := storetest.QueryString(t, o.db.SuperURL, `SELECT (due_at = 'infinity')::text || '|' ||
				(gate_due_at BETWEEN now() - interval '5 seconds' AND now())::text FROM delivery_jobs WHERE id = $1`, a); got != "true|true" {
				t.Errorf("A after this release's resume: due_at infinity|gate_due_at now = %s", got)
			}
			plainNew := o.enqueue(t, "a", ownerPayload(free, "plain-new"), nil)
			for _, id := range []uuid.UUID{a, b, dg.JobID, plainNew} {
				waitUntil(t, 60*time.Second, "the jobs done", func() bool {
					return storetest.QueryString(t, o.db.SuperURL, "SELECT (done_at IS NOT NULL)::text FROM delivery_jobs WHERE id = $1", id) == "true"
				})
			}
			for id, want := range map[uuid.UUID]string{a: "expired", dg.JobID: "expired", b: "delivered", plainNew: "delivered"} {
				if got := storetest.QueryString(t, o.db.SuperURL, "SELECT status || '|' || coalesce(last_error, '') FROM delivery_jobs WHERE id = $1", id); got[:len(want)] != want {
					t.Errorf("job %s: %s, want %s", id, got, want)
				}
			}
			paths := map[string]int{}
			for _, p := range o.rc.Posts() {
				paths[p.Path]++
			}
			if paths["/a"] != 2 || paths["/b"] != 1 {
				t.Errorf("requests %v, want the two plain jobs at /a and B at /b", paths)
			}
		})
	}
}
