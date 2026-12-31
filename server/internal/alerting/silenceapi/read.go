package silenceapi

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The limits of the reads.
const (
	DefaultLimit = 50
	MaxLimit     = 200
	maxItems     = 100 // alerts, and unsure rules, that are listed
	maxWindows   = 5   // of a preview
	maxLabels    = 200 // names or values
	listBatch    = 100 // silences read at once
	maxScanned   = 2000
	pageBytes    = 4 << 20 // of scopes in a page
)

// ListQuery is what a list asks for: States of State…, the rule that the silences cover ("" any).
type ListQuery struct {
	States []string
	Rule   string
	Cursor string
	Limit  int
}

// position is where a page ended: among those that are over or not, after the silence UID whose last window ends at End (µs).
type position struct {
	Ended bool   `json:"e"`
	End   int64  `json:"t"`
	UID   string `json:"u"`
}

func (p position) cursor() string {
	b, _ := json.Marshal(p) // plain fields always encode
	return base64.RawURLEncoding.EncodeToString(b)
}

func readCursor(s string) (position, bool) {
	var p position
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(b) > 200 || json.Unmarshal(b, &p) != nil || !uidPattern.MatchString(p.UID) || p.cursor() != s {
		return position{}, false
	}
	return p, true
}

// List is a page of silences: those that aren't over, the soonest to end first, then the others, the last to end first.
func (s *Service) List(ctx context.Context, rc *core.RequestCtx, q ListQuery) (List, error) {
	pos := position{}
	started := q.Cursor != ""
	if started {
		var ok bool
		if pos, ok = readCursor(q.Cursor); !ok {
			return List{}, core.ErrCursorInvalid
		}
	}
	out := List{Items: []Silence{}}
	err := s.view(ctx, rc, true, func(ctx context.Context, v *history.View, read core.RuleSet) error {
		now, err := v.Tx.SilenceClock(ctx)
		if err != nil {
			return err
		}
		f, err := loadRules(ctx, v.Tx, read)
		if err != nil {
			return err
		}
		want, err := s.wanted(ctx, v, f, q, now)
		if err != nil {
			return err
		}
		phases := []bool{false, true} // over or not
		if !slices.ContainsFunc(q.States, func(st string) bool { return st != StateEnded }) {
			phases = phases[1:]
		} else if !slices.Contains(q.States, StateEnded) {
			phases = phases[:1]
		}
		var page []store.SilenceItem
		scanned, size := 0, 0
		more := false
	scan:
		for _, ended := range phases {
			if started && pos.Ended && !ended {
				continue
			}
			fl := store.SilenceFilter{Now: now, Ended: ended, Limit: listBatch}
			if started && pos.Ended == ended {
				fl.AfterEnd, fl.AfterUID = time.UnixMicro(pos.End), pos.UID
			}
			for {
				rows, err := v.Tx.Silences(ctx, fl)
				if err != nil {
					return err
				}
				for _, r := range rows {
					if len(page) == q.Limit || scanned == maxScanned || size > pageBytes {
						more = true
						break scan
					}
					scanned++
					pos = position{Ended: ended, End: r.LastEnd.UnixMicro(), UID: r.UID}
					if want(r) {
						page, size = append(page, r), size+len(r.Scope)+len(r.Schedule)
					}
				}
				if len(rows) < fl.Limit {
					break
				}
				fl.AfterEnd, fl.AfterUID = rows[len(rows)-1].LastEnd, rows[len(rows)-1].UID
			}
		}
		if more {
			out.NextCursor = pos.cursor()
		}
		if len(page) == 0 {
			return nil
		}
		out.Items, err = s.show(ctx, rc, v, f, page, now)
		return err
	})
	return out, asked(err)
}

// wanted is whether a silence is in one of the states and covers the rule.
func (s *Service) wanted(ctx context.Context, v *history.View, f *facts, q ListQuery, now time.Time) (func(store.SilenceItem) bool, error) {
	inState := func(r store.SilenceItem) bool { return slices.Contains(q.States, state(r, now)) }
	if q.Rule == "" {
		return inState, nil
	}
	i, ok := f.byUID[q.Rule]
	if !ok {
		return func(store.SilenceItem) bool { return false }, nil
	}
	one := &facts{rules: f.rules[i : i+1 : i+1], at: map[uuid.UUID]int{f.rules[i].ID: 0}, byUID: map[string]int{q.Rule: 0}}
	id := f.rules[i].ID
	var err error
	if one.alerts, err = v.Tx.SilenceAlerts(ctx, &id); err != nil {
		return nil, err
	}
	if err := one.loadPlaces(ctx, v.Tx); err != nil {
		return nil, err
	}
	if err := one.decodeLabels(); err != nil {
		return nil, err
	}
	return func(r store.SilenceItem) bool {
		if !inState(r) {
			return false
		}
		c := parse(r.SilenceRow)
		if c.schedule == nil {
			return false
		}
		n, err := one.cover(c.matcher, c.scope.Everything)
		return err == nil && len(n.rules) > 0
	}, nil
}

// Get is the silence.
func (s *Service) Get(ctx context.Context, rc *core.RequestCtx, uid string) (Silence, error) {
	var out Silence
	err := s.view(ctx, rc, true, func(ctx context.Context, v *history.View, read core.RuleSet) error {
		now, err := v.Tx.SilenceClock(ctx)
		if err != nil {
			return err
		}
		it, ok, err := find(ctx, v.Tx, uid, now)
		if err != nil {
			return err
		}
		if !ok {
			return core.ErrNotFound
		}
		f, err := loadRules(ctx, v.Tx, read)
		if err != nil {
			return err
		}
		list, err := s.show(ctx, rc, v, f, []store.SilenceItem{it}, now)
		if err != nil {
			return err
		}
		out = list[0]
		return nil
	})
	return out, asked(err)
}

// The warnings of a preview.
const (
	warnNothing   = "nothingNow"          // it covers no alert now
	warnRuleLevel = "ruleLevelNotCovered" // the NoData or Error alert of a covered rule lacks a label that is asked for
	warnUnsure    = "unsureRules"         // of some rules it can't be said now whether it covers them
	warnOthers    = "otherRules"          // it may cover alerts of rules that the caller may not read
	warnBroad     = "broad"               // the count has to be confirmed
	warnOverlaps  = "overlaps"            // another silence mutes some of the alerts now
)

// Preview says what a silence of the body would do, and writes nothing. The body is that of a save; the reason isn't looked at, and without a
// schedule there are no windows. With the uid of a silence that isn't over it is the preview of a change of it.
func (s *Service) Preview(ctx context.Context, rc *core.RequestCtx, body []byte) (Preview, error) {
	in, err := readInput(body, false)
	if err != nil {
		return Preview{}, err
	}
	out := Preview{Items: []json.RawMessage{}, Windows: []Window{}, Warnings: []string{}}
	var about []string
	holds := in.schedule == nil // now
	err = s.view(ctx, rc, true, func(ctx context.Context, v *history.View, read core.RuleSet) error {
		now, err := v.Tx.SilenceClock(ctx)
		if err != nil {
			return err
		}
		now = now.Truncate(time.Millisecond)
		var cur *stored
		var old []silences.Window
		if in.UID != nil {
			it, ok, err := find(ctx, v.Tx, *in.UID, now)
			if err != nil {
				return err
			}
			if ok && it.LastEnd.After(now) {
				c := parse(it.SilenceRow)
				cur = &c
				if old, err = v.Tx.SilenceWindows(ctx, it.ID); err != nil {
					return err
				}
			}
		}
		t, err := s.look(ctx, rc, v, read, in, cur)
		if err != nil {
			return err
		}
		about = t.facts.hexKeys(t.cover.alerts)
		if in.schedule != nil {
			ws, err := change(old, *in.schedule, now)
			if err != nil {
				return err
			}
			holds = silences.Current(ws, now) >= 0
			for _, w := range ws {
				if w.End.After(now) && len(out.Windows) < maxWindows {
					out.Windows = append(out.Windows, *window(&w))
				}
			}
		}
		out.Covers = Covers{Alerts: len(t.cover.alerts), Rules: len(t.cover.rules), Firing: t.cover.firing, Pending: len(t.cover.pending), NoData: t.cover.nodata, Error: t.cover.errored}
		out.ConfirmRules = t.cover.toConfirm()
		if out.Unsure, err = t.unsure(v.Policy()); err != nil {
			return err
		}
		if out.HeldBack, err = t.facts.heldBack(ctx, v.Tx, s.o.Cache, rc.Org, t.cover); err != nil {
			return err
		}
		if out.Items, err = t.items(ctx, v); err != nil {
			return err
		}
		overlaps, err := t.overlaps(ctx, v.Tx, now, cur)
		if err != nil {
			return err
		}
		for _, w := range []struct {
			code string
			is   bool
		}{{warnNothing, out.Covers.Alerts == 0}, {warnRuleLevel, t.cover.ruleLevelMissed}, {warnUnsure, len(t.cover.unsure) > 0}, {warnOthers, t.others},
			{warnBroad, t.cover.broad()}, {warnOverlaps, overlaps}} {
			if w.is {
				out.Warnings = append(out.Warnings, w.code)
			}
		}
		return nil
	})
	if err == nil {
		out.OnTheirWay = s.onTheirWay(ctx, rc, about, holds, previewMessagesTimeout)
	}
	return out, asked(err)
}

// unsure are the rules of which it can't be said now whether the scope covers them, the first of them by name.
func (t target) unsure(pol redact.Policy) (Unsure, error) {
	out := Unsure{Count: len(t.cover.unsure), Rules: []Ref{}}
	for _, i := range t.cover.unsure[:min(out.Count, maxItems)] {
		title, err := pol.Apply("", t.facts.rules[i].Title)
		if err != nil {
			return out, redactionFailed(err)
		}
		out.Rules = append(out.Rules, Ref{Kind: "rule", UID: t.facts.rules[i].UID, Title: title})
	}
	return out, nil
}

// items are the first covered alerts, those that fire first.
func (t target) items(ctx context.Context, v *history.View) ([]json.RawMessage, error) {
	f := t.facts
	show := slices.Concat(t.cover.alerts, t.cover.pending)
	rank := []string{core.StateFiring, core.StateError, core.StateNoData, core.StatePending}
	slices.SortFunc(show, func(a, b int) int {
		x, y := f.alerts[a], f.alerts[b]
		return cmp.Or(cmp.Compare(slices.Index(rank, x.State), slices.Index(rank, y.State)), y.Since.Compare(x.Since),
			slices.Compare(x.Rule[:], y.Rule[:]), slices.Compare(x.LabelsHash[:], y.LabelsHash[:]))
	})
	recs := make([]store.InstanceScanRow, 0, maxItems)
	for _, i := range show[:min(len(show), maxItems)] {
		recs = append(recs, store.InstanceScanRow{Rule: f.alerts[i].Rule, LabelsHash: f.alerts[i].LabelsHash, Labels: f.alerts[i].Labels})
	}
	return v.Instances(ctx, recs)
}

// overlaps is whether another silence than cur mutes one of the covered alerts now.
func (t target) overlaps(ctx context.Context, tx *store.OrgTx, now time.Time, cur *stored) (bool, error) {
	rows, err := tx.ActiveSilences(ctx, now)
	if err != nil {
		return false, err
	}
	active, _ := silences.Load(rows)
	active = slices.DeleteFunc(active, func(a silences.Active) bool { return cur != nil && a.ID == cur.ID })
	if slices.ContainsFunc(active, func(a silences.Active) bool { return a.NeedsPlaces() }) {
		if err := t.facts.loadPlaces(ctx, tx); err != nil {
			return false, err
		}
	}
	if len(active) > 0 && len(t.cover.alerts) > 0 {
		if err := t.facts.decodeLabels(); err != nil {
			return false, err
		}
	}
	for _, a := range active {
		if slices.ContainsFunc(t.cover.alerts, func(i int) bool { return t.facts.matches(a.Matcher, i, t.facts.alerts[i].State) }) {
			return true, nil
		}
	}
	return false, nil
}

// notOffered are the labels that every alert has and that say no more than the other parts of a scope do.
var notOffered = []string{"alertstate", "pulsus_rule_uid"}

// Labels are the names of the labels of the alerts of now, or the values of the label name, that have q in them in any case, the most
// frequent first. A label with a value that masking changes isn't offered, and its values are refused.
func (s *Service) Labels(ctx context.Context, rc *core.RequestCtx, name *string, q string) (Labels, error) {
	out := Labels{Items: []LabelCount{}}
	err := s.view(ctx, rc, true, func(ctx context.Context, v *history.View, read core.RuleSet) error {
		f, err := loadRules(ctx, v.Tx, read)
		if err != nil {
			return err
		}
		if err := f.loadAlerts(ctx, v.Tx); err != nil { // all: what is masked is asked of each, as a condition is
			return err
		}
		if err := f.decodeLabels(); err != nil {
			return err
		}
		masked := func(label string) error {
			return f.checkMasked(silences.Scope{Conditions: []silences.Condition{{Label: label, Op: silences.OpIs}}}, v.Policy())
		}
		if name != nil {
			if err := masked(*name); err != nil {
				if r := refusal(err, ""); r != err { //nolint:errorlint // refusal returns err itself when it isn't one of the package's
					return unprocessable(silences.CodeMasked, "/name")
				}
				return redactionFailed(err)
			}
		}
		n := map[string]int{}
		for i, a := range f.alerts {
			if a.State != statePending && !isTold(a.State) {
				continue
			}
			for k, val := range f.routing(i, a.State) {
				switch {
				case val == "" || (name == nil && redact.HasMask(k)) || (name != nil && redact.HasMask(val)): // no condition can have it
				case (name != nil && k != *name) || (name == nil && slices.Contains(notOffered, k)):
				case name != nil:
					n[val]++
				default:
					n[k]++
				}
			}
		}
		q := strings.ToLower(q)
		for val, count := range n {
			if !strings.Contains(strings.ToLower(val), q) {
				continue
			}
			if name == nil {
				if err := masked(val); err != nil {
					continue
				}
			}
			out.Items = append(out.Items, LabelCount{Value: val, Alerts: count})
		}
		slices.SortFunc(out.Items, func(a, b LabelCount) int {
			return cmp.Or(cmp.Compare(b.Alerts, a.Alerts), cmp.Compare(a.Value, b.Value))
		})
		if len(out.Items) > maxLabels {
			out.Items, out.Truncated = out.Items[:maxLabels], true
		}
		return nil
	})
	return out, asked(err)
}
