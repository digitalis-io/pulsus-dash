package notify

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Credential requests (#602, ADR-0085): a TokenSource's token request runs before the receiver
// mark, in its own UseAll over its own secrets. It is not a delivery send: it has no mark and no
// attempt row. A failure is recorded on the job row together with its retry or fail decision, in
// one transaction fenced by the claim token; a result whose claim was taken over writes nothing.
// A crash before that transaction leaves nothing to reconcile: the next claim requests again.

// TokenUsability is implemented by a TokenSource's credential whose lifetime the worker rechecks
// immediately before the receiver mark (#602: the OAuth2 access token's 30 s acquire margin).
type TokenUsability interface{ UsableAtMark() bool }

// errTokenStale rolls back a mark transaction whose credential lost its acquire margin.
var errTokenStale = errors.New("notify: credential under its acquire margin at the mark")

// staleToken is the outcome of a credential that lost its acquire margin before the mark: the
// token step's token_expired (retryable), as if the request had answered it (ADR-0085 §4).
func staleToken() Outcome {
	return Classify(secrets.UseAll(nil, func([][]byte) error {
		return &secrets.TokenEndpoint{Code: http.StatusOK, Reason: "token_expired"}
	}), false)
}

// acquireToken runs the token step and reports whether the run goes on to the mark (r.token set).
// Otherwise the outcome is written, the claim released, or (a crash hook) nothing done.
func (r *job) acquireToken(ctx context.Context) bool {
	w := r.w
	ts, ok := r.nt.(TokenSource)
	if !ok {
		r.releasePlains()
		r.finish(ctx, "failed", msgInternal, string(secrets.ClassInternal))
		return false
	}
	dc := r.ctx(r.j.Attempt)
	// A strict job's request ends by its expiry (#600, #645): its caller is answered by then.
	tctx, cancel := ctx, context.CancelFunc(func() {})
	if r.strict() {
		tctx, cancel = context.WithDeadline(ctx, r.expiry())
	}
	var tok any
	err := secrets.UseAll(r.tokPlain, func(bs [][]byte) error {
		dc.Secrets = make(map[string][]byte, len(bs))
		for i, k := range r.tokKeys {
			dc.Secrets[k] = bs[i]
		}
		defer func() { dc.Secrets = nil }()
		var err error
		tok, err = ts.AcquireToken(tctx, dc)
		return err
	})
	cancel()
	r.tokPlain = nil // consumed by UseAll
	if !w.at(hookAfterToken, r.info) {
		r.releasePlains()
		return false
	}
	if err == nil {
		r.token = tok
		return true
	}
	r.releasePlains()
	var se *secrets.SendError
	if errors.As(err, &se) && se.Stack() != "" {
		w.logger.Error("alerting_delivery_token_panic", "org", r.org.String(), "job", r.j.ID.String(), "error", se.Error(), "frames", se.Stack())
	}
	switch {
	case ctx.Err() != nil:
		// The drain or the run's end (3d): nothing is recorded; the job is due again.
		r.releaseClaim(ctx)
	case r.strict() && r.strictExpired():
		r.expire(ctx, msgNotSent)
	default:
		r.tokenFailed(ctx, Classify(err, false))
	}
	return false
}

// tokenReason is the reason a failed token request keeps: the class's reason, else the egress
// refusal's.
func tokenReason(o Outcome) string {
	if o.Reason != "" {
		return o.Reason
	}
	return o.Refusal
}

// tokenFailed records a failed token request and decides the job in one fenced transaction
// (ADR-0085 §1, §3): a permanent failure or a test job's ends it failed; a transient one is
// retried while token_attempts + 1 is under max_token_attempts (max_attempts), or without a cap
// while a lost receiver mark is unresolved, never past the lifetime (expired); otherwise it ends
// failed.
func (r *job) tokenFailed(ctx context.Context, o Outcome) {
	w := r.w
	f := store.TokenFailure{Status: o.Status, Class: string(o.Class), Reason: tokenReason(o)}
	retryable := o.Kind == KindRetryable || o.Kind == KindRateLimited
	next := r.j.TokenAttempts + 1
	retry := retryable && r.j.Kind != "test" && (next < r.j.MaxAttempts || r.j.ReceiverUnknown)
	var wait time.Duration
	beyond := false
	if retry {
		wait = max(o.RetryAfter, Backoff(next, w.rand()))
		beyond = wait > r.remaining()
	}
	decision := "failed"
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		switch {
		case retry && !beyond:
			decision = "retry"
			rows, err = tx.TokenRetry(ctx, r.j.ID, r.j.ClaimToken, wait, o.Error, f)
		case retry:
			decision = "expired"
			if rows, err = tx.TokenFail(ctx, r.j.ID, r.j.ClaimToken, "expired", msgBeyondLifetime, f); err == nil && rows > 0 {
				err = tx.InsertDeliveryDecision(ctx, r.decision(msgBeyondLifetime))
			}
		default:
			rows, err = tx.TokenFail(ctx, r.j.ID, r.j.ClaimToken, "failed", o.Error, f)
		}
		return err
	})
	if err == nil && rows > 0 {
		if decision != "retry" {
			w.m.attempts.WithLabelValues(r.integ.Kind, decision).Inc()
		}
		// Fixed text and tokens only: never the request, the answer or a secret.
		w.logger.Warn("alerting_delivery_token_failed", "org", r.org.String(), "contact_point", r.cp.UID, "job", r.j.ID.String(),
			"kind", r.integ.Kind, "token_attempt", next, "code", o.Status, "class", string(o.Class), "reason", f.Reason,
			"decision", decision, "error", o.Error)
	}
	r.hookFinalised(rows)
}

// notSent records a marked attempt the notifier refused before the wire (ADR-0085 §4): its row
// is not_sent (no latency, no answer), counted in not_sent_attempts, never in max_attempts or
// lost_resends, and receiver_unknown stays as it was. A notification job is retried after the
// normal backoff (expired past its lifetime); a test job ends failed, not sent.
func (r *job) notSent(ctx context.Context, attempt int64) {
	w := r.w
	test := r.j.Kind == "test"
	ordinary := max(attempt-r.j.LostResends-r.j.NotSentAttempts-1, 1)
	wait := Backoff(ordinary, w.rand())
	beyond := !test && wait > r.remaining()
	rowStatus, outcome := "retrying", "not_sent"
	switch {
	case test:
		rowStatus, outcome = "failed", "failed"
	case beyond:
		rowStatus, outcome = "expired", "expired"
	}
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.LockDeliveryJob(ctx, r.j.ID); err != nil {
			return err
		}
		n, err := tx.MarkNotSent(ctx, r.j.ID, r.j.ClaimToken, attempt, rowStatus, msgTokenNotSent)
		if err != nil || n == 0 {
			return err
		}
		switch {
		case test:
			rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, "failed", msgTokenNotSent)
		case beyond:
			rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, "expired", msgBeyondLifetime)
		default:
			rows, err = tx.RetryDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, wait, msgTokenNotSent)
		}
		return err
	})
	if err == nil && rows > 0 {
		w.m.attempts.WithLabelValues(r.integ.Kind, outcome).Inc()
		w.logger.Warn("alerting_delivery_not_sent", "org", r.org.String(), "contact_point", r.cp.UID, "job", r.j.ID.String(),
			"kind", r.integ.Kind, "attempt", attempt, "not_sent", strconv.FormatInt(r.j.NotSentAttempts+1, 10), "error", msgTokenNotSent)
	}
	r.hookFinalised(rows)
}
