package contacts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The test send (#600 §4, T16-028): a kind=test job on the delivery worker's path, answered by
// the deadline D = start + the contact point's timeout. The work runs in one goroutine; the
// caller only selects on its channels and never waits on the database past D. One state word,
// changed only by CAS, decides the answer at D: test_timeout when the caller's CAS wins (no
// COMMIT is then issued and no job exists), else pending with the job.

// The state word.
const (
	stateNotStarted int32 = iota
	stateCommitIssued
	stateCommitted
	stateTimedOut
)

const (
	// preReadBound bounds step 0 (the plain read of the timeout): the smallest timeoutSeconds.
	preReadBound = time.Second
	// expiryMargin is how much earlier than D the job expires: the send's last moment.
	expiryMargin = 50 * time.Millisecond
	// minSend is the shortest send worth enqueueing.
	minSend = 100 * time.Millisecond
	// minTimeoutMs is delivery_jobs.timeout_ms's CHECK floor; the worker's send deadline is
	// min(timeout_ms, expires_at), so the effective timeout is still the send window.
	minTimeoutMs = 1000
	// commitLimit bounds an issued COMMIT, which D never cancels.
	commitLimit = 5 * time.Second
	// pollEvery is the interval of the outcome reads.
	pollEvery = 100 * time.Millisecond
)

// errNoTime: less than minSend is left before D; nothing is enqueued and the timer answers.
var errNoTime = errors.New("contacts: no time left to send")

// testResult is what the work hands the caller: an outcome or an error.
type testResult struct {
	out core.ContactPointTest
	err error
}

// testRun is one test send.
type testRun struct {
	s                *Service
	org              core.OrgID
	actor            core.Actor
	requestID        string
	uid, integration string
	start            time.Time
	base             context.Context
	job              uuid.UUID
	version          int64 // the contact point's, under the enqueue's lock (work's goroutine only)
	state            atomic.Int32
	kind             atomic.Pointer[string]
	result           chan testResult // capacity 1: the work never blocks on it
	deadline         chan time.Time  // capacity 2: D, then at most one lowering
}

// TestIntegration enqueues a test send of the integration and answers by D: the outcome when the
// job finished, pending with the job once its COMMIT was issued, else ErrTestTimeout; with
// delivery disabled it answers ErrDeliveryDisabled at once. Errors found
// before the commit (ErrNotFound, a ContactPointConflictError, ErrSecretStoreUnconfigured) are
// answered as soon as they are. Its work goroutine may outlive the call: until D for the outcome
// reads, and an issued COMMIT for at most 5 s more.
func (s *Service) TestIntegration(ctx context.Context, rc *core.RequestCtx, uid, integration string) (core.ContactPointTest, error) {
	if !s.delivery {
		// alerting.delivery.enabled is false: nothing is enqueued or sent (#617).
		return core.ContactPointTest{}, ErrDeliveryDisabled
	}
	job, err := core.NewID()
	if err != nil {
		return core.ContactPointTest{}, fmt.Errorf("contacts: job id: %w", err)
	}
	r := &testRun{s: s, org: rc.Org, actor: rc.Actor, requestID: rc.RequestID, uid: uid, integration: integration, start: time.Now(),
		base: context.WithoutCancel(ctx), job: job, result: make(chan testResult, 1), deadline: make(chan time.Time, 2)}
	go r.work()
	timer := time.NewTimer(time.Until(r.start.Add(preReadBound)))
	defer timer.Stop()
	for {
		select {
		case res := <-r.result:
			s.logTest(ctx, r, res)
			return res.out, res.err
		case d := <-r.deadline:
			timer.Reset(time.Until(d))
		case <-timer.C:
			res := testResult{err: core.ErrTestTimeout}
			if !r.state.CompareAndSwap(stateNotStarted, stateTimedOut) {
				res = testResult{out: core.ContactPointTest{Outcome: "pending", Integration: integration, Kind: r.kindOf(), Job: job}}
			}
			s.logTest(ctx, r, res)
			return res.out, res.err
		}
	}
}

func (s *Service) logTest(ctx context.Context, r *testRun, res testResult) {
	outcome := res.out.Outcome
	if res.err != nil {
		outcome = "error"
	}
	s.logger.InfoContext(ctx, "contact point test", "contact_point", r.uid, "integration", r.integration, "job", r.job.String(),
		"outcome", outcome, "elapsed_ms", time.Since(r.start).Milliseconds(), "request_id", r.requestID)
}

func (r *testRun) kindOf() string {
	if k := r.kind.Load(); k != nil {
		return *k
	}
	return ""
}

// fail hands an error found before the commit to the caller, unless the work's deadline had
// passed (a deadline error: the caller's timer answers).
func (r *testRun) fail(ctx context.Context, err error) {
	if ctx.Err() != nil {
		return
	}
	r.result <- testResult{err: mapErr(err)}
}

// work is the test send's goroutine (steps 0 to 3).
func (r *testRun) work() {
	defer call(r.s.hooks.workDone)
	// Step 0: the plain read of the timeout, on its own context (1 s).
	ctx0, cancel0 := context.WithDeadline(r.base, r.start.Add(preReadBound))
	var tPre int
	err := r.s.db.Tx(ctx0, r.org, func(ctx context.Context, tx *store.OrgTx) error {
		row, err := tx.ContactPointByUID(ctx, r.uid)
		if err != nil {
			return err
		}
		d, err := storedDelivery(row.Delivery)
		tPre = d.TimeoutSeconds
		return err
	})
	if err != nil {
		r.fail(ctx0, err)
		cancel0()
		return
	}
	cancel0()
	d := r.start.Add(time.Duration(tPre) * time.Second)
	r.deadline <- d
	// Step 1: the work context is fresh from base with D; a lowering derives a child.
	ctxW, cancelW := context.WithDeadline(r.base, d)
	defer cancelW()
	// The commit's budget starts when COMMIT is issued, not before the lock (#600 review r1).
	commitCtx := func() (context.Context, context.CancelFunc) { return context.WithTimeout(r.base, commitLimit) }
	wctx, cancelLow := ctxW, context.CancelFunc(func() {})
	defer func() { cancelLow() }()
	err = r.s.db.TxWith(ctxW, r.org, store.TxOptions{CommitCtx: commitCtx, BeforeCommit: r.beforeCommit},
		func(ctx context.Context, tx *store.OrgTx) error {
			row, err := tx.LockContactPoint(ctx, r.uid)
			if err != nil {
				return err
			}
			call(r.s.hooks.afterLock)
			del, err := storedDelivery(row.Delivery)
			if err != nil {
				return err
			}
			if locked := r.start.Add(time.Duration(del.TimeoutSeconds) * time.Second); locked.Before(d) {
				d = locked
				r.deadline <- d
				wctx, cancelLow = context.WithDeadline(ctxW, d) //nolint:gosec // cancelLow runs in work's deferred func
				ctx = wctx
			}
			return r.enqueue(ctx, tx, row, d)
		})
	switch {
	case err == nil:
		r.state.CompareAndSwap(stateCommitIssued, stateCommitted)
	case r.state.Load() == stateCommitIssued, errors.Is(err, store.ErrCommitDeclined):
		// The COMMIT was issued and failed (its outcome is the job's), or the caller's timer won
		// and nothing was committed: either way the timer answers.
		return
	case errors.Is(err, errNoTime):
		return // too little time left to send: the timer answers
	default:
		r.fail(wctx, err)
		return
	}
	// Step 3: the job's outcome, every 100 ms until D.
	r.poll(wctx)
}

// enqueue is the rest of step 1 under the lock: the integration's checks, the job and the
// contact_point.test audit event.
func (r *testRun) enqueue(ctx context.Context, tx *store.OrgTx, row store.ContactPointRow, d time.Time) error {
	stored, err := decodeStored(row.Integrations)
	if err != nil {
		return err
	}
	idx := slices.IndexFunc(stored, func(s integ) bool { return s.UID == r.integration })
	if idx < 0 {
		return core.ErrNotFound
	}
	in := stored[idx]
	if in.Disabled {
		return &core.ContactPointConflictError{Reason: core.ConflictIntegrationDisabled}
	}
	pending, err := tx.PendingTestJob(ctx, row.ID, in.UID)
	if err != nil {
		return err
	}
	if pending {
		return &core.ContactPointConflictError{Reason: core.ConflictTestRunning}
	}
	if nt, ok := notify.Lookup(in.Kind); ok {
		raw, err := json.Marshal(in.Settings)
		if err != nil {
			return err
		}
		// A secret no longer bound to these settings (#574: email's password and another relay,
		// after an edit outside the API) is never tested: supply it again first.
		if b, ok := nt.(notify.SecretBinder); ok && !b.SecretsBound(raw) {
			// The bound secret: email's password, a webhook's OAuth2 client secret (#602).
			slot := "/auth/password"
			if in.Kind == "webhook" {
				slot = "/auth/clientSecret"
			}
			return &core.FieldsError{Fields: []core.FieldIssue{{Pointer: "/integrations/" + strconv.Itoa(idx) + "/settings" + slot,
				Key: "contact.secret.rebind_required"}}}
		}
		if sf, ok := nt.(notify.SecretFields); ok {
			refs, err := sf.SecretRefs(raw)
			if err == nil && len(refs) > 0 && !r.s.sec.Enabled() {
				return core.ErrSecretStoreUnconfigured
			}
		}
	}
	now := time.Now()
	send := d.Add(-expiryMargin).Sub(now)
	if send < minSend {
		return errNoTime
	}
	payload, err := json.Marshal(notify.TestNotification(row.UID, row.Name, now))
	if err != nil {
		return err
	}
	kind := in.Kind
	r.kind.Store(&kind)
	r.version = row.Version
	n, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: r.job, IdemKey: notify.JobKey([]byte("test:"+r.job.String()), idx),
		ContactPointID: row.ID, IntegrationUID: in.UID, IntegrationIdx: int16(idx), IntegrationKind: in.Kind, Kind: "test", MaxAttempts: 1, // #nosec G115 -- at most 20 integrations
		TimeoutMs: max(minTimeoutMs, send.Milliseconds()), ExpiresAt: d.Add(-expiryMargin), Fencing: 0, Payload: payload}})
	if err != nil {
		return err
	}
	if n != 1 {
		return errors.New("contacts: the test job was not enqueued")
	}
	diff, err := json.Marshal(map[string]string{"integration": in.UID, "kind": in.Kind, "job": r.job.String()})
	if err != nil {
		return err
	}
	return r.s.audit(ctx, tx, &core.RequestCtx{Org: r.org, Actor: r.actor, RequestID: r.requestID}, "contact_point.test", row.UID, diff)
}

// beforeCommit is step 2: the work's CAS. Lost (the caller's timer won), the transaction rolls
// back and nothing is sent.
func (r *testRun) beforeCommit() bool {
	call(r.s.hooks.beforeCAS)
	if !r.state.CompareAndSwap(stateNotStarted, stateCommitIssued) {
		return false
	}
	call(r.s.hooks.afterCAS)
	return true
}

// poll reads the job's outcome every 100 ms until it is done or ctx ends.
func (r *testRun) poll(ctx context.Context) {
	t := time.NewTicker(pollEvery)
	defer t.Stop()
	for {
		var o store.TestOutcome
		var host string
		err := r.s.db.Tx(ctx, r.org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			if o, err = tx.DeliveryTestOutcome(ctx, r.job); err != nil || !o.Done {
				return err
			}
			host, err = r.refusedHost(ctx, tx, o)
			return err
		})
		if err == nil && o.Done {
			out := testOutcome(o, r.integration, r.kindOf(), r.job)
			if host != "" {
				out.Host = &host
			}
			r.result <- testResult{out: out}
			return
		}
		if err != nil && ctx.Err() == nil {
			r.s.logger.Warn("contact point test outcome", "job", r.job.String(), "error", err.Error())
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// refusedHost is the host the egress policy refused, as it was saved (#767); "" when the test was
// not refused, no host is recorded, or the contact point changed since the test was enqueued (the
// host read now may not be the one refused).
func (r *testRun) refusedHost(ctx context.Context, tx *store.OrgTx, o store.TestOutcome) (string, error) {
	refusal, token := refusalOf(o)
	if refusal == "" {
		return "", nil
	}
	row, err := tx.ContactPointByUID(ctx, r.uid)
	if errors.Is(err, core.ErrNotFound) {
		return "", nil // deleted meanwhile
	}
	if err != nil {
		return "", err
	}
	if token && refusal != core.RefusalScheme {
		if row.Version != r.version {
			return "", nil
		}
		return tokenHost(row.Integrations, r.integration)
	}
	// The receiver: also for a token request's scheme refusal, since a token URL is always https
	// and the receiver's scheme is checked first.
	host, _, err := tx.IntegrationHost(ctx, row.ID, r.integration)
	if err != nil {
		return "", err
	}
	// The version is read again after the host: equal to the enqueue's, the host is that version's.
	switch row, err = tx.ContactPointByUID(ctx, r.uid); {
	case errors.Is(err, core.ErrNotFound):
		return "", nil
	case err != nil:
		return "", err
	case row.Version != r.version:
		return "", nil
	}
	return host, nil
}

// tokenHost is the host of the integration's OAuth2 token URL, a plain setting.
func tokenHost(integrations []byte, uid string) (string, error) {
	stored, err := decodeStored(integrations)
	if err != nil {
		return "", err
	}
	for _, in := range stored {
		if in.UID == uid {
			settings, _ := in.Settings.(map[string]any)
			auth, _ := settings["auth"].(map[string]any)
			u, _ := auth["tokenUrl"].(string)
			return notify.URLHost(u), nil
		}
	}
	return "", nil
}

// refusalOf is the egress policy's refusal of a failed test and whether its OAuth2 token request
// was refused; "" when the policy did not refuse it. A redirect is the receiver's answer.
func refusalOf(o store.TestOutcome) (refusal core.DeliveryRefusal, token bool) {
	if o.Status != "failed" {
		return "", false
	}
	var reason, class string
	switch {
	case o.Attempt != nil && o.Attempt.ErrorClass != nil:
		reason, class = o.Attempt.Refusal, *o.Attempt.ErrorClass
	case o.Attempt == nil:
		reason, class, token = o.TokenReason, o.TokenClass, true
	}
	if class != string(secrets.ClassInternal) || testRefusal(core.DeliveryRefusal(reason)) == "" {
		return "", false
	}
	return core.DeliveryRefusal(reason), token
}

// testRefusal is a refusal's reason in a test's answer (#767), "" for any other value. The two
// address rules give one reason: a test is a probe on demand, and told apart they would let a
// tenant find the cluster's ranges by testing addresses.
func testRefusal(r core.DeliveryRefusal) string {
	switch r {
	case core.RefusalMode:
		return "egress_mode"
	case core.RefusalScheme:
		return "egress_scheme"
	case core.RefusalHost:
		return "egress_host"
	case core.RefusalDeniedCIDR, core.RefusalClusterCIDR:
		return "egress_address"
	case core.RefusalRedirect:
	}
	return ""
}

func ptr[T any](v T) *T { return &v }

// testOutcome maps a finished test job to its answer (#600 §4).
func testOutcome(o store.TestOutcome, integration, kind string, job uuid.UUID) core.ContactPointTest {
	out := core.ContactPointTest{Integration: integration, Kind: kind, Job: job}
	a := o.Attempt
	refused := func() {
		if refusal, _ := refusalOf(o); refusal != "" {
			out.Reason = ptr(testRefusal(refusal))
		}
	}
	answered := func() {
		out.LatencyMs = a.LatencyMs
		if a.ResponseCode != nil && *a.ResponseCode >= 100 && *a.ResponseCode <= 599 {
			out.Status, out.ContentKind, out.ResponseLength = a.ResponseCode, a.ContentType, a.ResponseLength
		}
	}
	switch {
	case o.Status == "delivered" && a != nil:
		out.Outcome = "success"
		answered()
	case o.Status == "failed" && a != nil && a.Status == "unknown":
		out.Outcome, out.Class, out.Reason = "failed", ptr("unknown"), ptr("outcome_unknown")
	case o.Status == "failed" && a != nil && a.LatencyMs == nil && a.ResponseCode == nil:
		// An attempt closed without its send (a mark whose answer was lost): not sent.
		out.Outcome, out.Class, out.Reason = "failed", ptr("not_sent"), ptr(notify.TestReason(o.LastError))
	case o.Status == "failed" && a != nil:
		out.Outcome = "failed"
		out.Class = a.ErrorClass
		if out.Class == nil {
			out.Class = ptr("unknown")
		}
		answered()
		refused()
	case o.Status == "failed" && a == nil && o.TokenClass != "":
		// A failed credential request (#602, ADR-0085): no receiver attempt; its class.
		out.Outcome, out.Class = "failed", ptr(o.TokenClass)
		refused()
	default:
		out.Outcome, out.Class, out.Reason = "failed", ptr("not_sent"), ptr(notify.TestReason(o.LastError))
	}
	return out
}
