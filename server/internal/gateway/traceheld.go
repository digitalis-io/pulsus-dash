package gateway

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

const (
	mostHeldTraces = 50 // of a request
	mostStretches  = 64 // of a strip
)

type heldRequest struct {
	TraceIDs  []string     `json:"trace_ids"`
	From      *int64       `json:"from"`
	To        *int64       `json:"to"`
	Split     *attributeIn `json:"split"`
	TimeoutMs *int64       `json:"timeout_ms"`
}

// heldSteps are the steps of one trace, wherever they were read, for working out who held it.
type heldSteps struct {
	n     int
	step  func(i int) *tracefacts.Step
	value func(i int) pulsusdb.TraceValue // of what splits
	name  func(i int) string
}

// heldTrace is who held one trace.
type heldTrace struct {
	durationNs int64
	errors     int
	about      bool
	open       bool // a step has no length: it may still run, which a search doesn't say
	strip      []json.RawMessage
	most       *api.TraceHeldMost
	unnamed    bool // a value on the path is one that no query can name
	unusable   int  // steps that were left out; one makes the trace "about"
}

// valueAndName is by what who held longest is found: the same as in the sentence of the trace's page.
type valueAndName struct {
	value pulsusdb.TraceValue
	name  string
}

// heldOf works out who held a trace, by the path that its page draws.
func heldOf(s heldSteps) heldTrace {
	t := tracefacts.NewTree(s.n, s.step)
	out := heldTrace{durationNs: t.Length, strip: []json.RawMessage{}} // no stretch, when the first step has no length
	for i := range s.n {
		if s.step(i).Status == pulsusdb.StatusFailed {
			out.errors++
		}
	}
	path := t.Path()
	who := func(step int32) valueAndName {
		i := int(t.Order[step])
		return valueAndName{s.value(i), s.name(i)}
	}
	if top, share, ok := tracefacts.Holder(path, who); ok {
		out.most = &api.TraceHeldMost{Share: float32(share)}
		switch top.value.Type {
		case pulsusdb.ListValue: // it has a value, which can't be told: so nobody is named
			out.most = nil
		default:
			out.most.Value = toAPIValue(top.value)
		}
	}
	strip := make([]heldStretch, len(path))
	for i, x := range path {
		strip[i] = heldStretch{from: x.From, to: x.To}
		if x.Step >= 0 {
			if strip[i].value = s.value(int(t.Order[x.Step])); strip[i].value.Type == pulsusdb.ListValue {
				out.unnamed, strip[i].value = true, pulsusdb.TraceValue{}
			}
		}
	}
	for _, x := range shortened(strip, mostStretches) {
		out.strip = append(out.strip, stretchJSON(x.value, x.from, x.to))
	}
	return out
}

type heldStretch struct {
	value    pulsusdb.TraceValue
	from, to int64
}

// shortened joins neighbours of one value and, if there are still more than most, gives the time of the shortest ones to the one
// before them, so that the strip covers the same time.
func shortened(strip []heldStretch, most int) []heldStretch {
	joined := func(in []heldStretch) []heldStretch {
		out := in[:0]
		for _, x := range in {
			if n := len(out); n > 0 && out[n-1].value == x.value {
				out[n-1].to = x.to
				continue
			}
			out = append(out, x)
		}
		return out
	}
	strip = joined(strip)
	if len(strip) <= most {
		return strip
	}
	byLength := make([]int, len(strip))
	for i := range byLength {
		byLength[i] = i
	}
	slices.SortFunc(byLength, func(a, b int) int {
		return cmp.Or(cmp.Compare(strip[b].to-strip[b].from, strip[a].to-strip[a].from), cmp.Compare(a, b))
	})
	stays := make([]bool, len(strip))
	for _, i := range byLength[:most] {
		stays[i] = true
	}
	first, last := strip[0].from, strip[len(strip)-1].to
	out := strip[:0]
	for i, x := range strip {
		if stays[i] {
			out = append(out, x)
		}
	}
	for i := range out {
		if i > 0 {
			out[i-1].to = out[i].from
		}
	}
	out[0].from, out[len(out)-1].to = first, last
	return joined(out)
}

// heldIn answers the steps of a trace that a search found.
func heldIn(t *pulsusdb.StepsOf, split traceplan.Attribute) heldSteps {
	return heldSteps{n: len(t.Steps), step: func(i int) *tracefacts.Step { return &t.Steps[i].Step },
		value: func(i int) pulsusdb.TraceValue { return valueOf(&t.Steps[i], split, 0) }, name: func(i int) string { return t.Steps[i].Name }}
}

// valueOf is a step's value of at, which is the k-th of the attributes asked for unless every step has it.
func valueOf(s *pulsusdb.StepOf, at traceplan.Attribute, k int) pulsusdb.TraceValue {
	if at.Scope == "" {
		return intrinsicOf(at.Key, s.Name, s.Kind, s.Status)
	}
	return s.Values[k]
}

func intrinsicOf(key, name string, kind, status uint8) pulsusdb.TraceValue {
	switch key {
	case "kind":
		return pulsusdb.TraceValue{Type: "keyword", Value: pulsusdb.KindWord(kind)}
	case "status":
		return pulsusdb.TraceValue{Type: "keyword", Value: pulsusdb.StatusWord(status)}
	}
	return pulsusdb.TraceValue{Type: "string", Value: name}
}

// partOf reports whether a search answered a part of a trace only: it has more steps than are answered, or reaches beyond the time
// that was looked in, or has steps that can't be used. open: a step has no length, and a search doesn't say whether such a one still runs.
func partOf(t *pulsusdb.StepsOf) (part, open bool) {
	first, last := t.Steps[0].Start, t.Steps[0].End
	for i := range t.Steps {
		s := &t.Steps[i]
		open = open || s.End == s.Start
		first, last = min(first, s.Start), max(last, s.End)
	}
	const ms = int64(time.Millisecond)
	return t.Matched > len(t.Steps) || t.Unusable > 0 || first >= t.StartNs+ms || last-first <= (t.DurationMs-1)*ms, open
}

// wholeHeld answers the steps of a trace that was read whole.
func wholeHeld(t *pulsusdb.Trace, split traceplan.Attribute) heldSteps {
	s := heldSteps{n: t.Len(), step: t.Step, name: func(i int) string { return string(t.NameText(t.Name(i))) }}
	if split.Scope == "" {
		s.value = func(i int) pulsusdb.TraceValue {
			x := t.Step(i)
			return intrinsicOf(split.Key, s.name(i), x.Kind, x.Status)
		}
		return s
	}
	values := valuesIn(t, split)
	s.value = func(i int) pulsusdb.TraceValue { return values[i] }
	return s
}

// valuesIn are the values of an attribute, which isn't one that every step has, by step.
func valuesIn(t *pulsusdb.Trace, at traceplan.Attribute) []pulsusdb.TraceValue {
	out := make([]pulsusdb.TraceValue, t.Len())
	find := func(attrs []pulsusdb.TraceAttr) pulsusdb.TraceValue {
		for _, x := range attrs {
			if string(t.Key(x.Key)) == at.Key {
				return pulsusdb.WholeValue(x.Type, t.Value(x.Value))
			}
		}
		return pulsusdb.TraceValue{}
	}
	if at.Scope == "resource" {
		each := make([]pulsusdb.TraceValue, t.Resources())
		var attrs []pulsusdb.TraceAttr
		for r := range each {
			attrs = t.ResourceAttrs(int32(r), attrs[:0]) //nolint:gosec // few
			each[r] = find(attrs)
		}
		for i := range out {
			if r := t.Resource(i); r >= 0 {
				out[i] = each[r]
			}
		}
		return out
	}
	var d pulsusdb.TraceDetail
	for i := range out {
		t.Detail(i, &d)
		out[i] = find(d.Attrs)
	}
	return out
}

// serveHeld is POST /api/dash/v1/traces/held.
func (a *analysisRoutes) serveHeld(w http.ResponseWriter, r *http.Request) {
	var req heldRequest
	tenant, e := tenantParam(r)
	if e == nil {
		e = readBody(w, r, &req)
	}
	if e == nil {
		e = firstError(required("trace_ids", req.TraceIDs != nil), required("split", req.Split != nil))
	}
	var win listWindow
	var split traceplan.Attribute
	if e == nil {
		if win, e = a.window(req.From, req.To, req.TimeoutMs); e == nil {
			split, e = req.Split.read("/split", true)
		}
	}
	if e == nil {
		e = rangeIf(len(req.TraceIDs) == 0 || len(req.TraceIDs) > mostHeldTraces, "/trace_ids", "trace_ids must have 1 to 50 ids")
	}
	var ids []string
	for i, id := range req.TraceIDs {
		if e != nil {
			break
		}
		if len(id) != 32 || !traceIDPattern.MatchString(id) || id != strings.ToLower(id) {
			e = fieldError("/trace_ids/"+strconv.Itoa(i), "field.pattern", "an id must be 32 lowercase hex digits")
		} else if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	if e != nil {
		writeReqError(w, e)
		return
	}
	rc, ok := a.prepared(w, r, tenant, func(e *reqError) { writeReqError(w, e) })
	if !ok {
		return
	}
	v, err := a.runWithin(r.Context(), win.within, key(rc, "held", split.Text(), win.key(), strings.Join(ids, " ")), func(ctx context.Context) (any, error) {
		return a.held(ctx, a.turns(rc), rc, win, ids, split)
	})
	if err != nil {
		if errors.Is(err, errTooLongAsked) {
			e := fieldError("/split", "query.sent_too_large", "the attribute's key is too long to be asked for with so many traces")
			e.status = http.StatusRequestEntityTooLarge
			writeReqError(w, e)
			return
		}
		a.failTraces(w, r, err)
		return
	}
	out := v.(api.TraceHeldResponse)
	a.done(r, "traces_held", rc, "asked", len(ids), "traces", len(out.Traces))
	answerJSON(w, out)
}

// held works out who held each of the traces ids: all by one search, then those that it doesn't answer as they are by reading them
// whole, as many as there is time for.
func (a *analysisRoutes) held(ctx context.Context, t *turns, rc *core.RequestCtx, win listWindow, ids []string, split traceplan.Attribute) (api.TraceHeldResponse, error) {
	var as []traceplan.Attribute
	if split.Scope != "" {
		as = append(as, split)
	}
	if traceplan.IDsPerRead(as, len(ids)) < len(ids) {
		return api.TraceHeldResponse{}, errTooLongAsked
	}
	found := map[string]heldTrace{}
	type part struct {
		id                  string
		startNs, durationNs int64
		matched             int
		about               bool // what the search says of this trace; not that it stopped early
	}
	var parts []part
	var comp pulsusdb.Completeness
	empty, unusable := 0, 0 // traces of which no step can be used; steps
	err := t.read(ctx, func() (err error) {
		comp, err = a.stepsOf(ctx, rc, win, ids, as, func(x *pulsusdb.StepsOf) {
			if len(x.Steps) == 0 {
				if unusable += x.Unusable; x.Unusable > 0 {
					empty++
				}
				return
			}
			h := heldOf(heldIn(x, split))
			h.unusable = x.Unusable
			h.about, h.open = partOf(x)
			parts = append(parts, part{x.ID, x.StartNs, x.DurationMs * int64(time.Millisecond), x.Matched, h.about})
			found[x.ID] = h
		})
		return err
	})
	if err != nil {
		return api.TraceHeldResponse{}, err
	}
	parts = slices.DeleteFunc(parts, func(x part) bool {
		h := found[x.id]
		if h.about = h.about || comp.Stopped; h.about { // nobody knows which traces a search that stopped early didn't read to their ends
			h.durationNs = max(h.durationNs, x.durationNs)
			found[x.id] = h
		}
		return !h.about && !h.open || x.matched > wholeSteps
	})
	slices.SortFunc(parts, func(x, y part) int {
		if x.about != y.about {
			return map[bool]int{true: -1, false: 1}[x.about]
		}
		return cmp.Compare(slices.Index(ids, x.id), slices.Index(ids, y.id))
	})
	parts = parts[:min(len(parts), wholeTraces)]
	wholes := make([]*heldTrace, len(parts))
	if _, err := a.some(ctx, t, len(parts), func(ctx context.Context, i int) error {
		tr, err := a.whole(ctx, rc, parts[i].id, parts[i].startNs)
		if err == nil {
			h := heldOf(wholeHeld(tr, split))
			h.unusable, h.about = tr.Unusable, tr.Unusable > 0
			wholes[i] = &h
		}
		return err
	}); err != nil {
		return api.TraceHeldResponse{}, err
	}
	for i, h := range wholes {
		if h != nil {
			found[parts[i].id] = *h
		}
	}
	out := api.TraceHeldResponse{Traces: make([]api.TraceHeld, 0, len(ids))}
	s, about, unnamed, open := newLeftOut(), 0, 0, 0
	s.merge(comp)
	for _, id := range ids {
		h, ok := found[id]
		if !ok {
			continue
		}
		unusable += h.unusable
		if h.about {
			about++
		}
		if h.unnamed {
			unnamed++
		}
		if h.open {
			open++
		}
		out.Traces = append(out.Traces, api.TraceHeld{TraceId: id, DurationNs: h.durationNs, Errors: h.errors, About: h.about, Strip: h.strip, Most: h.most})
	}
	if empty > 0 {
		s.info(counted(empty, "trace has no step that can be used", "traces have no step that can be used"))
	}
	if n := len(ids) - len(out.Traces) - empty; n > 0 && comp.Stopped {
		s.info(counted(n, "trace wasn't found before the search stopped", "traces weren't found before the search stopped"))
	} else if n > 0 {
		s.info(counted(n, "trace wasn't found in this time, or is no longer kept", "traces weren't found in this time, or are no longer kept"))
	}
	if about > 0 {
		s.info(counted(about, "trace was worked out from a part of its steps", "traces were worked out from a part of their steps"))
	}
	s.unusable(unusable)
	if open > 0 {
		s.info(counted(open, "trace has a step without a length, which may still run", "traces have steps without a length, which may still run"))
	}
	if unnamed > 0 {
		s.info(counted(unnamed, "trace has a step whose value is a list or too long, shown as a step without one", "traces have steps whose value is a list or too long, shown as steps without one"))
	}
	out.Completeness = toAPI(s.c)
	return out, nil
}
