package silenceapi

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"regexp"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The codes that the API adds to those of package silences.
const (
	codeReason     = "silence.reason"
	codeUnknown    = "silence.unknown"
	codeConfirm    = "silence.confirm"
	codeTaken      = "silence.uid.taken"
	codeEnded      = "silence.ended"
	codeUnreadable = "silence.unreadable"
	codeStale      = "stale"
)

var (
	uidPattern = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
	// routeNames can't be uids: their routes would hide the silence.
	routeNames = []string{"labels", "preview"}
)

// Kind is what kind of refusal one is.
type Kind int

// The kinds: the request is malformed, it asks for something that can't be, or it conflicts with what is there.
const (
	Invalid Kind = iota
	Unprocessable
	Conflict
)

// Refused is a request that is refused; nothing was written. Rules and Alerts are the counts to confirm (silence.confirm), Unsure how many
// of the rules can't be judged now; Current is the present silence of a stale change.
type Refused struct {
	Kind          Kind
	Code, Pointer string
	Rules, Alerts int64
	Unsure        int64
	Current       *Silence
}

func (e *Refused) Error() string { return "silenceapi: refused: " + e.Code + " " + e.Pointer }

// NeedsConfirm is whether the counts have to be confirmed.
func (e *Refused) NeedsConfirm() bool { return e.Code == codeConfirm }

func invalid(code, pointer string) error {
	return &Refused{Kind: Invalid, Code: code, Pointer: pointer}
}

func unprocessable(code, pointer string) error {
	return &Refused{Kind: Unprocessable, Code: code, Pointer: pointer}
}

// refusal is an error of package silences as the API's, its pointer below at; another error as it is.
func refusal(err error, at string) error {
	var e *silences.Error
	if !errors.As(err, &e) {
		return err
	}
	switch e.Code {
	case silences.CodeSchema:
		return invalid(e.Code, at+e.Pointer)
	case silences.CodeRepeats:
		return &Refused{Kind: Conflict, Code: e.Code}
	}
	return unprocessable(e.Code, at+e.Pointer)
}

// The states of a silence.
const (
	StateActive     = "active"
	StatePlanned    = "planned"
	StateEnded      = "ended"
	StateUnreadable = "unreadable" // this release can't read it, so it mutes nothing
)

// What End ends.
const (
	EndWindow = "window"
	EndAll    = "all"
)

// The JSON of the API (api/openapi.yaml). Times are ms since 1970.
type (
	// Window is a time in which the silence holds.
	Window struct {
		Start int64 `json:"start"`
		End   int64 `json:"end"`
	}
	// By is who did something.
	By struct {
		Kind string     `json:"kind"`
		ID   *uuid.UUID `json:"id,omitempty"`
		Name string     `json:"name"`
	}
	// Ref is a thing that a scope names, for people. Missing: it is gone, no longer in Shared, or not for the caller to read.
	Ref struct {
		Kind     string            `json:"kind"` // alert, rule, folder or board
		UID      string            `json:"uid"`  // an alert's is its rule's
		Instance string            `json:"instance,omitempty"`
		Title    string            `json:"title,omitempty"`
		Labels   map[string]string `json:"labels,omitempty"`
		Missing  bool              `json:"missing,omitempty"`
	}
	// Silence is a silence. Scope and Schedule are absent when it is unreadable.
	Silence struct {
		UID       string             `json:"uid"`
		ETag      string             `json:"etag"`
		State     string             `json:"state"`
		Reason    string             `json:"reason"`
		Scope     *silences.Scope    `json:"scope,omitempty"`
		Schedule  *silences.Schedule `json:"schedule,omitempty"`
		Window    *Window            `json:"window,omitempty"`
		Last      int64              `json:"last"`
		Muting    int                `json:"muting"`
		Refs      []Ref              `json:"refs"`
		CreatedAt int64              `json:"createdAt"`
		CreatedBy By                 `json:"createdBy"`
		UpdatedAt int64              `json:"updatedAt"`
		UpdatedBy By                 `json:"updatedBy"`
		EndedAt   *int64             `json:"endedAt,omitempty"`
		EndedBy   *By                `json:"endedBy,omitempty"`
	}
	// Unsure are the rules without a series now, so that nobody can say whether a condition on a label of one covers them: how many, and
	// the first of them.
	Unsure struct {
		Count int   `json:"count"`
		Rules []Ref `json:"rules"`
	}
	// Saved is the answer to a save. OnTheirWay is nil when it couldn't be counted in time.
	Saved struct {
		Silence    Silence `json:"silence"`
		Changed    bool    `json:"changed"`
		OnTheirWay *int64  `json:"onTheirWay"`
		Unsure     Unsure  `json:"unsure"`
	}
	// Changed is the answer to an end or an extension.
	Changed struct {
		UID     string  `json:"uid"`
		ETag    string  `json:"etag"`
		State   string  `json:"state"`
		Window  *Window `json:"window,omitempty"`
		Last    int64   `json:"last"`
		Changed bool    `json:"changed"`
	}
	// List is a page of silences.
	List struct {
		Items      []Silence `json:"items"`
		NextCursor string    `json:"nextCursor,omitempty"`
	}
	// Covers are the exact counts of what a scope covers now.
	Covers struct {
		Alerts  int `json:"alerts"`
		Rules   int `json:"rules"`
		Firing  int `json:"firing"`
		Pending int `json:"pending"`
		NoData  int `json:"nodata"`
		Error   int `json:"error"`
	}
	// Preview is what a silence would do. ConfirmRules is what a save has to confirm, covered and unsure rules; OnTheirWay as in Saved.
	Preview struct {
		Covers       Covers            `json:"covers"`
		Unsure       Unsure            `json:"unsure"`
		Items        []json.RawMessage `json:"items"`
		Windows      []Window          `json:"windows"`
		OnTheirWay   *int64            `json:"onTheirWay"`
		HeldBack     int64             `json:"heldBack"`
		Warnings     []string          `json:"warnings"`
		ConfirmRules int               `json:"confirmRules"`
	}
	// LabelCount is a label's name, or a value, and how many alerts have it.
	LabelCount struct {
		Value  string `json:"value"`
		Alerts int    `json:"alerts"`
	}
	// Labels are the names or values to choose a condition from.
	Labels struct {
		Items     []LabelCount `json:"items"`
		Truncated bool         `json:"truncated"`
	}
)

func etagText(n int64) string { return strconv.FormatInt(n, 10) }

func window(w *silences.Window) *Window {
	if w == nil {
		return nil
	}
	return &Window{Start: w.Start.UnixMilli(), End: w.End.UnixMilli()}
}

func by(a core.Actor) By {
	out := By{Kind: string(a.Kind), Name: a.DisplayName()}
	if (a.Kind == core.ActorUser || a.Kind == core.ActorServiceAccount) && a.ID != uuid.Nil {
		id := a.ID
		out.ID = &id
	}
	return out
}

// stored is a stored silence and what it means; schedule is nil when this release can't read it.
type stored struct {
	store.SilenceRow
	scope    silences.Scope
	schedule *silences.Schedule
	matcher  silences.Matcher
}

func parse(r store.SilenceRow) stored {
	out := stored{SilenceRow: r}
	// The dispatcher's own reading decides whether it can be read.
	active, bad := silences.Load([]store.ActiveSilence{{ID: r.ID, UID: r.UID, Etag: r.Etag, Scope: r.Scope, Schedule: r.Schedule, AlertKeys: r.AlertKeys}})
	if len(bad) > 0 || len(active) != 1 {
		return out
	}
	scope, err := silences.ParseScope(r.Scope)
	if err != nil {
		return out
	}
	sched, err := silences.ParseSchedule(r.Schedule)
	if err != nil {
		return out
	}
	out.scope, out.schedule, out.matcher = scope, &sched, active[0].Matcher
	return out
}

// shown is the scope as the API has it: its alerts by their ids, and nothing that is masked.
func (c stored) shown(v *history.View, pol redact.Policy) (silences.Scope, error) {
	s := c.scope
	s.Alerts = nil
	for i, k := range keysOf(c.AlertKeys) {
		if i >= len(c.scope.Alerts) {
			break
		}
		var lh [8]byte
		copy(lh[:], k[16:])
		s.Alerts = append(s.Alerts, silences.AlertRef{Rule: c.scope.Alerts[i].Rule, Instance: v.InstanceID(uuid.UUID(k[:16]), lh)})
	}
	s.Conditions = nil
	for _, c := range c.scope.Conditions {
		label, err := pol.Apply("", c.Label)
		if err != nil {
			return s, err
		}
		values := make([]string, len(c.Values))
		for i, v := range c.Values {
			if values[i], err = pol.Apply(c.Label, v); err != nil {
				return s, err
			}
		}
		s.Conditions = append(s.Conditions, silences.Condition{Label: label, Op: c.Op, Values: values})
	}
	return s, nil
}

// sameScope is whether what was sent is the stored scope as it is shown.
func (c stored) sameScope(sent silences.Scope, v *history.View) bool {
	if c.schedule == nil {
		return false
	}
	shown, err := c.shown(v, v.Policy())
	return err == nil && reflect.DeepEqual(shown, sent)
}

func state(it store.SilenceItem, now time.Time) string {
	switch {
	case !it.LastEnd.After(now):
		return StateEnded
	case parse(it.SilenceRow).schedule == nil:
		return StateUnreadable
	case it.Window != nil && !it.Window.Start.After(now):
		return StateActive
	}
	return StatePlanned
}

// show are the silences as the API has them. f has the rules; the alerts and places are read when one of them needs it.
func (s *Service) show(ctx context.Context, rc *core.RequestCtx, v *history.View, f *facts, items []store.SilenceItem, now time.Time) ([]Silence, error) {
	pol := v.Policy()
	parsed := make([]stored, len(items))
	var folders, boards []string
	var alerts []core.InstanceKey
	needAlerts, needPlaces := false, false
	actors := make([]*core.Actor, 0, 3*len(items))
	for i := range items {
		it := &items[i]
		c := parse(it.SilenceRow)
		parsed[i] = c
		folders, boards = append(folders, c.scope.Folders...), append(boards, c.scope.Boards...)
		if c.schedule != nil {
			for _, k := range keysOf(c.AlertKeys) {
				alerts = append(alerts, core.InstanceKey{Rule: uuid.UUID(k[:16]), LabelsHash: [8]byte(k[16:])})
			}
			if state(*it, now) == StateActive {
				needAlerts, needPlaces = true, needPlaces || c.matcher.NeedsPlaces()
			}
		}
		actors = append(actors, &it.CreatedBy, &it.UpdatedBy, &it.EndedBy)
	}
	if err := v.Tx.NameActors(ctx, actors...); err != nil {
		return nil, err
	}
	fs, bs, err := s.places(ctx, rc, v.Tx, folders, boards)
	if err != nil {
		return nil, err
	}
	labels, err := v.Tx.SilencedLabels(ctx, alerts)
	if err != nil {
		return nil, err
	}
	if needAlerts && f.alerts == nil {
		if err := f.loadAlerts(ctx, v.Tx, told...); err != nil {
			return nil, err
		}
	}
	if needPlaces {
		if err := f.loadPlaces(ctx, v.Tx); err != nil {
			return nil, err
		}
	}
	out := make([]Silence, len(items))
	for i, it := range items {
		c := parsed[i]
		o := Silence{UID: it.UID, ETag: etagText(it.Etag), State: state(it, now), Reason: it.Reason, Window: window(it.Window), Last: it.LastEnd.UnixMilli(), Refs: []Ref{},
			CreatedAt: it.CreatedAt.UnixMilli(), CreatedBy: by(it.CreatedBy), UpdatedAt: it.UpdatedAt.UnixMilli(), UpdatedBy: by(it.UpdatedBy)}
		if it.EndedAt != nil {
			at, who := it.EndedAt.UnixMilli(), by(it.EndedBy)
			o.EndedAt, o.EndedBy = &at, &who
		}
		if c.schedule != nil {
			scope, err := c.shown(v, pol)
			if err != nil {
				return nil, redactionFailed(err)
			}
			o.Scope, o.Schedule = &scope, c.schedule
			if o.Refs, err = f.refs(c, scope, labels, fs, bs, pol); err != nil {
				return nil, err
			}
		}
		if o.State == StateActive {
			if c.matcher.NeedsLabels() {
				if err := f.decodeLabels(); err != nil {
					return nil, err
				}
			}
			for n, a := range f.alerts {
				if a.State != statePending && f.rules[f.at[a.Rule]].Notify && isTold(a.State) && f.matches(c.matcher, n, a.State) {
					o.Muting++
				}
			}
		}
		out[i] = o
	}
	return out, nil
}

func isTold(state string) bool {
	return state == core.StateFiring || state == core.StateNoData || state == core.StateError
}

func redactionFailed(err error) error {
	return &core.HistoryUnavailable{Reason: core.ReasonRedactionFailed, Err: err}
}

// refs are the things that the scope names, in its order.
func (f *facts) refs(c stored, shown silences.Scope, labels map[core.InstanceKey][]byte, folders, boards map[string]string, pol redact.Policy) ([]Ref, error) {
	out := []Ref{}
	add := func(r Ref, title string, known bool) error {
		if !known {
			r.Missing = true
			r.Labels = nil
		} else {
			var err error
			if r.Title, err = pol.Apply("", title); err != nil {
				return redactionFailed(err)
			}
		}
		out = append(out, r)
		return nil
	}
	ruleTitle := func(uid string) (string, bool) {
		i, ok := f.byUID[uid]
		if !ok {
			return "", false
		}
		return f.rules[i].Title, true
	}
	for i, k := range keysOf(c.AlertKeys) {
		if i >= len(shown.Alerts) {
			break
		}
		r := Ref{Kind: "alert", UID: shown.Alerts[i].Rule, Instance: shown.Alerts[i].Instance}
		if raw, ok := labels[core.InstanceKey{Rule: uuid.UUID(k[:16]), LabelsHash: [8]byte(k[16:])}]; ok {
			var m map[string]string
			if err := json.Unmarshal(raw, &m); err != nil {
				return nil, err
			}
			var err error
			if r.Labels, err = redact.Map(pol, m); err != nil {
				return nil, redactionFailed(err)
			}
		}
		title, ok := ruleTitle(r.UID)
		if err := add(r, title, ok); err != nil {
			return nil, err
		}
	}
	for _, uid := range shown.Rules {
		title, ok := ruleTitle(uid)
		if err := add(Ref{Kind: "rule", UID: uid}, title, ok); err != nil {
			return nil, err
		}
	}
	for _, p := range []struct {
		kind   string
		uids   []string
		titles map[string]string
	}{{"folder", shown.Folders, folders}, {"board", shown.Boards, boards}} {
		for _, uid := range p.uids {
			title, ok := p.titles[uid]
			if err := add(Ref{Kind: p.kind, UID: uid}, title, ok); err != nil {
				return nil, err
			}
		}
	}
	return out, nil
}
