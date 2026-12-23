// Package preview is the notification preview (#709, ALR-013, ALR-064, ALR-067, ALR-099, T16
// §4.11): what a rule's firing would send, per contact point and integration, rendered by the
// delivery worker's own code (notify.Previewer) in one read-only snapshot. A backtested firing is
// routed through the routed policy and built as the dispatcher builds it; a past job renders its
// stored payload through the current templates for its own contact point. Nothing is written.
package preview

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/dispatch"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The bounds of one preview.
const (
	// previewTimeout is a preview's deadline (each render has its own 2 s, the worker's).
	previewTimeout = 30 * time.Second
	// MaxTargets and MaxIntegrations bound a preview's contact points and renders: past them the
	// answer is truncated.
	MaxTargets      = 16
	MaxIntegrations = 32
	// ReasonAsSent is an as_sent digest's reason.
	ReasonAsSent = "split_digest_rerender_unavailable"
)

// Options configure a Service. Templates, Secrets and PublicURL are the worker's; Policies routes
// backtests; Now is the preview's clock (nil time.Now). AfterSimulate runs in the snapshot right
// after the routing (tests only).
type Options struct {
	DB            *store.Db
	Secrets       *secrets.Store
	Templates     notify.Renderer
	Redaction     redact.Loader
	Policies      *policy.Service
	PublicURL     string
	Now           func() time.Time
	Logger        *slog.Logger
	AfterSimulate func()
}

// Service renders previews.
type Service struct {
	o  Options
	pv *notify.Previewer
}

var _ core.AlertPreviews = (*Service)(nil)

// New returns a Service.
func New(o Options) (*Service, error) {
	if o.DB == nil || o.Redaction == nil || o.Policies == nil {
		return nil, errors.New("preview: the database, the redaction loader and the policy service are required")
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	pv, err := notify.NewPreviewer(notify.PreviewOptions{Templates: o.Templates, Secrets: o.Secrets, PublicURL: o.PublicURL, Now: o.Now})
	if err != nil {
		return nil, err
	}
	return &Service{o: o, pv: pv}, nil
}

// refuse is a refusal.
func refuse(status int, pointer, key, reason string) error {
	return &core.PreviewRefusal{Status: status, Pointer: pointer, Key: key, Reason: reason}
}

// errNoJob is a job the preview cannot use: unknown, another organisation's or rule's, a test
// job, or one whose body was never frozen.
var errNoJob = refuse(http.StatusNotFound, "/firing/job", "preview.firing.job.notFound", "")

// PreviewNotification renders in (§4.1) in one read-only snapshot.
func (s *Service) PreviewNotification(ctx context.Context, rc *core.RequestCtx, in core.AlertPreviewInput) (core.AlertPreview, error) {
	ctx, cancel := context.WithTimeout(ctx, previewTimeout)
	defer cancel()
	var out core.AlertPreview
	err := s.o.DB.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		pol, err := s.o.Redaction.PolicyFor(ctx, rc.Org, tx)
		if err != nil {
			return err
		}
		r := &run{s: s, ctx: ctx, tx: tx, org: rc.Org, pol: pol, in: in}
		r.out = core.AlertPreview{RenderedAt: s.o.Now().UTC(), Identity: "saved", Notify: in.Rule.Notify, Targets: []core.PreviewTarget{}}
		if in.Rule.Draft {
			r.out.Identity = "draft"
		}
		switch {
		case in.Firing.Job != nil:
			err = r.job(*in.Firing.Job)
		case in.Firing.Backtest != nil:
			err = r.backtest(*in.Firing.Backtest)
		default:
			err = refuse(http.StatusBadRequest, "/firing", "field.required", "")
		}
		out = r.out
		return err
	})
	if err != nil {
		var pr *core.PreviewRefusal
		if errors.As(err, &pr) || errors.Is(err, redact.ErrPolicy) {
			return core.AlertPreview{}, err
		}
		return core.AlertPreview{}, fmt.Errorf("preview: %w", err)
	}
	s.o.Logger.DebugContext(ctx, "alert_notification_preview", "org", rc.Org.String(), "source", out.Source, "targets", len(out.Targets),
		"identity", out.Identity, "request_id", rc.RequestID)
	return out, nil
}

// run is one preview in its snapshot.
type run struct {
	s    *Service
	ctx  context.Context //nolint:containedctx // one preview's snapshot
	tx   *store.OrgTx
	org  core.OrgID
	pol  redact.Policy
	in   core.AlertPreviewInput
	out  core.AlertPreview
	used int // integrations rendered
}

// alertLabels are a backtested series' labels as the evaluator stores them (the rule's labels
// win) and as the dispatcher routes them (alertname, pulsus_rule_uid, alertstate, pulsus_state,
// and severity unless set).
func alertLabels(series map[string]string, rule core.PreviewRule) (stored, routed map[string]string) {
	stored = maps.Clone(series)
	if stored == nil {
		stored = map[string]string{}
	}
	maps.Copy(stored, rule.Labels)
	routed = maps.Clone(stored)
	if _, ok := routed["severity"]; !ok && rule.Severity != "" {
		routed["severity"] = rule.Severity
	}
	routed["alertname"] = rule.Title
	routed["pulsus_rule_uid"] = rule.UID
	routed["alertstate"] = "firing"
	routed["pulsus_state"] = "firing"
	return stored, routed
}

// backtest is a backtested firing (§4.1): routed through the routed version, or sent to the
// contact point given with the first match's group fields.
func (r *run) backtest(b core.BacktestFiring) error {
	rule := r.in.Rule
	stored, routed := alertLabels(b.Labels, rule)
	sim, err := r.s.o.Policies.SimulateTx(r.ctx, r.tx, r.org, routed)
	if err != nil {
		return err
	}
	if r.s.o.AfterSimulate != nil {
		r.s.o.AfterSimulate()
	}
	v := sim.Version
	r.out.Source, r.out.Status, r.out.Alerts, r.out.PolicyVersion = "backtest", "firing", 1, &v
	a := dispatch.PreviewAlert{RuleID: rule.ID, RuleUID: rule.UID, Title: rule.Title, Severity: rule.Severity, Annotations: rule.Annotations,
		Series: b.Labels, Labels: stored, Start: time.UnixMilli(b.StartMs).UTC()}
	type target struct {
		cp    *store.ContactPointRow
		match *policy.SimMatch // the payload's group fields (nil at version 0)
		route *policy.SimMatch // the route shown (nil without one)
	}
	var targets []target
	matchOf := func(i int) *policy.SimMatch {
		if v == 0 || i >= len(sim.Matches) {
			return nil // the interim route: the rule's own group
		}
		return &sim.Matches[i]
	}
	if r.in.ContactPoint != "" {
		cp, err := r.tx.ContactPointByUID(r.ctx, r.in.ContactPoint)
		switch {
		case errors.Is(err, core.ErrNotFound):
			return refuse(http.StatusNotFound, "/contactPoint", "preview.contactPoint.notFound", "")
		case err != nil:
			return err
		}
		t := target{cp: &cp, match: matchOf(0)}
		if len(sim.Matches) > 0 {
			t.route = &sim.Matches[0]
		}
		targets = append(targets, t)
	} else {
		for i, m := range sim.Matches {
			t := target{match: matchOf(i), route: &sim.Matches[i]}
			if !m.Receiver.Missing && m.Receiver.UID != nil {
				cp, err := r.tx.ContactPointByUID(r.ctx, *m.Receiver.UID)
				switch {
				case errors.Is(err, core.ErrNotFound):
				case err != nil:
					return err
				default:
					t.cp = &cp
				}
			}
			targets = append(targets, t)
		}
	}
	// The integration asked for must be one of this snapshot's eligible pairs.
	only := ""
	if ref := r.in.Integration; ref != nil {
		keep := -1
		for i, t := range targets {
			if t.cp != nil && t.cp.UID == ref.ContactPoint && hasIntegration(t.cp.Integrations, ref.UID) {
				keep = i
				break
			}
		}
		if keep < 0 {
			return refuse(http.StatusBadRequest, "/integration", "preview.integration.notEligible", "")
		}
		targets, only = targets[keep:keep+1], ref.UID
	}
	for i, t := range targets {
		if i == MaxTargets {
			r.out.Truncated = true
			break
		}
		var routeID *string
		var path []string
		if t.route != nil {
			id := t.route.RouteID
			routeID, path = &id, slices.Clone(t.route.RoutePath)
		}
		if path == nil {
			path = []string{}
		}
		pt := core.PreviewTarget{RouteID: routeID, RoutePath: path, Integrations: []core.PreviewIntegration{}}
		if t.cp == nil {
			r.out.Targets = append(r.out.Targets, pt)
			continue
		}
		n := dispatch.PreviewNotification(a, t.match, r.s.o.PublicURL)
		pc, err := r.render(notify.PreviewJob{Org: r.org, ContactPointID: t.cp.ID, N: n, Only: only})
		if err != nil {
			return err
		}
		pt.ContactPoint = &core.PreviewContactPoint{UID: t.cp.UID, Name: t.cp.Name}
		if pc.Found {
			pt.ContactPoint = &core.PreviewContactPoint{UID: pc.UID, Name: pc.Name}
			pt.Integrations = r.integrations(pc, n, nil, 0)
		}
		r.out.Targets = append(r.out.Targets, pt)
	}
	return nil
}

// render renders j within the preview's integration budget.
func (r *run) render(j notify.PreviewJob) (notify.PreviewContact, error) {
	left := MaxIntegrations - r.used
	if left <= 0 {
		r.out.Truncated = true
		return notify.PreviewContact{Found: false}, nil
	}
	pc, err := r.s.pv.Render(r.ctx, r.tx, r.pol, j, left)
	if err != nil {
		return notify.PreviewContact{}, err
	}
	r.used += len(pc.Outputs)
	if pc.Truncated {
		r.out.Truncated = true
	}
	if pc.Placeholder {
		r.out.GroupIDPlaceholder = true
	}
	return pc, nil
}

// hasIntegration reports whether a contact point's integrations hold uid.
func hasIntegration(integs []byte, uid string) bool {
	var is []struct {
		UID string `json:"uid"`
	}
	if json.Unmarshal(integs, &is) != nil {
		return false
	}
	return slices.ContainsFunc(is, func(i struct {
		UID string `json:"uid"`
	}) bool {
		return i.UID == uid
	})
}

// integrations are a contact point's outputs as the API shows them: a sent integration's stored
// hash, the withheld count (every rendered output of a notification carrying an unreadable rule's
// alerts is withheld), the errors' messages through the policy.
func (r *run) integrations(pc notify.PreviewContact, n notify.Notification, sent *store.PreviewJobRow, members int) []core.PreviewIntegration {
	withheld := r.withheld(n)
	out := make([]core.PreviewIntegration, 0, len(pc.Outputs))
	for _, o := range pc.Outputs {
		pi := core.PreviewIntegration{UID: o.UID, Kind: o.Kind, Status: o.Status, Reason: o.Reason, Sent: o.Sent, Errors: r.errors(o.Errors),
			Kept: o.Kept, Truncated: max(o.Alerts-o.Kept, 0), Fallback: o.Res.Fallback}
		if members > 0 {
			m := members
			pi.Members = &m
		}
		// A notification carrying an unreadable rule's alerts gives nothing derived from its body:
		// no stored size, hash or comparison either (review r1 #1).
		if o.Sent && sent != nil && withheld == 0 {
			pi.Stored = &core.PreviewStored{Size: sent.BodySize, Sha256: hex.EncodeToString(sent.BodyHash[:]),
				Matches: o.Status == notify.PreviewRendered && o.Sha == sent.BodyHash}
		}
		switch {
		case withheld > 0 && (o.Status == notify.PreviewRendered || o.Status == notify.PreviewTooLarge):
			pi.Status, pi.Withheld, pi.Fallback = core.PreviewStatusWithheld, withheld, ""
		case o.Status == notify.PreviewRendered:
			size := o.Size
			pi.Size, pi.Sha256, pi.Body = &size, hex.EncodeToString(o.Sha[:]), o.Res.Body
		case o.Status == notify.PreviewTooLarge:
			size := o.Size
			pi.Size, pi.Sha256 = &size, hex.EncodeToString(o.Sha[:])
		}
		out = append(out, pi)
	}
	return out
}

// errors are an output's template errors with their codes' fixed messages through the policy.
func (r *run) errors(es []model.SlotError) []core.PreviewTemplateError {
	out := make([]core.PreviewTemplateError, 0, len(es))
	for _, e := range es {
		pe := core.PreviewTemplateError{Template: e.Member, Code: e.Code, Line: e.Line, Col: e.Col}
		if m := gotmpl.Message(gotmpl.Code(e.Code)); m != "" {
			if v, err := r.pol.Apply("", m); err == nil {
				pe.Message = &v
			} else {
				// A policy failure leaves the template and the code only (§3.4).
				pe.Line, pe.Col = 0, 0
			}
		}
		out = append(out, pe)
	}
	return out
}

// readable reports whether the caller may read the rule id.
func (r *run) readable(id uuid.UUID) bool {
	return r.in.Readable.All || slices.Contains(r.in.Readable.IDs, id)
}

// alertRules are the rules of a notification's alerts (a digest's: of its members), with each
// alert's rule (RuleID, or HeldRuleID when held).
func alertRules(n notify.Notification) []uuid.UUID {
	as := n.Alerts
	if n.Digest != nil {
		as = nil
		for _, m := range n.Digest.Members {
			as = append(as, m.Alerts...)
		}
	}
	out := make([]uuid.UUID, 0, len(as))
	for _, a := range as {
		id := a.RuleID
		if a.HeldRuleID != nil {
			id = *a.HeldRuleID
		}
		out = append(out, id)
	}
	return out
}

// withheld counts a past job's alerts of rules the caller may not read (a backtest renders only
// the caller's rule).
func (r *run) withheld(n notify.Notification) int {
	if r.out.Source != "job" {
		return 0
	}
	c := 0
	for _, id := range alertRules(n) {
		if !r.readable(id) {
			c++
		}
	}
	return c
}

// job is a past job of the rule (§4.1): rendered for its own contact point only, the sent
// integration's stored hash beside it; a digest renders its recovered prefix or answers as_sent.
func (r *run) job(id uuid.UUID) error {
	row, err := r.tx.DeliveryJobForPreview(r.ctx, id)
	if errors.Is(err, core.ErrNotFound) {
		_, logged, err := r.tx.JobLogAt(r.ctx, id)
		switch {
		case err != nil:
			return err
		case logged:
			return refuse(http.StatusNotFound, "/firing/job", "preview.firing.job.notFound", "notification_expired")
		}
		return errNoJob
	}
	if err != nil {
		return err
	}
	if row.Kind != "notification" || !row.HasBody {
		return errNoJob
	}
	var n notify.Notification
	if json.Unmarshal(row.Payload, &n) != nil {
		return errNoJob
	}
	at, logged, err := r.tx.JobLogAt(r.ctx, id)
	if err != nil {
		return err
	}
	if !logged {
		return errNoJob
	}
	// The job is the rule's when the body it sent carried an alert of the rule: a digest's only
	// through its frozen members, never a member of its unsent remainder (review r1 #2).
	k, sentRules := 0, alertRules(n)
	if n.Digest != nil {
		if k, sentRules, err = r.prefix(n, row.ID, at); err != nil {
			return err
		}
	}
	if !slices.Contains(sentRules, r.in.Rule.ID) {
		return errNoJob
	}
	cp, err := r.tx.ContactPointByID(r.ctx, row.ContactPointID)
	switch {
	case errors.Is(err, core.ErrNotFound):
		return refuse(http.StatusNotFound, "/firing/job", "preview.firing.job.notFound", "contact_point_deleted")
	case err != nil:
		return err
	}
	if r.in.ContactPoint != "" && r.in.ContactPoint != cp.UID {
		return refuse(http.StatusBadRequest, "/contactPoint", "preview.contactPoint.jobFixed", "")
	}
	only := ""
	if ref := r.in.Integration; ref != nil {
		ok := ref.ContactPoint == cp.UID && hasIntegration(cp.Integrations, ref.UID)
		if n.Digest != nil {
			ok = ok && ref.UID == row.IntegrationUID
		}
		if !ok {
			return refuse(http.StatusBadRequest, "/integration", "preview.integration.notEligible", "")
		}
		only = ref.UID
	}
	r.out.Source, r.out.Status = "job", n.Status
	routeID := n.RouteID
	path := n.RoutePath
	if path == nil {
		path = []string{}
	}
	pt := core.PreviewTarget{RouteID: &routeID, RoutePath: slices.Clone(path), ContactPoint: &core.PreviewContactPoint{UID: cp.UID, Name: cp.Name},
		Integrations: []core.PreviewIntegration{}}
	j := notify.PreviewJob{Org: r.org, ContactPointID: cp.ID, JobID: row.ID, N: n, SentUID: row.IntegrationUID, SentKey: row.IdemKey, Only: only}
	members := 0
	if n.Digest != nil {
		members = len(n.Digest.Members)
		if k == 0 {
			r.out.Alerts = len(alertRules(n))
			pt.Integrations = append(pt.Integrations, r.asSent(n, row, members))
			r.out.Targets = append(r.out.Targets, pt)
			return nil
		}
		d := *n.Digest
		d.Members, d.Keys = d.Members[:k], d.Keys[:k]
		j.N.Digest, j.DigestFixed, j.Only = &d, k, row.IntegrationUID
	}
	r.out.Alerts = len(alertRules(j.N))
	pc, err := r.render(j)
	if err != nil {
		return err
	}
	if !pc.Found {
		return refuse(http.StatusNotFound, "/firing/job", "preview.firing.job.notFound", "contact_point_deleted")
	}
	pt.Integrations = r.integrations(pc, j.N, &row, members)
	r.out.Targets = append(r.out.Targets, pt)
	return nil
}

// asSent is a digest whose sent prefix cannot be recovered: its stored size and hash and its
// member count, never a body.
func (r *run) asSent(n notify.Notification, row store.PreviewJobRow, members int) core.PreviewIntegration {
	m := members
	pi := core.PreviewIntegration{UID: row.IntegrationUID, Kind: row.IntegrationKind, Status: core.PreviewStatusAsSent, Reason: ReasonAsSent,
		Sent: true, Withheld: r.withheld(n), Members: &m, Errors: []core.PreviewTemplateError{}}
	if pi.Withheld == 0 {
		pi.Stored = &core.PreviewStored{Size: row.BodySize, Sha256: hex.EncodeToString(row.BodyHash[:])}
	}
	return pi
}

// alertID is an alert's identity in a frozen body: its key, start (ms) and status.
type alertID struct {
	key    string
	start  int64
	status string
}

// prefix recovers how many of a digest's members its frozen body carried (§4.1): the one k whose
// deduplicated alerts of members[:k] are exactly the frozen rows; 0 when none or several match,
// or an alert has no key. It also answers the rules of the frozen rows: the rules the sent body
// carried, whether or not k is recovered.
func (r *run) prefix(n notify.Notification, job uuid.UUID, at time.Time) (int, []uuid.UUID, error) {
	rules := []uuid.UUID{}
	for _, id := range alertRules(n) {
		if !slices.Contains(rules, id) {
			rules = append(rules, id)
		}
	}
	rows, err := r.tx.JobFrozenAlerts(r.ctx, job, at, rules)
	if err != nil {
		return 0, nil, err
	}
	sent := []uuid.UUID{}
	f := map[alertID]bool{}
	for _, a := range rows {
		if !slices.Contains(sent, a.Rule) {
			sent = append(sent, a.Rule)
		}
		f[alertID{key: hex.EncodeToString(a.Rule[:]) + hex.EncodeToString(a.LabelsHash[:]), start: a.StartsAt.UnixMilli(), status: a.SentAs}] = true
	}
	found := 0
	var all []notify.Alert
	for k, m := range n.Digest.Members {
		for _, a := range m.Alerts {
			if a.Key == "" {
				return 0, sent, nil
			}
		}
		all = append(all, m.Alerts...)
		set := map[alertID]bool{}
		for _, a := range notify.DedupeAlerts(all) {
			set[alertID{key: a.Key, start: a.StartsAt.UnixMilli(), status: a.Status}] = true
		}
		if maps.Equal(set, f) && (n.Digest.Short == "" || k == len(n.Digest.Members)-1) { // a short form has them all (#806)
			if found != 0 {
				return 0, sent, nil
			}
			found = k + 1
		}
	}
	return found, sent, nil
}
