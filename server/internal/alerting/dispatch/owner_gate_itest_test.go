//go:build itest

package dispatch

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The send gate's itests (#703 §4.2, itest:owner-send-gate): a delivery job of an owner-of-origin
// group whose lineage an owner change superseded is refused at its mark, a digest's member of such
// a lineage is dropped at the freeze, and neither counts for health. They run the dispatcher and
// the delivery worker together, on a receiver whose answers and holds the test controls.

// gateReceiver is a webhook receiver: per path an answer (200 by default) and an optional hold
// (the request waits until released).
type gateReceiver struct {
	*httptest.Server
	mu     sync.Mutex
	posts  []notifytest.Post
	status map[string][]int // per path, the answers in order; the last one repeats
	held   map[string]chan struct{}
}

func newGateReceiver(t *testing.T) *gateReceiver {
	t.Helper()
	g := &gateReceiver{status: map[string][]int{}, held: map[string]chan struct{}{}}
	g.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		g.mu.Lock()
		g.posts = append(g.posts, notifytest.Post{At: time.Now(), Path: r.URL.Path, Header: r.Header.Clone(), Body: b})
		hold := g.held[r.URL.Path]
		code := http.StatusOK
		if s := g.status[r.URL.Path]; len(s) > 0 {
			code = s[0]
			if len(s) > 1 {
				g.status[r.URL.Path] = s[1:]
			}
		}
		g.mu.Unlock()
		if hold != nil {
			<-hold
		}
		w.WriteHeader(code)
	}))
	t.Cleanup(func() {
		g.mu.Lock()
		for p, c := range g.held {
			close(c)
			delete(g.held, p)
		}
		g.mu.Unlock()
		g.Close()
	})
	return g
}

// answer sets path's answers.
func (g *gateReceiver) answer(path string, codes ...int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.status[path] = codes
}

// hold makes path's requests wait until the returned release.
func (g *gateReceiver) hold(path string) func() {
	g.mu.Lock()
	defer g.mu.Unlock()
	c := make(chan struct{})
	g.held[path] = c
	var once sync.Once
	return func() {
		once.Do(func() {
			g.mu.Lock()
			if g.held[path] == c {
				delete(g.held, path)
			}
			g.mu.Unlock()
			close(c)
		})
	}
}

// count is the number of requests at path.
func (g *gateReceiver) count(path string) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	n := 0
	for _, p := range g.posts {
		if p.Path == path {
			n++
		}
	}
	return n
}

// bodies are the request bodies at path.
func (g *gateReceiver) bodies(path string) []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []string
	for _, p := range g.posts {
		if p.Path == path {
			out = append(out, string(p.Body))
		}
	}
	return out
}

// newGateEnv is an ownerEnv without a running worker whose contact points post to g.
func newGateEnv(t *testing.T, c storetest.Cluster, g *gateReceiver) *ownerEnv {
	t.Helper()
	return newOwnerEnv(t, c, ownerOpts{hook: g.URL, env: []func(*envOptions){noWorker}})
}

// gateWorker starts a delivery worker with its own registry and the hook at (nil: none).
func (o *ownerEnv) gateWorker(t *testing.T, at func(notify.HookPoint, *notify.HookInfo) bool, mod func(*notify.Options)) (*prometheus.Registry, func()) {
	t.Helper()
	reg := prometheus.NewRegistry()
	_, stop := o.startWorker(t, func(no *notify.Options) {
		no.Registerer = reg
		if at != nil {
			notify.SetHooks(no, at, nil)
		}
		if mod != nil {
			mod(no)
		}
	})
	return reg, stop
}

// jobOf is the id of the organisation's job to contact point uid with the payload reason.
func (o *ownerEnv) jobOf(t *testing.T, uid, reason string) uuid.UUID {
	t.Helper()
	return uuid.MustParse(o.q(`SELECT j.id::text FROM delivery_jobs j JOIN contact_points c ON c.org_id = j.org_id AND c.id = j.contact_point_id
		WHERE j.org_id = $1 AND c.uid = $2 AND j.payload->>'reason' = $3`, uuid.UUID(o.org), uid, reason))
}

// waitJob waits until the job is done and returns status|last_error|attempt.
func (o *ownerEnv) waitJob(t *testing.T, id uuid.UUID) string {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for o.q("SELECT (done_at IS NOT NULL)::text FROM delivery_jobs WHERE id = $1", id) != "true" {
		if time.Now().After(deadline) {
			t.Fatalf("job %s not done after 60 s: %s", id, o.q("SELECT row_to_json(j)::text FROM delivery_jobs j WHERE id = $1", id))
		}
		time.Sleep(50 * time.Millisecond)
	}
	return o.q("SELECT status || '|' || coalesce(last_error, '') || '|' || attempt::text FROM delivery_jobs WHERE id = $1", id)
}

// waitGate polls cond for up to 30 s.
func waitGate(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("%s: not reached after 30 s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

const supersededText = "superseded: receiver changed"

// seedReason marks a seeded digest member's coalesced row (TestGateFreezeConcurrent).
const seedReason = "itest_seed"

// supersededRows counts the job's superseded decision rows (attempt 0, expired, reason superseded).
func (o *ownerEnv) supersededRows(t *testing.T, job uuid.UUID) int {
	t.Helper()
	return o.n(t, `SELECT count(*) FROM notification_deliveries WHERE org_id = $1 AND job_id = $2 AND attempt = 0 AND status = 'expired'
		AND reason = 'superseded'`, uuid.UUID(o.org), job)
}

// noHealth checks that the job has no health outcome and that cp-a's health counts no expired row.
func (o *ownerEnv) noHealth(t *testing.T, job uuid.UUID) {
	t.Helper()
	if n := o.n(t, "SELECT count(*) FROM pipeline_integration_outcomes WHERE job_id = $1", job); n != 0 {
		t.Errorf("the superseded job has %d health outcomes, want none", n)
	}
	cp := uuid.MustParse(o.q("SELECT id::text FROM contact_points WHERE uid = 'cp-a' AND org_id = $1", uuid.UUID(o.org)))
	var counts map[string]int64
	if err := o.db.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		counts, err = tx.DeliveryOutcomeCounts(ctx, cp, time.Now().Add(-time.Hour))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if counts["expired"] != 0 {
		t.Errorf("cp-a's health counts %d expired rows, want none (outcomes %v)", counts["expired"], counts)
	}
}

// superseded is the worker's dash_alerting_delivery_superseded_total{kind}.
func superseded(reg *prometheus.Registry, kind string) float64 {
	mfs, _ := reg.Gather()
	for _, mf := range mfs {
		if mf.GetName() != "dash_alerting_delivery_superseded_total" {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetName() == "kind" && l.GetValue() == kind {
					return m.GetCounter().GetValue()
				}
			}
		}
	}
	return 0
}

// TestGateRetryBeforePass (#703 §4.2, r3 #1): cp-a answers 503, so the owner job retries; the
// owner moves to cp-b and the dispatcher stops; when the retry falls due the worker refuses it at
// the gate: expired, superseded, no new mark, nothing sent, no health outcome; cp-b gets its first.
func TestGateRetryBeforePass(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			g := newGateReceiver(t)
			g.answer("/cp-a", http.StatusServiceUnavailable)
			o := newGateEnv(t, c, g)
			o.f.set(o.org, "e1", "cp-a")
			r1 := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			j := o.jobOf(t, "cp-a", "first")
			_, stop := o.gateWorker(t, nil, func(no *notify.Options) { no.Rand = func() float64 { return 0.99 } })
			waitGate(t, "a retrying first attempt", func() bool {
				return o.q("SELECT (attempt = 1 AND done_at IS NULL AND last_error IS NOT NULL AND claim_expires_at IS NULL)::text FROM delivery_jobs WHERE id = $1", j) == "true"
			})
			stop()
			o.f.set(o.org, "e1", "cp-b")
			o.deadline(t, 71*time.Second)
			g.answer("/cp-a", http.StatusOK)
			reg, _ := o.gateWorker(t, nil, nil)
			if got := o.waitJob(t, j); got != "expired|"+supersededText+"|1" {
				t.Errorf("the retry: %s, want expired|%s|1 (no new mark)", got, supersededText)
			}
			if got := o.waitJob(t, o.jobOf(t, "cp-b", "first")); !strings.HasPrefix(got, "delivered|") {
				t.Errorf("cp-b's first: %s, want delivered", got)
			}
			if n := g.count("/cp-a"); n != 1 {
				t.Errorf("%d requests at cp-a, want the one 503", n)
			}
			if n := o.supersededRows(t, j); n != 1 {
				t.Errorf("%d superseded decision rows, want 1", n)
			}
			// Its time is the job's end: an event's page finds it by that (#792).
			if got := o.q("SELECT (d.at = j.done_at)::text FROM notification_deliveries d JOIN delivery_jobs j ON j.id = d.job_id WHERE j.id = $1 AND d.reason = 'superseded'", j); got != "true" {
				t.Errorf("the decision at the job's end: %s, want true", got)
			}
			o.noHealth(t, j)
			if v := superseded(reg, "job"); v != 1 {
				t.Errorf("superseded{job} = %v, want 1", v)
			}
		})
	}
}

// TestGateExpiredAndLiveClaims (#703 §4.2 residuals): j1's claim expires after its mark (in_flight);
// j2 is marked and its request is held at cp-a; the owner moves to cp-b. j1 is claimed again: its
// attempt becomes unknown, then the gate refuses it, never resent; j2's late 200 is delivered, once.
// Both can be in flight only without an order lane (#772), as an earlier release queued them.
func TestGateExpiredAndLiveClaims(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			g := newGateReceiver(t)
			o := newGateEnv(t, c, g)
			o.f.set(o.org, "e1", "cp-a")
			r1, r2 := o.ruleT(t, o.org, "r1", "R1"), o.ruleT(t, o.org, "r2", "R2")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			o.fire(t, r2, 2, "firing", 20*time.Second, "e1")
			o.deadline(t, 71*time.Second)
			j1, j2 := o.jobOf(t, "cp-a", "first"), o.jobOf(t, "cp-a", "new_alerts")
			storetest.Exec(t, o.tdb.SuperURL, "UPDATE delivery_jobs SET order_key = NULL, order_seq = NULL WHERE id IN ($1, $2)", j1, j2)
			release := g.hold("/cp-a")
			defer release()
			o.gateWorker(t, func(p notify.HookPoint, info *notify.HookInfo) bool {
				return p != notify.HookAfterMark || info.Job != j1 || info.Attempt != 1
			}, nil)
			waitGate(t, "j1 marked and j2's request held", func() bool {
				return o.n(t, "SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND status = 'in_flight'", j1) == 1 && g.count("/cp-a") == 1
			})
			o.f.set(o.org, "e1", "cp-b")
			o.deadline(t, 131*time.Second)
			o.q("UPDATE delivery_jobs SET claim_expires_at = now() - interval '1 second' WHERE id = $1 RETURNING 'ok'", j1)
			release()
			if got := o.waitJob(t, j2); got != "delivered||1" {
				t.Errorf("j2: %s, want delivered (the late 200)", got)
			}
			if got := o.waitJob(t, j1); got != "expired|"+supersededText+"|1" {
				t.Errorf("j1: %s, want expired|%s|1", got, supersededText)
			}
			if got := o.q("SELECT string_agg(attempt::text || ':' || status, ',' ORDER BY attempt, at) FROM notification_deliveries WHERE job_id = $1", j1); got != "0:expired,1:unknown" {
				t.Errorf("j1's rows %s, want the superseded decision and the unknown attempt", got)
			}
			o.waitJob(t, o.jobOf(t, "cp-b", "first"))
			if n := g.count("/cp-a"); n != 1 {
				t.Errorf("%d requests at cp-a, want j2's only", n)
			}
		})
	}
}

// TestGateRace (#703 §4.2 races): (a) the owner change waits for a mark holding the lineage FOR
// SHARE: one send to cp-a, then cp-b's first; (b) an owner change committed first refuses the job.
func TestGateRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			// (a)
			g := newGateReceiver(t)
			o := newGateEnv(t, c, g)
			o.f.set(o.org, "e1", "cp-a")
			r1 := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			j := o.jobOf(t, "cp-a", "first")
			reached, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			o.gateWorker(t, func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p == notify.HookGated && info.Job == j {
					once.Do(func() {
						close(reached)
						<-release
					})
				}
				return true
			}, nil)
			select {
			case <-reached:
			case <-time.After(30 * time.Second):
				t.Fatal("the mark did not pass the gate")
			}
			o.f.set(o.org, "e1", "cp-b")
			o.at(71 * time.Second)
			o.group(t, o.ig, o.w)
			done := make(chan error, 1)
			go func() { done <- o.d.work(itestCtx(t), o.w) }()
			select {
			case err := <-done:
				t.Fatalf("the owner change did not wait for the mark: %v", err)
			case <-time.After(700 * time.Millisecond):
			}
			close(release)
			if err := <-done; err != nil {
				t.Fatalf("pass: %v", err)
			}
			if got := o.waitJob(t, j); got != "delivered||1" {
				t.Errorf("(a) the job: %s, want delivered", got)
			}
			if got := o.pages(t); got != "first@cp-a first@cp-b" {
				t.Errorf("(a) pages %s, want first@cp-a first@cp-b", got)
			}
			if got := o.lineages(t); got != "cp-a:true:true cp-b:false:false" {
				t.Errorf("(a) lineages %s", got)
			}
			o.waitJob(t, o.jobOf(t, "cp-b", "first"))
			if a, b := g.count("/cp-a"), g.count("/cp-b"); a != 1 || b != 1 {
				t.Errorf("(a) requests cp-a %d cp-b %d, want 1 and 1", a, b)
			}
			// (b)
			g = newGateReceiver(t)
			o = newGateEnv(t, c, g)
			o.f.set(o.org, "e1", "cp-a")
			r1 = o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			j = o.jobOf(t, "cp-a", "first")
			o.f.set(o.org, "e1", "cp-b")
			o.deadline(t, 71*time.Second)
			o.gateWorker(t, nil, nil)
			if got := o.waitJob(t, j); got != "expired|"+supersededText+"|0" {
				t.Errorf("(b) the job: %s, want refused (expired|%s|0)", got, supersededText)
			}
			o.waitJob(t, o.jobOf(t, "cp-b", "first"))
			if a, b := g.count("/cp-a"), g.count("/cp-b"); a != 0 || b != 1 {
				t.Errorf("(b) requests cp-a %d cp-b %d, want 0 and 1", a, b)
			}
		})
	}
}

// digestOf turns the organisation's pending jobs into the members of one open digest of cp-a's
// hook, due now, in order (their payloads, keys and lineages; each with its coalesced row), and
// finishes the jobs unsent; it returns the digest's id.
func (o *ownerEnv) digestOf(t *testing.T, jobs ...uuid.UUID) uuid.UUID {
	t.Helper()
	cp := uuid.MustParse(o.q("SELECT id::text FROM contact_points WHERE uid = 'cp-a' AND org_id = $1", uuid.UUID(o.org)))
	dg := store.Digest{ID: uuid.New(), JobID: uuid.New(), ContactPointID: cp, IntegrationUID: "hook", IntegrationKind: "webhook", Cause: causeRateLimit,
		State: "open", OpenedAt: o.clock.Now(), DueAt: o.clock.Now()}
	err := o.db.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.CreateDigest(ctx, dg, 1); err != nil {
			return err
		}
		for _, j := range jobs {
			if err := o.addMember(ctx, tx, dg, j); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("digest: %v", err)
	}
	for _, j := range jobs {
		o.q("UPDATE delivery_jobs SET status = 'expired', done_at = now(), last_error = 'itest: coalesced' WHERE id = $1 RETURNING 'ok'", j)
	}
	return dg.ID
}

// addMember appends the job as a member of dg (its payload, key and lineage) with its coalesced row.
func (o *ownerEnv) addMember(ctx context.Context, tx *store.OrgTx, dg store.Digest, job uuid.UUID) error {
	var payload, key, lineage string
	row := o.q(`SELECT json_build_array(payload::text, encode(idem_key, 'hex'), coalesce(lineage_id::text, ''))::text FROM delivery_jobs WHERE id = $1`, job)
	var f []string
	if err := json.Unmarshal([]byte(row), &f); err != nil {
		return err
	}
	payload, key, lineage = f[0], f[1], f[2]
	k, _ := hex.DecodeString(key)
	var lin *uuid.UUID
	if lineage != "" {
		l := uuid.MustParse(lineage)
		lin = &l
	}
	if _, err := tx.AddDigestMemberOf(ctx, dg.ID, k, []byte(payload), o.clock.Now(), lin); err != nil {
		return err
	}
	var n notify.Notification
	if err := json.Unmarshal([]byte(payload), &n); err != nil {
		return err
	}
	gk := sha256.Sum256([]byte(n.GroupKey))
	return tx.InsertDeliveryDecision(ctx, store.DeliveryAttempt{JobID: dg.JobID, Status: "coalesced", Reason: causeRateLimit, ContactPointID: dg.ContactPointID,
		IntegrationKind: "webhook", GroupKey: gk[:], RouteID: n.RouteID, RoutePath: n.RoutePath, Fencing: 1})
}

// digestPayload is the digest job's stored payload.
func (o *ownerEnv) digestPayload(t *testing.T, job uuid.UUID) notify.Notification {
	t.Helper()
	var n notify.Notification
	if err := json.Unmarshal([]byte(o.q("SELECT payload::text FROM delivery_jobs WHERE id = $1", job)), &n); err != nil {
		t.Fatal(err)
	}
	return n
}

// mixedDigest is TestGateDigestMixed's setup: incidents 1 (R1 {e1}) and 3 (R3 {e3}) paged to cp-a
// on lineages A and A3; their jobs become one open digest of cp-a; e1's owner moves to cp-b and the
// pass that supersedes A flushes the digest (a sending digest, unclaimed). It returns the digest's
// job and the two rules.
func mixedDigest(t *testing.T, o *ownerEnv) (uuid.UUID, uuid.UUID, uuid.UUID) {
	t.Helper()
	o.f.set(o.org, "e1", "cp-a")
	o.f.set(o.org, "e3", "cp-a")
	r1, r3 := o.ruleT(t, o.org, "r1", "R1"), o.ruleT(t, o.org, "r3", "R3")
	o.fire(t, r1, 1, "firing", 0, "e1")
	o.fire(t, r3, 3, "firing", time.Second, "e3")
	o.deadline(t, 12*time.Second)
	dg := o.digestOf(t, o.e2jobs(t)...)
	jd := uuid.MustParse(o.q("SELECT job_id::text FROM notify_digests WHERE id = $1", dg))
	o.f.set(o.org, "e1", "cp-b")
	o.deadline(t, 72*time.Second)
	if got := o.q("SELECT state FROM notify_digests WHERE id = $1", dg); got != "sending" {
		t.Fatalf("the digest is %s after the pass, want sending", got)
	}
	return jd, r1, r3
}

// e2jobs lists the organisation's pending notification jobs to cp-a by creation.
func (o *ownerEnv) e2jobs(t *testing.T) []uuid.UUID {
	t.Helper()
	rows, err := o.super.Rows(`SELECT j.id::text FROM delivery_jobs j JOIN contact_points c ON c.org_id = j.org_id AND c.id = j.contact_point_id
		WHERE j.org_id = $1 AND c.uid = 'cp-a' AND j.done_at IS NULL ORDER BY j.payload->>'groupKey'`, uuid.UUID(o.org))
	if err != nil {
		t.Fatal(err)
	}
	var out []uuid.UUID
	for _, r := range rows {
		out = append(out, uuid.MustParse(r[0]))
	}
	return out
}

// TestGateDigestMixed (#703 §4.2, r3 #2): an unclaimed sending digest holds A's member (incident 1)
// and incident 3's live member: the freeze drops A's (one superseded decision row) and the body and
// the stored payload carry incident 3's only.
func TestGateDigestMixed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			g := newGateReceiver(t)
			o := newGateEnv(t, c, g)
			jd, r1, r3 := mixedDigest(t, o)
			reg, _ := o.gateWorker(t, nil, nil)
			if got := o.waitJob(t, jd); !strings.HasPrefix(got, "delivered|") {
				t.Fatalf("the digest job: %s, want delivered", got)
			}
			bs := g.bodies("/cp-a")
			if len(bs) != 1 || !strings.Contains(bs[0], fp(r3, 3)) || strings.Contains(bs[0], fp(r1, 1)) {
				t.Errorf("cp-a's bodies %v, want one carrying R3's alert only", bs)
			}
			n := o.digestPayload(t, jd)
			if n.Digest == nil || len(n.Digest.Members) != 1 || n.Digest.Members[0].GroupKey != o.ownerKey(t, 2) {
				t.Errorf("the stored payload's members %v, want incident 3's only", n.Digest)
			}
			if k := o.supersededRows(t, jd); k != 1 {
				t.Errorf("%d superseded decision rows, want 1 (A's member)", k)
			}
			if v := superseded(reg, "digest_member"); v != 1 {
				t.Errorf("superseded{digest_member} = %v, want 1", v)
			}
		})
	}
}

// TestGateDigestPauseRules (#703 §4.2, r4 #3): as TestGateDigestMixed with R1 paused and R3 not:
// the freeze's pause rules are R3's alone, so the digest is not held; its first attempt gets a 503,
// and the retry, from the stored payload, is not held either: delivered on the second request.
func TestGateDigestPauseRules(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			g := newGateReceiver(t)
			g.answer("/cp-a", http.StatusServiceUnavailable, http.StatusOK)
			o := newGateEnv(t, c, g)
			jd, r1, r3 := mixedDigest(t, o)
			o.q("UPDATE alert_rules SET paused = true WHERE id = $1 RETURNING 'ok'", r1)
			start := time.Now()
			o.gateWorker(t, nil, nil)
			if got := o.waitJob(t, jd); !strings.HasPrefix(got, "delivered|") {
				t.Fatalf("the digest job: %s, want delivered", got)
			}
			if took := time.Since(start); took > 20*time.Second {
				t.Errorf("delivered after %v: held", took)
			}
			if n := g.count("/cp-a"); n != 2 {
				t.Errorf("%d requests at cp-a, want the 503 and the retry", n)
			}
			n := o.digestPayload(t, jd)
			if n.PauseCheckRules == nil || len(*n.PauseCheckRules) != 1 || (*n.PauseCheckRules)[0] != r3 {
				t.Errorf("the stored pauseCheckRules %v, want [R3]", n.PauseCheckRules)
			}
		})
	}
}

// TestGateDigestOnlySuperseded (#703 §4.2, r3 #2): a digest of A's member only is superseded at the
// freeze: the job ends expired, the sending digest is gone, nothing is sent.
func TestGateDigestOnlySuperseded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			g := newGateReceiver(t)
			o := newGateEnv(t, c, g)
			o.f.set(o.org, "e1", "cp-a")
			r1 := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			dg := o.digestOf(t, o.jobOf(t, "cp-a", "first"))
			jd := uuid.MustParse(o.q("SELECT job_id::text FROM notify_digests WHERE id = $1", dg))
			o.f.set(o.org, "e1", "cp-b")
			o.deadline(t, 71*time.Second)
			reg, _ := o.gateWorker(t, nil, nil)
			if got := o.waitJob(t, jd); got != "expired|"+supersededText+"|0" {
				t.Errorf("the digest job: %s, want expired|%s|0", got, supersededText)
			}
			if n := o.n(t, "SELECT count(*) FROM notify_digests WHERE job_id = $1", jd); n != 0 {
				t.Errorf("%d digests of the job left, want none", n)
			}
			o.waitJob(t, o.jobOf(t, "cp-b", "first"))
			if n := g.count("/cp-a"); n != 0 {
				t.Errorf("%d requests at cp-a, want none", n)
			}
			if a, b := superseded(reg, "digest_member"), superseded(reg, "job"); a != 1 || b != 1 {
				t.Errorf("superseded{digest_member} %v {job} %v, want 1 and 1", a, b)
			}
		})
	}
}

// TestGatePrunedNflog (#703 §3.1 pruning, r3 #3): A's member waits in a digest after A was
// superseded and closed; the retention run prunes A's rows but keeps A while the member is pending
// (a missing lineage would read as live); the member is not sent; once the digest's job is done the
// next run removes A.
func TestGatePrunedNflog(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			g := newGateReceiver(t)
			o := newGateEnv(t, c, g)
			o.f.set(o.org, "e1", "cp-a")
			r1 := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			lineageA := o.q("SELECT lineage_id::text FROM delivery_jobs WHERE org_id = $1", uuid.UUID(o.org))
			dg := o.digestOf(t, o.jobOf(t, "cp-a", "first"))
			jd := uuid.MustParse(o.q("SELECT job_id::text FROM notify_digests WHERE id = $1", dg))
			o.f.set(o.org, "e1", "cp-b")
			o.deadline(t, 71*time.Second)
			later := time.Now().Add(30 * 24 * time.Hour)
			if _, err := o.d.Prune(itestCtx(t), later); err != nil {
				t.Fatal(err)
			}
			if n := o.n(t, "SELECT count(*) FROM nflog_lineages WHERE id = $1", lineageA); n != 1 {
				t.Fatalf("A pruned while its member is pending")
			}
			o.gateWorker(t, nil, nil)
			if got := o.waitJob(t, jd); got != "expired|"+supersededText+"|0" {
				t.Errorf("the digest job: %s, want expired|%s|0", got, supersededText)
			}
			if n := g.count("/cp-a"); n != 0 {
				t.Errorf("%d requests at cp-a, want none", n)
			}
			if _, err := o.d.Prune(itestCtx(t), later); err != nil {
				t.Fatal(err)
			}
			if n := o.n(t, "SELECT count(*) FROM nflog_lineages WHERE id = $1", lineageA); n != 0 {
				t.Errorf("A kept after its digest's job is done")
			}
		})
	}
}

// TestDigestAppendAfterSupersede (#703 §3.3, r3 #4): an open digest holds members 1 to 3, member 1
// of A; A is superseded; a fourth member appends at seq 4; the digest's body carries 2, 3 and 4.
func TestDigestAppendAfterSupersede(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			g := newGateReceiver(t)
			o := newGateEnv(t, c, g)
			rs := make([]uuid.UUID, 4)
			for i := range rs {
				e := "e" + string(rune('1'+i))
				o.f.set(o.org, e, "cp-a")
				rs[i] = o.ruleT(t, o.org, "r"+e, "R"+e)
				o.fire(t, rs[i], byte(i+1), "firing", time.Duration(i)*time.Second, e)
			}
			o.deadline(t, 14*time.Second)
			key := func(n int) string { return o.ownerKey(t, n) }
			job := func(n int) uuid.UUID {
				return uuid.MustParse(o.q("SELECT id::text FROM delivery_jobs WHERE org_id = $1 AND payload->>'groupKey' = $2", uuid.UUID(o.org), key(n)))
			}
			dg := o.digestOf(t, job(1), job(2), job(3))
			lineage := uuid.MustParse(o.q("SELECT lineage_id::text FROM delivery_jobs WHERE id = $1", job(1)))
			if err := o.db.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
				if err := tx.MarkDispatcher(ctx); err != nil {
					return err
				}
				return tx.SupersedeLineage(ctx, lineage, o.clock.Now())
			}); err != nil {
				t.Fatal(err)
			}
			var d store.Digest
			if err := o.db.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				var ok bool
				d, ok, err = tx.LockDigest(ctx, dg)
				if err != nil || !ok {
					return err
				}
				return o.addMember(ctx, tx, d, job(4))
			}); err != nil {
				t.Fatal(err)
			}
			o.q("UPDATE delivery_jobs SET status = 'expired', done_at = now() WHERE id = $1 RETURNING 'ok'", job(4))
			if got := o.q("SELECT string_agg(seq::text, ',' ORDER BY seq) FROM notify_digest_members WHERE digest_id = $1", dg); got != "1,2,3,4" {
				t.Errorf("seqs %s, want 1,2,3,4", got)
			}
			o.deadline(t, 20*time.Second)
			o.gateWorker(t, nil, nil)
			if got := o.waitJob(t, d.JobID); !strings.HasPrefix(got, "delivered|") {
				t.Fatalf("the digest job: %s, want delivered", got)
			}
			var got []string
			for _, m := range o.digestPayload(t, d.JobID).Digest.Members {
				got = append(got, m.GroupKey)
			}
			if want := []string{key(2), key(3), key(4)}; strings.Join(got, " ") != strings.Join(want, " ") {
				t.Errorf("the body's members %v, want incidents 2, 3 and 4", got)
			}
			bs := g.bodies("/cp-a")
			if len(bs) != 1 || strings.Contains(bs[0], fp(rs[0], 1)) || !strings.Contains(bs[0], fp(rs[3], 4)) {
				t.Errorf("cp-a's bodies %v, want one without member 1, with member 4", bs)
			}
		})
	}
}

// TestGateExpiresDuringRoll (#703 §3.1, r5 #2): a gated plain job and a gated digest job enqueued
// at T0 with a lifetime of 1 h wait for a schema-37 worker through a roll; the first one starts at
// T0 + 2 h: both end expired, unsent.
func TestGateExpiresDuringRoll(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			g := newGateReceiver(t)
			o := newGateEnv(t, c, g)
			o.f.set(o.org, "e1", "cp-a")
			o.f.set(o.org, "e2", "cp-a")
			r1, r2 := o.ruleT(t, o.org, "r1", "R1"), o.ruleT(t, o.org, "r2", "R2")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.fire(t, r2, 2, "firing", time.Second, "e2")
			o.deadline(t, 12*time.Second)
			jobs := o.e2jobs(t)
			plain := jobs[0]
			o.digestOf(t, jobs[1])
			o.deadline(t, 13*time.Second)
			digest := uuid.MustParse(o.q("SELECT id::text FROM delivery_jobs WHERE org_id = $1 AND payload->>'reason' = 'digest'", uuid.UUID(o.org)))
			// Enqueued two hours ago with a lifetime of 1 h (the roll's time counts).
			o.q(`UPDATE delivery_jobs SET expires_at = now() - interval '1 hour', gate_expires_at = now() - interval '1 hour' WHERE id = $1 RETURNING 'ok'`, plain)
			o.q(`UPDATE delivery_jobs SET digest_lifetime = interval '1 hour', gate_expires_at = now() - interval '1 hour' WHERE id = $1 RETURNING 'ok'`, digest)
			o.gateWorker(t, nil, nil)
			for _, j := range []uuid.UUID{plain, digest} {
				if got := o.waitJob(t, j); !strings.HasPrefix(got, "expired|") || strings.HasSuffix(got, "|1") {
					t.Errorf("job %s: %s, want expired unsent", j, got)
				}
			}
			if n := g.count("/cp-a"); n != 0 {
				t.Errorf("%d requests at cp-a, want none", n)
			}
		})
	}
}

// TestGateFreezeConcurrent (#703 §4.2 lock order, r4 #2): 50 rounds, each flushing the due digests
// (members of the current lineage among them) while a deadline (a) moves the owner, superseding the
// lineage and coalescing the new first into the next open digest, or (b) retires the lineage on a
// revision change of its contact point. The commit order is controlled in two rounds of three: the
// freeze commits first (every member kept, no superseded row) or the supersede does (the worker's
// claim waits for it: every owner member dropped, only the seeds kept); the third round races them
// freely. No deadlock and no lock timeout; every digest job accounts for each of its members (kept
// in the stored payload, or dropped with a superseded row); seqs stay unique.
func TestGateFreezeConcurrent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOwnerEnv(t, c, ownerOpts{env: []func(*envOptions){noWorker}})
			// The worker's claim of a job in held waits until the job is released (the supersede-first
			// rounds).
			var hmu sync.Mutex
			held := map[uuid.UUID]chan struct{}{}
			o.gateWorker(t, func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p != notify.HookClaimed {
					return true
				}
				hmu.Lock()
				ch := held[info.Job]
				hmu.Unlock()
				if ch != nil {
					<-ch
				}
				return true
			}, nil)
			o.activate(t)
			ids := map[string]uuid.UUID{}
			for _, uid := range []string{"cp-a", "cp-b"} {
				ids[uid] = uuid.MustParse(o.q("SELECT id::text FROM contact_points WHERE uid = $1 AND org_id = $2", uid, uuid.UUID(o.org)))
				o.limit(t, ids[uid], 1000, 3600)
			}
			// seed gives each contact point without an open digest one, due in a day: while it is
			// pending every notification to the contact point coalesces.
			seed := func(round int) {
				t.Helper()
				for uid, cp := range ids {
					if o.n(t, "SELECT count(*) FROM notify_digests WHERE contact_point_id = $1 AND state = 'open'", cp) > 0 {
						continue
					}
					dg := store.Digest{ID: uuid.New(), JobID: uuid.New(), ContactPointID: cp, IntegrationUID: "hook", IntegrationKind: "webhook",
						Cause: causeRateLimit, State: "open", OpenedAt: o.clock.Now(), DueAt: o.clock.Now().Add(24 * time.Hour)}
					if err := o.db.Tx(itestCtx(t), o.org, func(ctx context.Context, tx *store.OrgTx) error {
						if err := tx.CreateDigest(ctx, dg, 1); err != nil {
							return err
						}
						n := notifytest.Fixture(1)
						b, _ := json.Marshal(n)
						k := sha256.Sum256([]byte(fmt.Sprintf("seed/%s/%d", uid, round)))
						if _, err := tx.AddDigestMemberOf(ctx, dg.ID, k[:], b, o.clock.Now(), nil); err != nil {
							return err
						}
						gk := sha256.Sum256([]byte(n.GroupKey))
						return tx.InsertDeliveryDecision(ctx, store.DeliveryAttempt{JobID: dg.JobID, Status: "coalesced", Reason: seedReason,
							ContactPointID: cp, IntegrationKind: "webhook", GroupKey: gk[:], RouteID: n.RouteID, RoutePath: n.RoutePath, Fencing: 1})
					}); err != nil {
						t.Fatal(err)
					}
				}
			}
			seed(0)
			owner := "cp-a"
			o.f.set(o.org, "e1", owner)
			r1 := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			gh := policy.GroupHash(o.ownerKey(t, 1))
			kept, dropped, raced, freezeFirst, supersedeFirst := 0, 0, 0, 0, 0
			failed := 0
			for round := 1; round <= 50; round++ {
				if round%2 == 1 {
					owner = map[string]string{"cp-a": "cp-b", "cp-b": "cp-a"}[owner]
					o.f.set(o.org, "e1", owner)
				} else {
					o.q(`UPDATE contact_points SET integrations = CASE WHEN jsonb_array_length(integrations) = 1
						THEN integrations || '[{"uid":"x1","kind":"webhook","disabled":true,"settings":{}}]'::jsonb ELSE integrations - 1 END
						WHERE uid = $1 AND org_id = $2 RETURNING 'ok'`, owner, uuid.UUID(o.org))
				}
				// The open digests holding an owner member fall due; their jobs are this round's. Every
				// contact point then has an open digest again, so the deadline's first coalesces.
				rows, err := o.super.Rows(`UPDATE notify_digests d SET due_at = '2000-01-01' WHERE d.org_id = $1 AND d.state = 'open'
					AND EXISTS (SELECT 1 FROM notify_digest_members m WHERE m.org_id = d.org_id AND m.digest_id = d.id AND m.lineage_id IS NOT NULL)
					RETURNING d.job_id::text`, uuid.UUID(o.org))
				if err != nil {
					t.Fatal(err)
				}
				o.at(11*time.Second + time.Duration(round)*time.Minute)
				ctx := itestCtx(t)
				o.d.beginPass()
				o.d.ownerView(ctx, o.org)
				var jds []uuid.UUID
				for _, r := range rows {
					jds = append(jds, uuid.MustParse(r[0]))
				}
				mode := round % 3 // 0: the freeze commits first; 1: the supersede does; 2: a free race
				var release []chan struct{}
				if mode == 1 {
					hmu.Lock()
					for _, jd := range jds {
						ch := make(chan struct{})
						held[jd] = ch
						release = append(release, ch)
					}
					hmu.Unlock()
				}
				var wg sync.WaitGroup
				var flushErr, deadlineErr error
				deadline := func() {
					defer wg.Done()
					_, deadlineErr = o.d.flush(ctx, o.w, o.org, gh)
				}
				wg.Add(1)
				if mode == 2 {
					// The digests' flush and the deadline run together; the worker freezes each digest
					// job as soon as its flush commits.
					go deadline()
					flushErr = o.d.flushDigests(ctx, o.w, []core.OrgID{o.org}, time.Now().Add(10*time.Second))
				} else {
					flushErr = o.d.flushDigests(ctx, o.w, []core.OrgID{o.org}, time.Now().Add(10*time.Second))
					if mode == 0 {
						for _, jd := range jds { // every freeze has committed (its body stored)
							waitGate(t, "the freeze", func() bool {
								return o.q("SELECT (body IS NOT NULL OR done_at IS NOT NULL)::text FROM delivery_jobs WHERE id = $1", jd) == "true"
							})
						}
					}
					go deadline()
				}
				wg.Wait()
				for _, ch := range release { // the supersede has committed: the claims go on
					close(ch)
				}
				if flushErr != nil {
					t.Fatalf("round %d: flush digests: %v", round, flushErr)
				}
				if deadlineErr != nil {
					failed++
					t.Errorf("round %d: deadline: %v", round, deadlineErr)
				}
				seed(round)
				for _, r := range rows {
					jd := uuid.MustParse(r[0])
					raced++
					members := 0
					// A job superseded whole keeps its payload as enqueued: none of it was kept.
					if st := o.waitJob(t, jd); !strings.HasPrefix(st, "expired|"+supersededText) {
						if n := o.digestPayload(t, jd); n.Digest != nil {
							members = len(n.Digest.Members)
						}
					}
					coalesced := o.n(t, "SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND status = 'coalesced'", jd)
					seeds := o.n(t, "SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND status = 'coalesced' AND reason = $2", jd, seedReason)
					sup := o.supersededRows(t, jd)
					if coalesced != members+sup {
						t.Errorf("round %d: job %s: %d coalesced, %d kept, %d superseded", round, jd, coalesced, members, sup)
					}
					switch {
					case round%3 == 0 && (sup != 0 || members != coalesced):
						t.Errorf("round %d (freeze first): job %s kept %d of %d, %d superseded; want every member kept", round, jd, members, coalesced, sup)
					case round%3 == 1 && (members != seeds || sup != coalesced-seeds || sup == 0):
						t.Errorf("round %d (supersede first): job %s kept %d (seeds %d), %d superseded of %d; want every owner member dropped",
							round, jd, members, seeds, sup, coalesced)
					}
					switch round % 3 {
					case 0:
						freezeFirst++
					case 1:
						supersedeFirst++
					}
					kept += members
					dropped += sup
				}
			}
			if raced < 25 || freezeFirst < 8 || supersedeFirst < 8 {
				t.Errorf("%d digest jobs raced a deadline (%d freeze first, %d supersede first), want at least 25 (8, 8)", raced, freezeFirst, supersedeFirst)
			}
			if v := counter(t, o.reg, "dash_alerting_dispatch_failed_total", "stage", "digest"); v != 0 || failed != 0 {
				t.Errorf("%v failed digest flushes, %d failed deadlines", v, failed)
			}
			for _, bad := range []string{"40P01", "55P03", "deadlock", "lock timeout"} {
				if strings.Contains(o.logs.String(), bad) {
					t.Errorf("the logs name %s", bad)
				}
			}
			if n := o.n(t, "SELECT count(*) FROM (SELECT digest_id, seq FROM notify_digest_members GROUP BY 1, 2 HAVING count(*) > 1) x"); n != 0 {
				t.Errorf("%d duplicate seqs", n)
			}
			t.Logf("members kept %d, dropped %d", kept, dropped)
		})
	}
}
