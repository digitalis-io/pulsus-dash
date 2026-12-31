package notify

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// MsgSendToken is the last_error of a job that waits for a token of the send log (#633).
const MsgSendToken = "waiting for a send token"

// The worker's fixed messages: the only texts besides SendError.Error() that reach last_error,
// the attempt rows and the logs.
const (
	msgDeleted          = "contact point deleted"
	msgRemoved          = "integration removed"
	msgDisabled         = "integration disabled"
	msgKind             = "integration kind not supported"
	msgKindChanged      = "integration kind changed"
	msgSettings         = "invalid integration settings"
	msgPayload          = "invalid notification payload"
	msgRender           = "notification could not be rendered"
	msgRedaction        = "redaction policy failed"
	msgTestMarker       = "test marker could not be preserved"
	msgPushLink         = "push link unavailable"
	msgPushLinkRedacted = "push link could not be preserved"
	msgRedactionRead    = "redaction policy unavailable"
	msgRedactionOK      = "redaction policy recovered"
	msgSecret           = "secret not usable"
	msgSecretStore      = "secret store unavailable"
	msgTestUnknown      = "test outcome unknown"
	msgLostUnknown      = "claim expired; outcome unknown"
	msgBeyondLifetime   = "retry-after beyond delivery lifetime"
	msgNotSent          = "not sent within delivery lifetime"
	msgInternal         = "internal error"
	msgMarkFailed       = "mark failed"
	msgRulePaused       = core.DeliveryHeldRulePaused
	msgSendToken        = MsgSendToken
	// msgSuperseded is the last_error of owner work refused at the send gate (#703); the outcome
	// trigger counts no health outcome for it.
	msgSuperseded = "superseded: receiver changed"
	// msgNewer ends a job a newer one of its lane supersedes (#754, #772); the outcome trigger counts
	// no health outcome for it either. msgLaneHeld holds one while an earlier job of its lane is in
	// flight, msgLaneNewer one while a newer job that passed it is.
	msgNewer     = "superseded: newer notification"
	msgLaneHeld  = "waiting for an earlier notification of the group"
	msgLaneNewer = "waiting for a newer notification of the group in flight"
	// msgGroupBusy holds a message while another of one of its groups is being sent, one of the two in a digest; msgSentUnread puts one off when what
	// was sent since can't be read (ADR-0086 §10).
	msgGroupBusy  = "waiting for another notification of the group in flight"
	msgSentUnread = "newer messages could not be read"
	// msgStuck parks a job whose load or mark keeps failing, so that its lane goes on (#772). A newer job
	// takes over nothing from one: its alerts may be what cannot be prepared.
	msgStuck = "notification could not be prepared"
	// msgTicketSettle holds a job of a ticket whose create may be under way or have lost its answer (#757).
	msgTicketSettle = "waiting to see whether the ticket exists"
	// msgTokenNotSent is the not_sent attempt's error (#602, ADR-0085 §4): the access token had
	// less than the wire margin left when the request would have been written.
	msgTokenNotSent = "not sent: access token expiring"
)

// pauseRecheckDefault is how long a job of a paused rule is deferred before it is looked at again.
const pauseRecheckDefault = 30 * time.Second

// maxBody is the largest stored body (delivery_jobs.body).
const maxBody = 4 << 20

// integration is one element of contact_points.integrations.
type integration struct {
	UID      string          `json:"uid"`
	Kind     string          `json:"kind"`
	Disabled bool            `json:"disabled"`
	Settings json.RawMessage `json:"settings"`
}

// job is one claimed job's run.
type job struct {
	w     *Worker
	org   core.OrgID
	j     store.ClaimedJob
	t0    time.Time
	T     time.Duration
	n     Notification
	info  *HookInfo
	base  store.DeliveryAttempt // the fields of every row of this job
	cp    store.ContactPointRow
	integ integration
	nt    Notifier
	body  []byte
	keys  []string
	plain []secrets.Plain
	// A TokenSource's credential request (#602, ADR-0085): the secrets the token step opens, apart
	// from the send's, and the credential it obtained (DeliveryCtx.Token).
	tokKeys  []string
	tokPlain []secrets.Plain
	token    any
	// The rate limits (#633): the integration's destination host (with host limits set), whether
	// it must be recorded again before the mark, and a digest's packing (its members sent).
	host       string
	hostRepair bool
	digestP    int
	digestAll  []Alert
	// A GoneTracker's endpoint version, read with its secrets, and the attempt's send sequence
	// (#662).
	pushRef uuid.UUID
	pushVer time.Time
	pushSeq int64
	// groupIDOf is the group id of a group key under the organisation's key, in the render's
	// transaction: a digest member sent alone is rendered under its own group's id (#662).
	groupIDOf func(groupKey string) (string, error)
	// lib is the organisation's template library as the render's one statement read it (#628);
	// nil renders the defaults alone.
	lib model.Library
	// The notification preview's seams (#709), unset in the worker: diag is told of each
	// override that fell back; digestFixed is a recovered digest prefix (renderDigest packs
	// exactly it); oversize is the body of a render over maxBody (renderTooLarge).
	diag        func(model.SlotError)
	digestFixed int
	oversize    []byte
	// The send gate's freeze of a digest (#703): the payload's digest and pause rules as claimed
	// (each render's freeze filters them afresh) and the owner members' lineages by hex key.
	origDigest    *model.Digest
	origRules     *[]uuid.UUID
	memberLineage map[string]uuid.UUID
	// newChanged: the marks of new alerts (#783) differ from the payload as claimed (markNew).
	newChanged bool
	// incidentKey is an IncidentKeyed notifier's dedup key (#754).
	incidentKey string
	// ticket is a Ticketed notifier's ticket at the mark (#757).
	ticket ticketRun
	// takenOver: the notification took over alerts of earlier messages, which the payload as claimed does
	// not have (#772).
	takenOver bool
	// late: the send would not have ended inside the claim, so it did not start (#754).
	late bool
}

// errStop ends a load whose outcome is already decided (written or not).
var errStop = errors.New("notify: run ended")

// remaining is the job's delivery lifetime left, to its local expiry.
func (r *job) remaining() time.Duration { return time.Until(r.expiry()) }

// expiry is the job's expires_at as one absolute instant on the local monotonic clock (#600,
// #645 §4.3): the time Postgres reported left at the claim (expires_at − DBNow, DBNow the claim
// statement's clock_timestamp()), from the local instant taken just before the claim statement
// was sent. The wait for a connection and BEGIN come before that instant and are never charged;
// every delay after it only makes the instant earlier, so it is never later than the true
// expires_at, and it holds without Postgres. Every strict check uses this one instant.
func (r *job) expiry() time.Time {
	at := r.j.Local
	if at.IsZero() {
		at = r.t0
	}
	return at.Add(r.j.ExpiresAt.Sub(r.j.DBNow))
}

// strict reports whether the job's expires_at is a hard limit on every send start: a test job
// (#600) or a parked heartbeat job (#645).
func (r *job) strict() bool { return r.j.Kind == "test" || r.j.SendAt != nil }

// strictExpired reports whether the job is strict and at or past its local expiry.
func (r *job) strictExpired() bool { return r.strict() && !time.Now().Before(r.expiry()) }

// sendDeadline is the send's deadline: start + the job's timeout, and for a test job no later
// than its expires_at. A heartbeat that started before its expiry runs its full timeout (≤ 5 s,
// #645 §4.3): only its start is bounded by the expiry.
func (r *job) sendDeadline(start time.Time) time.Time {
	d := start.Add(r.T)
	if r.j.Kind == "test" && r.expiry().Before(d) {
		d = r.expiry()
	}
	return d
}

// claimDeadline is the claim's local deadline (ADR-0074 §2): 1 s inside the claim of
// 3·T + 10 s, from t0, taken before the claim statement was sent, so it is never later than the
// claim's end on the database clock.
func (r *job) claimDeadline() time.Time { return r.t0.Add(3*r.T + 10*time.Second - time.Second) }

// finaliseDeadline is the deadline of the finalise after a send that starts at now (#716): the
// claim's local deadline minus finaliseMargin, so a slow commit still lands within the claim and
// is not resent as a lost attempt. It is never sooner than the old flat budget (now +
// finaliseLimit): a finalise that starts near or after the claim's end still records its own
// attempt row (a late result, ADR-0074 §3), and the claim token fences the job row. inClaim
// reports whether the deadline is the claim's: only then does a commit land within the claim.
func (r *job) finaliseDeadline(now time.Time) (time.Time, bool) {
	d := r.claimDeadline().Add(-finaliseMargin)
	if floor := now.Add(finaliseLimit); d.Before(floor) {
		return floor, false
	}
	return d, true
}

// run delivers one claimed job (plan #572 §4).
func (w *Worker) run(ctx context.Context, org core.OrgID, j store.ClaimedJob, t0 time.Time) {
	r := &job{w: w, org: org, j: j, t0: t0, T: time.Duration(j.TimeoutMs) * time.Millisecond,
		info: &HookInfo{Job: j.ID, Token: j.ClaimToken, Attempt: j.Attempt, Local: j.Local}}
	defer func() {
		if p := recover(); p != nil {
			// The panic value is never logged: it can hold anything (T18-030).
			w.logger.Error("alerting_delivery_panic", "org", org.String(), "job", j.ID.String(), "error", msgInternal,
				"frames", secrets.Frames())
			r.releasePlains()
			r.finish(ctx, "failed", msgInternal, "")
		}
	}()
	if err := json.Unmarshal(j.Payload, &r.n); err != nil {
		r.finish(ctx, "failed", msgPayload, "")
		return
	}
	gk := sha256.Sum256([]byte(r.n.GroupKey))
	r.base = store.DeliveryAttempt{JobID: j.ID, ContactPointID: j.ContactPointID, IntegrationIdx: j.IntegrationIdx,
		GroupKey: gk[:], RouteID: r.n.RouteID, RoutePath: r.n.RoutePath, Fencing: j.ClaimToken}
	if !w.at(hookClaimed, r.info) {
		return
	}
	if j.Lost {
		w.m.claimsExpired.WithLabelValues(strconv.FormatBool(j.Marked)).Inc()
		w.logger.Warn("alerting_delivery_claim_expired", "org", org.String(), "job", j.ID.String(), "marked", j.Marked)
	}
	if j.Marked {
		// An unknown outcome (ADR-0074), converted by this claim or by an earlier claimant that
		// died before deciding (unknown_pending): never failed for a notification, never counted
		// against max_attempts; resent with the same key and body under the backoff. Every
		// decision below clears unknown_pending in the same statement.
		if j.Converted {
			w.m.attempts.WithLabelValues("", "unknown").Inc()
		}
		if j.Kind == "test" {
			r.finish(ctx, "failed", msgTestUnknown, "")
			return
		}
		wait := Backoff(j.Attempt, w.rand())
		if wait > r.remaining() {
			r.expire(ctx, msgBeyondLifetime)
			return
		}
		r.retry(ctx, wait, msgLostUnknown)
		return
	}
	// A strict job (a test job, #600; a heartbeat, #645) is never sent at or after its expires_at:
	// the API answers its caller by then, a receiver's silence means the pipeline stopped. Its
	// clock is the local expiry instant.
	if j.DBNow.After(j.ExpiresAt) || r.strictExpired() {
		r.expire(ctx, msgNotSent)
		return
	}
	// The last claim expired without a mark: when that keeps happening, the mark itself is failing.
	if j.Lost && r.stuck(ctx) {
		r.retry(ctx, stuckPark, msgStuck)
		return
	}
	if !r.load(ctx) {
		return
	}
	if !w.at(hookBeforeCheck, r.info) {
		r.releasePlains()
		return
	}
	// A TokenSource's credential request (#602, ADR-0085), before the receiver mark: no mark and
	// no attempt row; a failure is recorded on the job and decided in one fenced transaction.
	if len(r.tokKeys) > 0 && !r.acquireToken(ctx) {
		return
	}
	// The local deadline: one second inside the claim; a send starts only with 3·T left, so the
	// mark, the send (T) and the finalise end before the claim does.
	deadline := r.claimDeadline()
	if time.Until(deadline) < 3*r.T {
		r.releasePlains()
		r.releaseClaim(ctx)
		return
	}
	if r.strictExpired() {
		r.releasePlains()
		r.expire(ctx, msgNotSent)
		return
	}
	if !w.at(hookBeforeMark, r.info) {
		r.releasePlains()
		return
	}
	mark := r.base
	mark.IntegrationKind = r.integ.Kind
	// The payload hash is of the bytes the receiver gets: email's MIME suffix, not its frame.
	wire := r.body
	if wp, ok := r.nt.(WirePayload); ok {
		wire = wp.Wire(r.body)
	}
	ph := sha256.Sum256(wire)
	mark.PayloadHash = ph[:]
	var attempt int64
	var ok, held, waiting, settling, superseded, newer bool
	if tk, isTicketed := r.nt.(Ticketed); isTicketed && j.Kind != "test" {
		r.ticket.key = ticketKey(j.ContactPointID, r.incidentKey, tk.TicketPlace(r.integ.Settings))
	}
	var laneHeld string // why the job waits for another of its lane, "" when it does not
	var heldRows int64
	var left uuid.UUID // the job of what is left of a message that had old news
	// A strict job's mark runs under its expiry (#600 review r2, #645): the pool acquire, the lock
	// wait and the statement all end by then (its context and lock_timeout), and the statement
	// re-checks expires_at against the clock.
	mctx, cancelMark := ctx, context.CancelFunc(func() {})
	if r.strict() {
		mctx, cancelMark = context.WithDeadline(ctx, r.expiry())
	}
	err := w.o.DB.Tx(mctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		if r.strict() {
			if err := tx.SetLockTimeout(ctx, time.Until(r.expiry())); err != nil {
				return err
			}
		}
		// The send gate (#703 §4.2): an owner job's lineage is read FOR SHARE until COMMIT, before
		// anything else: an owner change waits for this mark, or this mark sees it and refuses the
		// job (expired, superseded, no mark, no send).
		if j.LineageID != nil {
			gone, err := tx.LineageGate(ctx, *j.LineageID)
			if err != nil {
				return err
			}
			if gone {
				superseded = true
				if heldRows, err = tx.SupersedeJob(ctx, j.ID, j.ClaimToken); err != nil || heldRows == 0 {
					return err
				}
				return tx.InsertDeliveryDecision(ctx, r.supersededDecision(r.base))
			}
			w.at(hookGated, r.info)
		}
		// The job's lane (#754, #772), under the lane's lock until COMMIT. A newer job supersedes this
		// one (never sent): for an Ordered kind any newer job, for the others one that was delivered,
		// which carried what only this one told. An earlier one in flight holds it briefly, and for the others
		// a newer one that passed it does. Before the pause and the send log, so neither a superseded
		// nor a held job waits for a rule or spends a token.
		if j.OrderKey != nil && j.OrderSeq != nil {
			if err := tx.LockOrderLane(ctx, j.OrderKey); err != nil {
				return err
			}
			lane, err := tx.OrderLaneState(ctx, j.OrderKey, *j.OrderSeq)
			if err != nil {
				return err
			}
			latest := IsOrdered(j.IntegrationKind)
			until := lane.InFlightUntil
			laneHeld = ""
			switch {
			case latest && lane.Newer, lane.NewerDelivered:
				superseded, newer = true, true
				if heldRows, err = tx.SupersedeByNewer(ctx, j.ID, j.ClaimToken); err != nil || heldRows == 0 {
					return err
				}
				return tx.InsertDeliveryDecision(ctx, r.newerDecision())
			case until != nil:
				laneHeld = msgLaneHeld
			case !latest && lane.NewerInFlightUntil != nil:
				laneHeld, until = msgLaneNewer, lane.NewerInFlightUntil
			}
			if laneHeld != "" {
				wait := min(laneHoldMax, max(until.Sub(lane.Now), laneHoldMin))
				heldRows, err = tx.HoldDeliveryJob(ctx, j.ID, j.ClaimToken, wait, laneHeld)
				return err
			}
		}
		// Nothing older than what was already sent (ADR-0086 §10).
		if r.ordered() {
			wait, old, err := r.sentSince(ctx, tx)
			switch {
			case err != nil:
				return err
			case wait > 0:
				laneHeld = msgGroupBusy
				heldRows, err = tx.HoldDeliveryJob(ctx, j.ID, j.ClaimToken, wait, laneHeld)
				return err
			case old != nil:
				superseded, newer = true, true
				heldRows, left, err = r.leaveOut(ctx, tx, old)
				return err
			}
		}
		// The originating rule's pause is checked in the transaction that would mark the attempt
		// (#616): a paused rule's notification is deferred, never sent, whether it is a first
		// attempt queued before the pause or a retry falling due during it.
		for _, rule := range r.rules() {
			// FOR KEY SHARE until COMMIT: a pause committing after this read waits for this mark.
			paused, err := tx.RulePausedForMark(ctx, rule)
			if err != nil {
				return err
			}
			if paused {
				// Deferred in this transaction, under the rule's KEY SHARE: a resume (FOR UPDATE)
				// waits for it and then wakes the job, so no deferral lands after a resume.
				held = true
				heldRows, err = tx.HoldDeliveryJob(ctx, j.ID, j.ClaimToken, r.pauseWait(), msgRulePaused)
				return err
			}
		}
		// A ticket whose create may be under way, or lost its answer (#757, ADR-0088): held until it would
		// show in a search. Before the send log: a held job spends no token.
		if r.ticket.key != nil {
			wait, mine, err := r.ticketMark(ctx, tx)
			if err != nil || !mine {
				return err
			}
			if wait > 0 {
				settling = true
				heldRows, err = tx.HoldDeliveryJob(ctx, j.ID, j.ClaimToken, wait, msgTicketSettle)
				return err
			}
		}
		// The send log (#633 §4.4): every attempt of a limited job takes a token of its
		// integration's and its host's logs, or is held until the next one.
		if r.limited() {
			wait, err := r.sendToken(ctx, tx)
			if err != nil {
				return err
			}
			if wait > 0 {
				waiting = true
				heldRows, err = tx.HoldDeliveryJob(ctx, j.ID, j.ClaimToken, wait, msgSendToken)
				return err
			}
		}
		// A GoneTracker's send sequence (#662), taken immediately before the mark: of two
		// attempts, the one that marks later has the larger value.
		seq, err := r.takePushSeq(ctx, tx)
		if err != nil {
			return err
		}
		mark.SendSeq = seq
		// The credential's acquire margin, under the job-row lock the mark then holds (#602,
		// ADR-0085 §4): the row is locked first (fenced by the claim token; BumpAttempt takes the
		// same lock, last, as before), so no lock wait falls between the check and the mark. A
		// token under its margin is not marked: this transaction rolls back (a send token taken
		// above is not spent).
		if tu, ok := r.token.(TokenUsability); ok {
			held, err := tx.LockClaimedJob(ctx, j.ID, j.ClaimToken)
			if err != nil {
				return err
			}
			if held && !tu.UsableAtMark() {
				return errTokenStale
			}
		}
		attempt, ok, err = tx.MarkSendStarted(ctx, j.ID, j.ClaimToken, mark)
		if err == nil && ok && r.ticket.key != nil {
			err = r.stampTicket(ctx, tx)
		}
		if err == nil && ok {
			w.at(hookInMark, r.info)
		}
		return err
	})
	cancelMark()
	if errors.Is(err, errTokenStale) {
		r.releasePlains()
		r.tokenFailed(ctx, staleToken())
		return
	}
	if err == nil && superseded {
		r.releasePlains()
		if newer {
			r.supersededByNewer(heldRows)
			if left != (uuid.UUID{}) {
				w.logger.Info("alerting_delivery_sent_again", "org", org.String(), "job", j.ID.String(), "new_job", left.String())
			}
			return
		}
		r.supersededJob(heldRows)
		return
	}
	if errors.Is(err, errSentUnread) && ctx.Err() == nil {
		r.releasePlains()
		w.logger.Warn("alerting_delivery_order_failed", "org", org.String(), "job", j.ID.String(), "error", err.Error())
		r.retry(ctx, stuckPark, msgSentUnread)
		return
	}
	if err == nil && laneHeld != "" {
		r.releasePlains()
		r.holdLane(ctx, heldRows, laneHeld)
		return
	}
	if err == nil && held {
		r.releasePlains()
		r.holdPaused(ctx, heldRows)
		return
	}
	if err == nil && settling {
		r.releasePlains()
		r.holdLane(ctx, heldRows, msgTicketSettle)
		return
	}
	if err == nil && waiting {
		r.releasePlains()
		r.holdToken(ctx, heldRows)
		return
	}
	if err != nil || !ok {
		// A failed mark sends nothing; a fenced one means another worker holds the job. A test
		// job whose mark was refused or cut by its expiry ends expired, unsent: its secrets are
		// zeroed first, then the fenced outcome is written (a job another worker holds is left).
		r.releasePlains()
		switch {
		case r.strict() && err == nil:
			r.expire(ctx, msgNotSent) // the mark was refused: nothing was written
			return
		case j.Kind == "test", r.strict() && r.strictExpired():
			// An error leaves the mark ambiguous (its COMMIT may have landed with the answer lost):
			// reconciled under the job lock and the claim token. A heartbeat past its expiry ends
			// expired the same way; before it, it is left to its claim's expiry like any job.
			r.reconcileMark(ctx)
			return
		}
		if err != nil && ctx.Err() == nil {
			w.logger.Warn("alerting_delivery_mark_failed", "org", org.String(), "job", j.ID.String(), "error", err.Error())
		}
		return
	}
	r.info.Attempt = attempt
	if !w.at(hookAfterMark, r.info) {
		r.releasePlains()
		return
	}
	if r.strictExpired() {
		// Marked, but expired before dispatch: nothing is sent; the attempt row and the job end
		// expired (#600, #645: no send starts at or after the local expiry).
		r.releasePlains()
		r.expireMarked(ctx, attempt)
		return
	}
	rc, o, started, notSent := r.send(ctx, attempt)
	if notSent {
		// The notifier refused before the wire (#602: the token's wire margin): known unsent.
		r.notSent(ctx, attempt)
		return
	}
	if !started && r.late {
		w.logger.Warn("alerting_delivery_send_late", "org", org.String(), "job", j.ID.String(), "attempt", attempt)
		return
	}
	if !started {
		// The local expiry passed at the notifier's boundary (#645 review r1): nothing was sent.
		r.expireMarked(ctx, attempt)
		return
	}
	if !w.at(hookAfterSend, r.info) {
		return
	}
	r.finalise(ctx, attempt, rc, o)
}

// renderOutcome is how a render ended.
type renderOutcome int

const (
	renderOK           renderOutcome = iota
	renderPolicy                     // the policy failed: failed, redaction (T16-019)
	renderMarker                     // a test job's marker could not be kept (T16-028)
	renderFailed                     // a default template or the body failed: msgRender
	renderLink                       // the push link cannot be built or does not fit: msgPushLink (#630)
	renderLinkRedacted               // the policy would alter the push link: msgPushLinkRedacted (#630)
	renderTooLarge                   // the body is over maxBody: the worker fails it as renderFailed (#709)
	renderRefit                      // a preview's digest prefix no longer fits (#709; never in the worker)
)

// linkMessage is the job's message of a push link outcome: the error's own text.
func linkMessage(o renderOutcome) string {
	if o == renderLinkRedacted {
		return msgPushLinkRedacted
	}
	return msgPushLink
}

// outcomeOf classifies a render error.
func outcomeOf(err error) renderOutcome {
	switch {
	case err == nil:
		return renderOK
	case errors.Is(err, redact.ErrPolicy):
		return renderPolicy
	case errors.Is(err, model.ErrTestMarker):
		return renderMarker
	case errors.Is(err, model.ErrPushLink):
		return renderLink
	case errors.Is(err, model.ErrPushLinkRedacted):
		return renderLinkRedacted
	case errors.Is(err, errDigestRefit):
		return renderRefit
	}
	return renderFailed
}

// render builds the body under the organisation's redaction policy (§4.1): the integration's
// alert selection, the templates over the alerts actually sent (ADR-0074: rendered once, into
// the stored body), then the integration's body, which may render again over fewer alerts.
//
// It also returns the alerts the body carries: the prefix of the selection the integration kept
// (RenderResult.Kept).
func (r *job) render(ctx context.Context, policy redact.Policy, groupID string) (RenderResult, []Alert, renderOutcome) {
	if r.n.Digest != nil {
		return r.renderDigest(ctx, policy, groupID)
	}
	res, sel, o := r.renderSelected(ctx, policy, groupID, r.n)
	if o != renderOK {
		return RenderResult{}, nil, o
	}
	return res, sel[:min(max(res.Kept, 0), len(sel))], renderOK
}

// renderSelected renders the body of n (the job's notification, or a digest's member sent alone)
// and returns it with the selected alerts it was rendered over.
func (r *job) renderSelected(ctx context.Context, policy redact.Policy, groupID string, n Notification) (RenderResult, []Alert, renderOutcome) {
	if policy == nil {
		return RenderResult{}, nil, renderPolicy
	}
	// The templates' data and the integration's body redact the same labels and annotations:
	// one job's policy results are memoised, so megabytes of values are redacted once.
	policy = &memoPolicy{p: policy, m: map[[2]string]string{}}
	dc := r.ctx(0)
	dc.Ctx = ctx
	sel := n
	trunc := 0
	if s, ok := r.nt.(AlertSelector); ok {
		sel.Alerts, trunc = s.SelectAlerts(&n, dc)
	}
	sel.Alerts = leadFirst(r.nt, n.GroupKey, sel.Alerts)
	tpl, ok := r.overrides()
	if !ok {
		return RenderResult{}, nil, renderFailed
	}
	in := model.RenderInput{Kind: r.integ.Kind, N: &sel, Receiver: r.cp.Name, ExternalURL: r.w.o.PublicURL, Test: r.j.Kind == "test",
		Overrides: tpl, Library: r.lib, Diag: r.diag}
	if _, ok := r.nt.(PushComposer); ok {
		// #630's push output, its link based on server.public_url and windowed at the render time.
		in.PushBase, in.At = r.w.o.PublicURL, r.w.o.now()
	}
	// One session per job: the data is redacted once, and every render over the alerts kept (a
	// prefix of sel.Alerts) reuses it.
	var renderK func(k int) (model.RenderOutput, error)
	if sr, ok := r.w.o.Templates.(SessionRenderer); ok {
		s, err := sr.Session(in, policy)
		if o := outcomeOf(err); o != renderOK {
			return RenderResult{}, nil, o
		}
		renderK = func(k int) (model.RenderOutput, error) { return s.Render(ctx, k) }
	} else {
		renderK = func(k int) (model.RenderOutput, error) {
			n := sel
			n.Alerts = sel.Alerts[:k]
			x := in
			x.N = &n
			return r.w.o.Templates.Render(ctx, x, policy)
		}
	}
	rd, err := renderK(len(sel.Alerts))
	if o := outcomeOf(err); o != renderOK {
		return RenderResult{}, nil, o
	}
	rerender := func(kept []Alert) (string, string, string, error) {
		out, err := renderK(min(len(kept), len(sel.Alerts)))
		if err != nil {
			return "", "", "", err
		}
		return out.Title, out.Text, out.Fallback, nil
	}
	res, err := r.nt.Render(&RenderedNotification{Notification: sel, Title: rd.Title, Body: rd.Text, HTML: rd.HTML, Push: rd.Push, GroupID: groupID,
		IncidentKey: r.incidentKey, Fallback: rd.Fallback, Truncated: trunc, Rerender: rerender}, dc, policy)
	if o := outcomeOf(err); o != renderOK {
		return RenderResult{}, nil, o
	}
	if len(res.Body) > maxBody {
		r.oversize = res.Body
		return RenderResult{}, nil, renderTooLarge
	}
	return res, sel.Alerts, renderOK
}

// failRedaction fails the job whose redaction policy is unusable or failed (T16-019, #604 §4):
// a failed decision row (attempt 0, class redaction) that the contact point's health counts.
// Nothing was stored and nothing is sent.
func (r *job) failRedaction(ctx context.Context) {
	w := r.w
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, "failed", msgRedaction); err != nil || rows == 0 {
			return err
		}
		d := r.base
		d.Status, d.ErrorClass, d.Error, d.Reason, d.IntegrationKind = "failed", "redaction", msgRedaction, msgRedaction, r.integ.Kind
		return tx.InsertDeliveryDecision(ctx, d)
	})
	if err == nil && rows > 0 {
		w.m.attempts.WithLabelValues(r.integ.Kind, "failed").Inc()
		w.logger.Warn("alerting_delivery_failed", "org", r.org.String(), "contact_point", r.cp.UID, "kind", r.integ.Kind,
			"attempt", r.j.Attempt, "class", "redaction", "error", msgRedaction)
	}
	r.hookFinalised(rows)
}

// deferRedaction retries the job whose redaction policy could not be read (#604 §4), fenced by
// the claim token, and records it in the job's one retrying redaction_unavailable row, whose time
// each failure refreshes so the health window counts it while reads fail. Nothing is sent; the
// lifetime still ends the job (expired).
func (r *job) deferRedaction(ctx context.Context) {
	w := r.w
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		rows, err = tx.RetryDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, Backoff(max(r.j.Attempt, 1), w.rand()), msgRedactionRead)
		if err != nil || rows == 0 {
			return err
		}
		d := r.base
		d.IntegrationKind = r.integ.Kind
		return tx.UpsertDeliveryDeferral(ctx, d, msgRedactionRead)
	})
	if err == nil && rows > 0 {
		w.logger.Warn("alerting_delivery_deferred", "org", r.org.String(), "job", r.j.ID.String(), "class", "redaction_unavailable",
			"error", msgRedactionRead)
	}
	r.hookFinalised(rows)
}

// ctx is the job's DeliveryCtx (without secrets).
func (r *job) ctx(attempt int64) *DeliveryCtx {
	return &DeliveryCtx{Org: r.org, Job: r.j.ID, Integration: int(r.j.IntegrationIdx), IdemKey: r.j.IdemKey, Attempt: attempt, Test: r.j.Kind == "test", Timeout: r.T,
		Receiver: r.cp.Name, Settings: r.integ.Settings, Body: r.body, Egress: r.w.o.Egress, PublicURL: r.w.o.PublicURL,
		Version: r.w.o.Version, Now: r.w.o.now}
}

// send runs Send inside one UseAll over the integration's secrets (T16-022): the values exist
// only inside it and are zeroed when it returns; its error is the secret store's SendError. A
// strict job's expiry is checked once more immediately before the notifier is called: started is
// false when the send did not start. The send's start and deadline are taken at that boundary,
// after the secrets are open, so no delay before it shortens the timeout (a test job's deadline is
// still capped at its expiry, sendDeadline).
func (r *job) send(ctx context.Context, attempt int64) (Receipt, Outcome, bool, bool) {
	w := r.w
	dc := r.ctx(attempt)
	dc.Token = r.token
	if _, ok := r.nt.(Ticketed); ok {
		dc.Ticket = &r.ticket.send
	}
	w.m.inFlight.Inc()
	var rc Receipt
	var start time.Time
	notStarted, notSent := false, false
	err := secrets.UseAll(r.plain, func(bs [][]byte) error {
		dc.Secrets = make(map[string][]byte, len(bs))
		for i, k := range r.keys {
			dc.Secrets[k] = bs[i]
		}
		defer func() { dc.Secrets = nil }()
		w.at(hookBeforeSend, r.info)
		if r.strictExpired() {
			notStarted = true
			return nil
		}
		// A laned job's send starts only when it ends inside the claim (#754, #772): a worker that
		// stalled after its mark leaves the job to its claim's expiry (an unknown outcome, resent
		// or superseded), so a reclaim never overlaps a request of this claim; so does a digest's (ADR-0086 §10). Other jobs without a lane
		// keep ADR-0074's stale send (one row per HTTP attempt), but for those of a ticket (#757).
		if (r.j.OrderKey != nil || r.n.Digest != nil || r.ticket.key != nil) && !r.strict() && time.Now().Add(r.T).After(r.claimDeadline()) {
			notStarted, r.late = true, true
			return nil
		}
		start = time.Now()
		dl := r.sendDeadline(start)
		r.info.SendDeadline = dl
		dc.Timeout = max(dl.Sub(start), 0)
		sctx, cancel := context.WithDeadline(ctx, dl)
		defer cancel()
		var err error
		rc, err = r.nt.Send(sctx, &RenderedNotification{Notification: r.n}, dc)
		if errors.Is(err, ErrNotSent) {
			notSent = true
			return nil
		}
		return err
	})
	w.m.inFlight.Dec()
	if notSent {
		return Receipt{}, Outcome{}, false, true
	}
	if notStarted {
		return Receipt{}, Outcome{}, false, false
	}
	if rc.Latency == 0 {
		rc.Latency = time.Since(start)
	}
	w.m.duration.WithLabelValues(r.integ.Kind).Observe(rc.Latency.Seconds())
	var se *secrets.SendError
	if errors.As(err, &se) && se.Stack() != "" {
		w.logger.Error("alerting_delivery_send_panic", "org", r.org.String(), "job", r.j.ID.String(), "error", se.Error(), "frames", se.Stack())
	}
	return rc, Classify(err, w.drained.Load() && ctx.Err() != nil), true, false
}

// finalise records the attempt's outcome on its row and then decides the job (plan §4).
func (r *job) finalise(ctx context.Context, attempt int64, rc Receipt, o Outcome) {
	w := r.w
	retryable := o.Kind == KindRetryable || o.Kind == KindRateLimited
	// Receiver attempts: neither a lost mark nor a known-unsent one counts (ADR-0074 §5,
	// ADR-0085 §3).
	ordinary := attempt - r.j.LostResends - r.j.NotSentAttempts
	exhausted := retryable && ordinary >= r.j.MaxAttempts
	var wait time.Duration
	if retryable && !o.RetryNow {
		wait = max(o.RetryAfter, Backoff(ordinary, w.rand()))
	}
	beyond := retryable && !exhausted && wait > r.remaining()
	final := !retryable || exhausted || beyond
	status := RowStatus(o, exhausted, r.j.Kind == "test" && final)
	if !ValidStatus(rc.Status) {
		rc.Status, rc.Resp = 0, ResponseMeta{} // never keep a code outside 100-599
	}
	out := store.AttemptOutcome{Status: status, Answered: rc.Status != 0, ResponseCode: rc.Status, ContentType: string(rc.Resp.ContentType),
		ResponseLength: rc.Resp.Length, LatencyMs: rc.Latency.Milliseconds(), Error: o.Error, ErrorClass: string(o.Class), Refusal: o.Refusal}
	if secrets.IsTicketReason(o.Reason) {
		out.Refusal = o.Reason // why there is no ticket, or an open one (#757)
	} else if t := rc.Ticket; r.j.Kind == "test" && o.Kind != KindOK && t != nil && t.ID != "" && !t.Closed {
		out.Refusal = ReasonTicketOpen
	}
	if out.Answered && out.ContentType == "" {
		out.ContentType = string(ContentNone)
	}
	if o.Kind != KindOK {
		w.logger.Warn("alerting_delivery_failed", "org", r.org.String(), "contact_point", r.cp.UID, "kind", r.integ.Kind,
			"attempt", attempt, "code", rc.Status, "class", string(o.Class), "error", o.Error, "content_type", string(rc.Resp.ContentType))
	}
	if o.Refusal != "" {
		// The fixed reason only: never the URL or the address it resolved to (#615).
		w.logger.Warn("alerting_delivery_refused", "org", r.org.String(), "contact_point", r.cp.UID, "integration", r.integ.UID,
			"job", r.j.ID.String(), "attempt", attempt, "reason", o.Refusal)
	}
	var recorded bool
	var rows int64
	var expired bool
	// Sent again: its own part (#790), or a digest of two or more in its short form (#806).
	refused := bodyRefused(o) && (len(r.n.Took) > 0 || r.n.Digest != nil && r.n.Digest.Sent >= 2 && !r.short() && !r.j.Gated)
	var again uuid.UUID // that own part
	start := time.Now()
	var inClaim bool
	r.info.FinaliseDeadline, inClaim = r.finaliseDeadline(start)
	fctx, cancel := context.WithDeadline(context.WithoutCancel(ctx), r.info.FinaliseDeadline)
	defer cancel()
	err := retryAborted(func() error {
		return w.o.DB.Tx(fctx, r.org, func(ctx context.Context, tx *store.OrgTx) error {
			expired, again = false, uuid.UUID{}
			if refused {
				// sendAgain inserts a job, which reads the contact point: before the job row, as a save has it.
				if err := tx.ShareContactPoint(ctx, r.j.ContactPointID); err != nil {
					return err
				}
			}
			// The job row first, then the attempt row: the claim's lock order (it locks the job and
			// then converts its attempt row), so a late finalise and a reclaim never deadlock.
			if err := tx.LockDeliveryJob(ctx, r.j.ID); err != nil {
				return err
			}
			n, err := tx.FinishAttempt(ctx, r.j.ID, attempt, out)
			if err != nil {
				return err
			}
			recorded = n > 0
			w.at(hookFinalise, r.info)
			// What the send learnt of its ticket (#757), with any outcome and whoever holds the claim now.
			if r.ticket.key != nil && rc.Ticket != nil {
				if err := tx.FinishTicket(ctx, r.ticket.key, r.ticket.was, r.ticket.stamp, *rc.Ticket); err != nil {
					return err
				}
			}
			// A push outcome (#662), recorded whether or not the attempt row was still this claim's.
			if err := r.recordPush(ctx, tx, attempt, rc, o); err != nil {
				return err
			}
			switch {
			case o.Kind == KindOK:
				rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, "delivered", "")
			case retryable && !exhausted && !beyond:
				rows, err = tx.RetryDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, wait, o.Error)
			case retryable && !exhausted:
				rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, "expired", msgBeyondLifetime)
				if err == nil && rows > 0 {
					expired = true
					err = tx.InsertDeliveryDecision(ctx, r.decision(msgBeyondLifetime))
				}
			default:
				rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, "failed", o.Error)
				if err == nil && rows > 0 && refused {
					again, err = r.sendAgain(ctx, tx, o)
				}
			}
			return err
		})
	})
	if err != nil {
		// The claim expires; the next claimer marks the row unknown and resends (ADR-0074).
		w.logger.Error("alerting_delivery_finalise_failed", "org", r.org.String(), "job", r.j.ID.String(), "error", err.Error())
		return
	}
	if took := time.Since(start); took > finaliseLimit && inClaim && rows > 0 {
		// Committed past the old flat budget, under a deadline within the claim, and the job moved
		// under this claim's token: a lost resend saved (#716). A late result that only updated
		// its own attempt row (rows 0) or a finalise on the old floor is not counted.
		w.m.finaliseExtended.Inc()
		w.logger.Warn("alerting_delivery_finalise_slow", "org", r.org.String(), "job", r.j.ID.String(), "attempt", attempt,
			"took", took.String())
	}
	if recorded {
		w.m.attempts.WithLabelValues(r.integ.Kind, status).Inc()
	}
	if expired {
		w.m.attempts.WithLabelValues(r.integ.Kind, "expired").Inc()
	}
	if again != (uuid.UUID{}) {
		w.logger.Info("alerting_delivery_sent_again", "org", r.org.String(), "job", r.j.ID.String(), "new_job", again.String())
	}
	if w.o.hooks.finalised != nil {
		w.o.hooks.finalised(r.info, rows)
	}
}

// retryAborted runs fn again (at most twice more) when Postgres aborted it for a deadlock or a
// serialisation failure, so a finalise keeps its result.
func retryAborted(fn func() error) error {
	var err error
	for range 3 {
		if err = fn(); err == nil {
			return nil
		}
		if c := store.SQLState(err); c != "40P01" && c != "40001" {
			return err
		}
	}
	return err
}

// decision is the expired decision row of the job.
func (r *job) decision(reason string) store.DeliveryAttempt {
	d := r.base
	d.Status, d.Reason, d.IntegrationKind = "expired", reason, r.integ.Kind
	return d
}

// expire ends the job expired with a decision row (counted by the health signal). A message held
// for a paused rule until its lifetime ended is no failure of the contact point (#765): its decision
// row says so, and the health signal leaves it out; the job's own text stays, for the outcome trigger.
func (r *job) expire(ctx context.Context, reason string) {
	w := r.w
	decision := reason
	if reason == msgNotSent && r.j.LastError == msgRulePaused {
		decision = msgRulePaused
	}
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if decision == msgRulePaused {
			// The outcome trigger reads the pause from the job, which has none when it could not be held.
			if err = tx.NoteDeliveryJobError(ctx, r.j.ID, r.j.ClaimToken, msgRulePaused); err != nil {
				return err
			}
		}
		if rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, "expired", reason); err != nil || rows == 0 {
			return err
		}
		return tx.InsertDeliveryDecision(ctx, r.decision(decision))
	})
	if err == nil && rows > 0 {
		w.m.attempts.WithLabelValues(r.integ.Kind, "expired").Inc()
		w.logger.Warn("alerting_delivery_expired", "org", r.org.String(), "job", r.j.ID.String(), "reason", decision)
	}
	r.hookFinalised(rows)
}

// reconcileMark ends a test job whose mark transaction failed, nothing sent, without a retry:
// under the job row's lock and the claim token, in one transaction, a committed in_flight mark of
// this claim is closed and the job finished. Past the job's expiry it ends expired (not sent
// within its lifetime, with the unsent decision row when no mark committed); before it, the
// failure is the mark's own: failed, "mark failed", class internal, so the caller is never told
// the job expired early (#600 review r4).
func (r *job) reconcileMark(ctx context.Context) {
	w := r.w
	expired := r.strictExpired()
	status, lastErr, class := "failed", msgMarkFailed, string(secrets.ClassInternal)
	if expired {
		status, lastErr, class = "expired", msgNotSent, ""
	}
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.LockDeliveryJob(ctx, r.j.ID); err != nil {
			return err
		}
		attempt, marked, err := tx.InFlightAttempt(ctx, r.j.ID, r.j.ClaimToken)
		if err != nil {
			return err
		}
		if rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, status, lastErr); err != nil || rows == 0 {
			return err
		}
		switch {
		case marked:
			_, err = tx.FinishAttempt(ctx, r.j.ID, attempt, store.AttemptOutcome{Status: status, Error: lastErr, ErrorClass: class, Unsent: true})
			return err
		case expired:
			return tx.InsertDeliveryDecision(ctx, r.decision(msgNotSent))
		}
		return nil
	})
	if err == nil && rows > 0 {
		w.m.attempts.WithLabelValues(r.integ.Kind, status).Inc()
		w.logger.Warn("alerting_delivery_failed", "org", r.org.String(), "contact_point", r.cp.UID, "kind", r.integ.Kind,
			"attempt", r.j.Attempt, "class", class, "error", lastErr)
	}
	r.hookFinalised(rows)
}

// expireMarked ends a test job whose send was marked but not dispatched before its expires_at:
// its attempt row and the job end expired, with no send.
func (r *job) expireMarked(ctx context.Context, attempt int64) {
	w := r.w
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.LockDeliveryJob(ctx, r.j.ID); err != nil {
			return err
		}
		if _, err := tx.FinishAttempt(ctx, r.j.ID, attempt, store.AttemptOutcome{Status: "expired", Error: msgNotSent, Unsent: true}); err != nil {
			return err
		}
		var err error
		rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, "expired", msgNotSent)
		return err
	})
	if err == nil && rows > 0 {
		w.m.attempts.WithLabelValues(r.integ.Kind, "expired").Inc()
		w.logger.Warn("alerting_delivery_expired", "org", r.org.String(), "job", r.j.ID.String(), "reason", msgNotSent)
	}
	r.hookFinalised(rows)
}

// finish ends the job without an attempt row (failed before a send).
func (r *job) finish(ctx context.Context, status, lastErr, class string) {
	w := r.w
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		rows, err = tx.FinishDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, status, lastErr)
		return err
	})
	if err == nil && rows > 0 {
		w.m.attempts.WithLabelValues(r.integ.Kind, status).Inc()
		w.logger.Warn("alerting_delivery_failed", "org", r.org.String(), "contact_point", r.cp.UID, "kind", r.integ.Kind,
			"attempt", r.j.Attempt, "class", class, "error", lastErr)
	}
	r.hookFinalised(rows)
}

// retry makes the job due again after wait.
func (r *job) retry(ctx context.Context, wait time.Duration, lastErr string) {
	var rows int64
	_ = r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		rows, err = tx.RetryDeliveryJob(ctx, r.j.ID, r.j.ClaimToken, wait, lastErr)
		return err
	})
	r.hookFinalised(rows)
}

// rules are the distinct rules of the notification's alerts (one for a dispatcher group, none for
// a test notification).
func (r *job) rules() []uuid.UUID {
	if r.n.PauseCheckRules != nil {
		// A routed decision's eligible rules (#575): a member kept firing for a rule held at the
		// decision does not hold back the others' notification.
		return *r.n.PauseCheckRules
	}
	var out []uuid.UUID
	for _, a := range r.n.Alerts {
		if a.RuleID != (uuid.UUID{}) && !slices.Contains(out, a.RuleID) {
			out = append(out, a.RuleID)
		}
	}
	return out
}

// pauseRecheck is how long a paused rule's job is deferred before it is looked at again.
func (r *job) pauseRecheck() time.Duration {
	if r.w.o.pauseRecheck > 0 {
		return r.w.o.pauseRecheck
	}
	return pauseRecheckDefault
}

// holdPaused finishes the run of a job whose rule is paused (#616). The mark transaction deferred
// it (rows 1): no attempt was marked or counted, and it is due again after min(recheck, the time
// to its expires_at), or at once when the rule is resumed. With rows 0 it was at or past its
// expires_at on the database clock (or another worker holds it): it ends expired, unsent (fenced).
// The hold of a job behind an in-flight one of its lane (#754, #772): until that job's claim expires,
// at most laneHoldMax, at least laneHoldMin; then the job looks again.
const (
	laneHoldMax = 5 * time.Second
	laneHoldMin = 100 * time.Millisecond
)

// holdLane finishes the run of a job held, for reason, behind an in-flight job of its lane or for its ticket (#757).
func (r *job) holdLane(ctx context.Context, rows int64, reason string) {
	if rows == 0 {
		r.expire(ctx, msgNotSent)
		return
	}
	r.w.logger.Info("alerting_delivery_held", "org", r.org.String(), "job", r.j.ID.String(), "contact_point", r.cp.UID,
		"reason", reason, "gated", r.j.Gated)
	r.hookFinalised(rows)
}

// newerDecision is the decision row of a job a newer one of its lane superseded (#754).
func (r *job) newerDecision() store.DeliveryAttempt {
	d := r.base
	d.Status, d.Reason, d.Error, d.IntegrationKind = "expired", reasonSuperseded, msgNewer, r.j.IntegrationKind
	return d
}

// supersededByNewer finishes the run of a job a newer one of its lane superseded (rows 1).
func (r *job) supersededByNewer(rows int64) {
	if rows > 0 {
		r.w.m.superseded.WithLabelValues(supersededNewer).Inc()
		r.w.logger.Info("alerting_delivery_superseded", "org", r.org.String(), "job", r.j.ID.String(), "contact_point", r.j.ContactPointID.String(),
			"reason", msgNewer)
	}
	r.hookFinalised(rows)
}

// holdPaused ends the run of a paused rule's job: held, or expired when its lifetime ended as it was
// looked at (0 rows), for the pause all the same (#765).
func (r *job) holdPaused(ctx context.Context, rows int64) {
	if rows == 0 {
		r.j.LastError = msgRulePaused
		r.expire(ctx, msgNotSent)
		return
	}
	r.w.logger.Info("alerting_delivery_held", "org", r.org.String(), "job", r.j.ID.String(), "contact_point", r.cp.UID,
		"retry_in", r.pauseRecheck().String(), "gated", r.j.Gated)
	r.hookFinalised(rows)
}

// releaseClaim ends the claim without an attempt: the job is due again at once.
func (r *job) releaseClaim(ctx context.Context) { r.w.releaseClaim(ctx, r.org, r.j) }

func (w *Worker) releaseClaim(ctx context.Context, org core.OrgID, j store.ClaimedJob) {
	fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), finaliseLimit)
	defer cancel()
	_ = w.o.DB.Tx(fctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := tx.ReleaseDeliveryJob(ctx, j.ID, j.ClaimToken)
		return err
	})
}

// tx runs one job write past cancellation, within the finalise budget; a failure is logged and
// left to the claim's expiry.
func (r *job) tx(ctx context.Context, fn func(context.Context, *store.OrgTx) error) error {
	fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), finaliseLimit)
	defer cancel()
	err := r.w.o.DB.Tx(fctx, r.org, fn)
	if err != nil {
		r.w.logger.Error("alerting_delivery_finalise_failed", "org", r.org.String(), "job", r.j.ID.String(), "error", err.Error())
	}
	return err
}

func (r *job) hookFinalised(rows int64) {
	if r.w.o.hooks.finalised != nil {
		r.w.o.hooks.finalised(r.info, rows)
	}
}

// releasePlains zeroes secret values that will not be sent: a no-op UseAll, the only zeroing
// operation the secret store offers. A later Use answers ErrUsed.
func (r *job) releasePlains() {
	for _, ps := range [][]secrets.Plain{r.plain, r.tokPlain} {
		if len(ps) > 0 {
			_ = secrets.UseAll(ps, func([][]byte) error { return nil })
		}
	}
}

// Skipped is why a job that a decision with this reason and text ended was never sent (#792):
// core.SkippedNewer, core.SkippedReceiver, core.SkippedPaused, or "" for any other end.
func Skipped(reason, text string) string {
	switch {
	case reason == reasonSuperseded && text == msgNewer:
		return core.SkippedNewer
	case reason == reasonSuperseded && text == msgSuperseded:
		return core.SkippedReceiver
	case reason == msgRulePaused:
		return core.SkippedPaused
	}
	return ""
}
