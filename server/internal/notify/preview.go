package notify

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The notification preview's render (#709, ALR-013, ALR-064): the worker's own job.render over an
// in-memory job per integration, in the caller's read-only snapshot. Nothing is stored, claimed,
// sent or audited; no secret is created or read but the organisation's group key, which is only
// read when it exists (GroupIDIfPresent).

// PreviewOptions configure a Previewer: the worker's template engine, secret store, public URL
// and clock (nil: time.Now; the push render's At and the email's Date).
type PreviewOptions struct {
	Templates Renderer
	Secrets   *secrets.Store
	PublicURL string
	Now       func() time.Time
}

// Previewer renders notifications as the worker would, without a queue.
type Previewer struct {
	w *Worker // a worker shell: its options only, never run
}

// NewPreviewer returns a Previewer; the template engine and the secret store are required.
func NewPreviewer(o PreviewOptions) (*Previewer, error) {
	if o.Templates == nil || o.Secrets == nil {
		return nil, errors.New("notify: a previewer needs the template engine and the secret store")
	}
	w := &Worker{o: Options{Templates: o.Templates, Secrets: o.Secrets, PublicURL: o.PublicURL, Now: o.Now, Version: "preview"},
		logger: slog.New(slog.DiscardHandler)}
	return &Previewer{w: w}, nil
}

// PreviewJob is one contact point's preview: the notification N (a past job's payload, or a
// backtest's), the sent integration of a past job (SentUID, its stored idempotency key SentKey;
// "" none), a digest's recovered prefix (DigestFixed, N.Digest already cut to it), and Only, one
// integration uid of the contact point ("" every one).
type PreviewJob struct {
	Org            core.OrgID
	ContactPointID uuid.UUID
	JobID          uuid.UUID
	N              Notification
	SentUID        string
	SentKey        [32]byte
	DigestFixed    int
	Only           string
}

// The preview's integration statuses and reasons.
const (
	PreviewRendered        = "rendered"
	PreviewTooLarge        = "too_large"
	PreviewFailed          = "failed"
	PreviewDisabled        = "disabled"
	PreviewUnsupported     = "unsupported"
	PreviewSettingsInvalid = "settings_invalid"

	ReasonRedaction    = "redaction_failed"
	ReasonRender       = "render_failed"
	ReasonDigestRefit  = "digest_no_longer_fits"
	ReasonPushLink     = "push_link_unavailable"
	ReasonPushRedacted = "push_link_redacted"
)

// maxSlotErrors bounds an output's template errors.
const maxSlotErrors = 8

// PreviewOutput is one integration's render: its status and reason, whether it is the job's sent
// integration, the body (Res; rendered only), its size and SHA-256 (rendered and too_large), the
// alerts it carries (Kept of Alerts) and the overrides that fell back.
type PreviewOutput struct {
	UID, Kind, Status, Reason string
	Sent                      bool
	Res                       RenderResult
	Size                      int
	Sha                       [32]byte
	Alerts, Kept              int
	Errors                    []model.SlotError
}

// PreviewContact is a contact point's preview: Found false when it is gone; Outputs in its
// integrations' order, at most max (Truncated when it has more); Placeholder when the
// organisation has no group key yet (the group id rendered is 64 zeros).
type PreviewContact struct {
	Found       bool
	UID, Name   string
	Outputs     []PreviewOutput
	Placeholder bool
	Truncated   bool
}

// placeholderGroupID is the group id rendered before the organisation's group key exists.
var placeholderGroupID = strings.Repeat("0", 64)

// previewKey is a preview's idempotency key of an integration that did not send the job:
// SHA-256("pulsus-dash preview v1\0" ‖ org ‖ job ‖ first fingerprint ‖ startMs ‖ idx).
func previewKey(org core.OrgID, job uuid.UUID, n *Notification, idx int) [32]byte {
	h := sha256.New()
	h.Write([]byte("pulsus-dash preview v1\x00"))
	h.Write(org[:])
	h.Write(job[:])
	var fp string
	var start int64
	as := n.Alerts
	if n.Digest != nil && len(n.Digest.Members) > 0 {
		as = n.Digest.Members[0].Alerts
	}
	if len(as) > 0 {
		fp, start = as[0].Fingerprint, as[0].StartsAt.UnixMilli()
	}
	h.Write([]byte(fp))
	h.Write([]byte{0})
	var b [10]byte
	binary.BigEndian.PutUint64(b[:8], uint64(start)) // #nosec G115 -- the bit pattern of the ms
	binary.BigEndian.PutUint16(b[8:], uint16(idx))   // #nosec G115 -- at most the contact point's integrations
	h.Write(b[:])
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

// Render renders j for each integration of its contact point (or Only) in tx, under pol, as the
// worker's loadRender would: the contact point and the library from one statement, then per
// integration an in-memory job through job.render. Only a store or secret-store failure is an
// error; every render outcome is an output's status.
func (p *Previewer) Render(ctx context.Context, tx *store.OrgTx, pol redact.Policy, j PreviewJob, max int) (PreviewContact, error) {
	cp, lib, err := tx.ContactPointForRender(ctx, j.ContactPointID)
	switch {
	case errors.Is(err, core.ErrNotFound):
		return PreviewContact{}, nil
	case err != nil:
		return PreviewContact{}, err
	}
	out := PreviewContact{Found: true, UID: cp.UID, Name: cp.Name, Outputs: []PreviewOutput{}}
	var resolved model.Library
	if lr, ok := p.w.o.Templates.(LibraryResolver); ok && len(cp.Templates) > 0 && len(lib) > 0 {
		ts := make([]model.NamedTemplate, 0, len(lib))
		for _, t := range lib {
			ts = append(ts, model.NamedTemplate{Name: t.Name, Body: t.Body, ID: t.ID, Version: t.Version})
		}
		resolved = lr.ResolveLibrary(j.Org, ts)
	}
	var integs []integration
	if err := json.Unmarshal(cp.Integrations, &integs); err != nil {
		return out, nil
	}
	gid, found, err := GroupIDIfPresent(ctx, p.w.o.Secrets, tx, j.N.GroupKey)
	if err != nil {
		return PreviewContact{}, err
	}
	if !found {
		gid, out.Placeholder = placeholderGroupID, true
	}
	for idx, in := range integs {
		if j.Only != "" && in.UID != j.Only {
			continue
		}
		if len(out.Outputs) == max {
			out.Truncated = true
			break
		}
		o, err := p.renderOne(ctx, tx, pol, j, cp, resolved, idx, in, gid)
		if err != nil {
			return PreviewContact{}, err
		}
		out.Outputs = append(out.Outputs, o)
	}
	return out, nil
}

// renderOne is one integration's render.
func (p *Previewer) renderOne(ctx context.Context, tx *store.OrgTx, pol redact.Policy, j PreviewJob, cp store.ContactPointRow, lib model.Library,
	idx int, in integration, gid string) (PreviewOutput, error) {
	o := PreviewOutput{UID: in.UID, Kind: in.Kind, Sent: j.SentUID != "" && in.UID == j.SentUID, Errors: []model.SlotError{}}
	key := j.SentKey
	if !o.Sent {
		key = previewKey(j.Org, j.JobID, &j.N, idx)
	}
	r := &job{w: p.w, org: j.Org, n: j.N, lib: lib, digestFixed: j.DigestFixed,
		j: store.ClaimedJob{ID: j.JobID, IdemKey: key, ContactPointID: cp.ID, IntegrationUID: in.UID, IntegrationIdx: int16(idx), // #nosec G115 -- a contact point's integrations are few
			IntegrationKind: in.Kind, Kind: "notification"},
		info: &HookInfo{Job: j.JobID}}
	r.diag = func(e model.SlotError) {
		if len(o.Errors) < maxSlotErrors {
			o.Errors = append(o.Errors, e)
		}
	}
	switch r.integrationOf(cp) {
	case "":
	case msgDisabled:
		o.Status = PreviewDisabled
		return o, nil
	case msgKind:
		o.Status = PreviewUnsupported
		return o, nil
	default:
		o.Status = PreviewSettingsInvalid
		return o, nil
	}
	var gerr error
	r.groupIDOf = func(k string) (string, error) {
		id, found, err := GroupIDIfPresent(ctx, p.w.o.Secrets, tx, k)
		switch {
		case err != nil:
			gerr = err
			return "", err
		case !found:
			return placeholderGroupID, nil
		}
		return id, nil
	}
	if ik, ok := r.nt.(IncidentKeyed); ok {
		id, found, err := GroupIDIfPresent(ctx, p.w.o.Secrets, tx, incidentInternal(ik.IncidentKeyPrefix(), j.N.GroupKey, in.UID, j.N.Thread))
		switch {
		case err != nil:
			return PreviewOutput{}, err
		case !found:
			id = placeholderGroupID
		}
		r.incidentKey = id
	}
	o.Alerts = len(j.N.Alerts)
	if j.N.Digest != nil {
		o.Alerts = 0
		for _, m := range j.N.Digest.Members {
			o.Alerts += len(m.Alerts)
		}
	}
	res, kept, outcome := r.render(ctx, pol, gid)
	if gerr != nil {
		return PreviewOutput{}, gerr
	}
	switch outcome {
	case renderOK:
		o.Status, o.Res, o.Size, o.Sha, o.Kept = PreviewRendered, res, len(res.Body), sha256.Sum256(res.Body), len(kept)
	case renderTooLarge:
		o.Status, o.Size, o.Sha = PreviewTooLarge, len(r.oversize), sha256.Sum256(r.oversize)
	case renderPolicy, renderMarker:
		o.Status, o.Reason = PreviewFailed, ReasonRedaction
	case renderLink:
		o.Status, o.Reason = PreviewFailed, ReasonPushLink
	case renderLinkRedacted:
		o.Status, o.Reason = PreviewFailed, ReasonPushRedacted
	case renderRefit:
		o.Status, o.Reason = PreviewFailed, ReasonDigestRefit
	default:
		o.Status, o.Reason = PreviewFailed, ReasonRender
	}
	if err := ctx.Err(); err != nil {
		return PreviewOutput{}, err
	}
	return o, nil
}

// DedupeAlerts is the digest freeze's dedupe (dedupeAlerts): the last of the alerts sharing a key
// and start.
func DedupeAlerts(as []Alert) []Alert { return dedupeAlerts(as) }
