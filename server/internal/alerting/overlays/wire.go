package overlays

import (
	"bytes"
	"encoding/json"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The JSON image of BoardAlertOverlays (#526 §3.1): every property present; times in ms.
type (
	boardJSON struct {
		Board string     `json:"board"`
		From  int64      `json:"from"`
		To    int64      `json:"to"`
		Rules []ruleJSON `json:"rules"`
	}
	ruleJSON struct {
		UID         string          `json:"uid"`
		Kind        string          `json:"kind"`
		For         string          `json:"for"`
		Title       string          `json:"title"`
		Severity    string          `json:"severity"`
		Paused      bool            `json:"paused"`
		Condition   json.RawMessage `json:"condition"`
		QueryRefs   []string        `json:"queryRefs"`
		Panels      []panelJSON     `json:"panels"`
		State       string          `json:"state"`
		Counts      countsJSON      `json:"counts"`
		DataStopped *stoppedJSON    `json:"dataStopped,omitempty"`
		Problem     string          `json:"problem"`
		ProblemKeys []string        `json:"problemKeys"`
		Spans       []spanJSON      `json:"spans"`
		Steps       []stepJSON      `json:"steps"`
		Marks       []markJSON      `json:"marks"`
		Truncated   bool            `json:"truncated"`
	}
	panelJSON struct {
		Panel string   `json:"panel"`
		Refs  []string `json:"refs"`
		Link  linkJSON `json:"link"`
	}
	linkJSON struct {
		State string `json:"state"`
		Drift string `json:"drift,omitempty"`
	}
	countsJSON struct {
		Total       int64 `json:"total"`
		Firing      int64 `json:"firing"`
		Silenced    int64 `json:"silenced"`
		Maintenance int64 `json:"maintenance"`
		Pending     int64 `json:"pending"`
		NoData      int64 `json:"nodata"`
		Error       int64 `json:"error"`
	}
	// stoppedJSON are the alerts that fired and have no data any more, and since when the first (ms).
	stoppedJSON struct {
		Count int64 `json:"count"`
		Since int64 `json:"since"`
	}
	spanJSON struct {
		From    int64  `json:"from"`
		To      *int64 `json:"to"`
		Clipped bool   `json:"clipped"`
		State   string `json:"state"`
	}
	stepJSON struct {
		At int64 `json:"at"`
		N  *int  `json:"n"`
	}
	markJSON struct {
		At   int64  `json:"at"`
		Kind string `json:"kind"`
	}
)

// condition is the head spec's condition as compact JSON ({} when it does not parse).
func condition(b []byte) json.RawMessage {
	var out bytes.Buffer
	if err := json.Compact(&out, b); err != nil || out.Len() == 0 {
		return json.RawMessage(`{}`)
	}
	return out.Bytes()
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// add is s with the alerts of another group; s may be nil.
func (s *stoppedJSON) add(d core.DataStopped) *stoppedJSON {
	out := stoppedJSON{Count: d.Count, Since: d.Since.UnixMilli()}
	if s != nil {
		out.Count, out.Since = out.Count+s.Count, min(out.Since, s.Since)
	}
	return &out
}

// encodeRule is a readable rule's image: its head fields with the redacted title, its panels,
// its state and counts, and its history.
func encodeRule(r *linked, title string, c Counts, stopped *stoppedJSON, h History) ruleJSON {
	out := ruleJSON{UID: r.head.UID, Kind: r.head.Kind, For: r.head.For, Title: title, Severity: r.head.Severity,
		Paused: r.head.Paused, Condition: condition(r.head.Condition), QueryRefs: nonNil(r.head.QueryRefs),
		State: RuleState(r.head.Paused, r.head.Missing, c), Problem: h.Problem, ProblemKeys: nonNil(h.ProblemKeys), Truncated: h.Truncated,
		Counts: countsJSON(c), DataStopped: stopped,
		Panels: make([]panelJSON, 0, len(r.links)), Spans: make([]spanJSON, 0, len(h.Spans)),
		Steps: make([]stepJSON, 0, len(h.Steps)), Marks: make([]markJSON, 0, len(h.Marks))}
	for _, l := range r.links {
		link := linkJSON{State: l.LinkState}
		if l.LinkState == "drifted" {
			link.Drift = l.Drift
		}
		out.Panels = append(out.Panels, panelJSON{Panel: l.Panel, Refs: nonNil(l.Refs), Link: link})
	}
	for _, s := range h.Spans {
		sp := spanJSON{From: s.From.UnixMilli(), Clipped: s.Clipped, State: s.State}
		if s.To != nil {
			t := s.To.UnixMilli()
			sp.To = &t
		}
		out.Spans = append(out.Spans, sp)
	}
	for _, s := range h.Steps {
		out.Steps = append(out.Steps, stepJSON{At: s.At.UnixMilli(), N: s.N})
	}
	for _, m := range h.Marks {
		out.Marks = append(out.Marks, markJSON{At: m.At.UnixMilli(), Kind: m.Kind})
	}
	return out
}
