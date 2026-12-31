//go:build itest

package notify_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The digest worker itests (#633 §4.5): the freeze packs the members that fit, the rest stay
// pending as a sealed remainder whose members keep their original keys.

// digestMember is a member notification of one firing alert.
func digestMember(i int) notify.Notification {
	r := uuid.New()
	rules := []uuid.UUID{r}
	key := hex.EncodeToString(append(r[:], 0, 0, 0, 0, 0, 0, 0, byte(i%256))) //nolint:gosec // bounded above
	return notify.Notification{V: 1, GroupKey: fmt.Sprintf("g%d", i), Status: "firing", RouteID: "default", Reason: "first", RoutePath: []string{"default"},
		GroupLabels: map[string]string{}, CommonLabels: map[string]string{}, CommonAnnotations: map[string]string{}, PauseCheckRules: &rules,
		Alerts: []notify.Alert{{Status: "firing", Labels: map[string]string{"alertname": fmt.Sprintf("m%d", i), "pulsus_state": "firing"},
			Annotations: map[string]string{}, StartsAt: time.Now().UTC().Truncate(time.Millisecond), Fingerprint: fmt.Sprintf("%016x", i), RuleID: r, Key: key}}}
}

// digestJob writes a sending digest of n members on the contact point's integration "hook" and
// its job, as the dispatcher's flush does; it returns the job id and the members' keys.
func (e *env) digestJob(t *testing.T, cp uuid.UUID, n int) (uuid.UUID, [][]byte) {
	t.Helper()
	members := make([]notify.Notification, 0, n)
	for i := range n {
		members = append(members, digestMember(i+1))
	}
	return e.digestJobOf(t, cp, "webhook", members)
}

// digestJobOf is digestJob with the integration kind and the members given (#662: push digests).
func (e *env) digestJobOf(t *testing.T, cp uuid.UUID, kind string, members []notify.Notification) (uuid.UUID, [][]byte) {
	t.Helper()
	id, job := uuid.New(), uuid.New()
	d := &model.Digest{Cause: "rate_limit", Host: "127.0.0.1", From: time.Now().UTC(), To: time.Now().UTC()}
	var keys [][]byte
	for i, m := range members {
		k := sha256.Sum256([]byte(id.String() + fmt.Sprint(i)))
		keys = append(keys, k[:])
		if m.Seq == 0 { // as the dispatcher gives it when it collects the message
			m.Seq = storetest.QueryInt(t, e.tdb.SuperURL, "SELECT nextval('delivery_order_seq')")
		}
		d.Members = append(d.Members, m)
		d.Keys = append(d.Keys, hex.EncodeToString(k[:]))
	}
	rules := []uuid.UUID{}
	for _, m := range d.Members {
		rules = append(rules, (*m.PauseCheckRules)...)
	}
	top := notify.Notification{V: 1, GroupKey: model.DigestGroupKeyPrefix + cp.String() + "|hook", Status: "firing", RouteID: "digest", Reason: "digest",
		RoutePath: []string{"digest"}, GroupLabels: map[string]string{}, PauseCheckRules: &rules, Alerts: []notify.Alert{}, Digest: d}
	payload, err := json.Marshal(top)
	if err != nil {
		t.Fatal(err)
	}
	err = e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.CreateDigest(ctx, store.Digest{ID: id, JobID: job, ContactPointID: cp, IntegrationUID: "hook", IntegrationKind: kind,
			Cause: "rate_limit", State: "open", Host: "127.0.0.1", OpenedAt: time.Now(), DueAt: time.Now()}, 1); err != nil {
			return err
		}
		for i, m := range d.Members {
			b, _ := json.Marshal(m)
			if _, err := tx.AddDigestMember(ctx, id, keys[i], b, time.Now()); err != nil {
				return err
			}
		}
		if err := tx.MarkDigestSending(ctx, id, 1); err != nil {
			return err
		}
		_, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: job, IdemKey: sha256.Sum256(job[:]), ContactPointID: cp, IntegrationUID: "hook",
			IntegrationKind: kind, Kind: "notification", MaxAttempts: 6, TimeoutMs: 10000, Lifetime: time.Hour, Fencing: 1, Payload: payload,
			DigestDue: true}})
		return err
	})
	if err != nil {
		t.Fatalf("digest job: %v", err)
	}
	return job, keys
}

// remainderOf is the remainder digest id of a digest job: uuidOf(SHA-256("dr1" ‖ job id)).
func remainderOf(job uuid.UUID) uuid.UUID {
	h := sha256.Sum256(append([]byte("dr1"), job[:]...))
	var u uuid.UUID
	copy(u[:], h[:16])
	return u
}

// splitSetup is a webhook of maxAlerts 2 and a digest job of 5 one-alert members on it: packed 2,
// a remainder of 3. The first claimant crashes after the freeze committed.
func splitSetup(t *testing.T, e *env) (job uuid.UUID, keys [][]byte, rc *receiver) {
	t.Helper()
	rc = newReceiver(t, status(http.StatusOK))
	cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: notifytest.Hook{URL: rc.URL, MaxAlerts: 2}})
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_activation SET state = 'active', since = now()")
	job, keys = e.digestJob(t, cp, 5)
	first := e.start(t, wopts{at: killAt(notify.HookBeforeCheck, 1, nil)})
	waitFor(t, 10*time.Second, "the freeze", func() bool {
		return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE id = $1 AND body IS NOT NULL", job) == 1
	})
	first.stop()
	return job, keys, rc
}

// TestSplitReplay (r3: split keys): a claim that expires after the freeze committed is taken over
// without a second remainder: one remainder (its derived id) holding the original keys of members
// 3–5, and no further rows.
func TestSplitReplay(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			job, keys, rc := splitSetup(t, e)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET claim_expires_at = now() WHERE id = $1", job)
			e.start(t, wopts{})
			waitFor(t, 10*time.Second, "the takeover's send", func() bool { return rc.count() == 1 })
			rem := remainderOf(job)
			got := storetest.QueryString(t, e.tdb.SuperURL, `SELECT string_agg(encode(idem_key, 'hex'), ',' ORDER BY seq) FROM notify_digest_members
				WHERE digest_id = $1`, rem)
			want := hex.EncodeToString(keys[2]) + "," + hex.EncodeToString(keys[3]) + "," + hex.EncodeToString(keys[4])
			if got != want {
				t.Errorf("remainder keys %s, want %s", got, want)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notify_digests"); n != 1 {
				t.Errorf("digests %d, want the remainder only", n)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_deliveries WHERE reason = 'digest_split'"); n != 3 {
				t.Errorf("digest_split rows %d, want 3", n)
			}
		})
	}
}

// TestSplitDuplicateAdmission: a key already in the remainder admitted again adds nothing: the
// member insert answers 0.
func TestSplitDuplicateAdmission(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			job, keys, _ := splitSetup(t, e)
			cp := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT contact_point_id::text FROM delivery_jobs WHERE id = $1", job))
			before := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT (SELECT count(*) FROM notify_digest_members) + (SELECT count(*) FROM notification_deliveries) + (SELECT count(*) FROM delivery_jobs)")
			var seq int64
			err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				d := store.Digest{ID: uuid.New(), JobID: uuid.New(), ContactPointID: cp, IntegrationUID: "hook", IntegrationKind: "webhook", Cause: "rate_limit",
					State: "open", OpenedAt: time.Now(), DueAt: time.Now()}
				if err := tx.CreateDigest(ctx, d, 2); err != nil {
					return err
				}
				var err error
				seq, err = tx.AddDigestMember(ctx, d.ID, keys[3], []byte(`{"v":1}`), time.Now())
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			after := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT (SELECT count(*) FROM notify_digest_members) + (SELECT count(*) FROM notification_deliveries) + (SELECT count(*) FROM delivery_jobs)")
			if seq != 0 || after != before {
				t.Errorf("AddDigestMember of a remainder key = %d, rows %d → %d; want 0 and no new row", seq, before, after)
			}
		})
	}
}

// TestSplitDecisionRows (r9 finding 3): each of members 3, 4 and 5 gets exactly one digest_split
// row naming the remainder's job, at seqs 1, 2 and 3; a freeze replayed by a second claimant (its
// body lost) adds none.
func TestSplitDecisionRows(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			job, _, rc := splitSetup(t, e)
			check := func(when string) {
				t.Helper()
				rem := remainderOf(job)
				remJob := storetest.QueryString(t, e.tdb.SuperURL, "SELECT job_id::text FROM notify_digests WHERE id = $1", rem)
				seqs := storetest.QueryString(t, e.tdb.SuperURL, "SELECT string_agg(seq::text, ',' ORDER BY seq) FROM notify_digest_members WHERE digest_id = $1", rem)
				n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_deliveries WHERE reason = 'digest_split'")
				named := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_deliveries WHERE reason = 'digest_split' AND job_id::text = $1", remJob)
				if n != 3 || named != 3 || seqs != "1,2,3" {
					t.Errorf("%s: %d digest_split rows, %d naming the remainder's job, remainder seqs %q; want 3, 3 and 1,2,3", when, n, named, seqs)
				}
			}
			check("after the freeze")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET body = NULL, body_hash = NULL, claim_expires_at = now() WHERE id = $1", job)
			e.start(t, wopts{})
			waitFor(t, 10*time.Second, "the replay's send", func() bool { return rc.count() == 1 })
			check("after the replay")
		})
	}
}
