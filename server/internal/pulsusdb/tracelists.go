package pulsusdb

import (
	"context"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// The calls behind the lists of the find page (T06-031): numbers over one stretch of time as a whole, and the steps of traces
// known by their ids.

const (
	// maxNumbersBody is the most that is read of an answer with one number a group, which is held whole: 1,000 groups, the most
	// the source gives, take about 300 KB.
	maxNumbersBody = 8 << 20
	// MaxTraceSteps is how many steps of each trace a search answers.
	MaxTraceSteps = traceSpans
)

// noGroup is a warning: a group was left out that no query could name.
const noGroup = "groups were left out whose value is a list or longer than 4096 bytes"

// TraceNumbersQuery asks for one number for each group of steps that began in [StartNs, EndNs).
type TraceNumbersQuery struct {
	Query          string
	StartNs, EndNs int64
}

// TraceLabel is a label of a group, by the key that the source gives it. Its value has type string, int, float or bool, or
// keyword.
type TraceLabel struct {
	Key string
	TraceValue
}

// TraceNumber is a group with its number. Labels are in the order of the source, which leaves out that of an attribute that the
// steps lack, or, for some attributes, writes the text "nil" (asked on 2026-12-31).
type TraceNumber struct {
	Labels []TraceLabel
	Value  float64
	Has    bool // false: the source gave no number, so there was none, or it was 0
}

// Label is the group's label that is the one looked for.
func (n *TraceNumber) Label(is func(key string) bool) (TraceValue, bool) {
	for _, l := range n.Labels {
		if is(l.Key) {
			return l.TraceValue, true
		}
	}
	return TraceValue{}, false
}

// TraceNumbers asks for numbers over the whole of a stretch of time. Unlike a call for a grid it counts nothing beside the
// stretch, wherever that begins.
func (c *Client) TraceNumbers(ctx context.Context, rc *core.RequestCtx, q TraceNumbersQuery) ([]TraceNumber, Completeness, error) {
	if q.StartNs < 0 || q.EndNs < q.StartNs {
		return nil, Completeness{}, protocolError()
	}
	cl := call{route: "traces_numbers", method: http.MethodGet, path: "/api/traces/v1/metrics/query", query: q.Query,
		form:   url.Values{"q": {q.Query}, "start": {nsParam(q.StartNs)}, "end": {nsParam(q.EndNs)}},
		inputs: []guardInput{{"query", q.Query}}, limit: min(c.o.Limits.DataBody, maxNumbersBody), capped: true, retry: true}
	var out []TraceNumber
	left := false
	var jobs jobCount
	comp, err := c.traceObject(ctx, rc, cl, 0, func(d *upstreamDecoder, _ *compBuilder, key string) error {
		switch key {
		case "series":
			return eachElement(d, func() error {
				n, ok, err := readNumber(d)
				if err == nil && ok {
					out = append(out, n)
				}
				left = left || !ok
				return err
			}, tokObjStart)
		case "metrics":
			return jobs.read(d)
		}
		return skipValue(d)
	}, func(b *compBuilder) {
		jobs.mark(b)
		if left {
			b.c.Truncated = true
			b.c.Warnings = append(b.c.Warnings, noGroup)
		}
	})
	if err != nil {
		return nil, Completeness{}, err
	}
	return out, comp, nil
}

// readNumber reads one group, its '{' read; false when a label of it can't be named by a query.
func readNumber(d *upstreamDecoder) (n TraceNumber, ok bool, err error) {
	ok = true
	err = membersOpen(d, func(key string) error {
		switch key {
		case "labels":
			return eachElement(d, func() error {
				l, typ, err := readAttribute(d)
				ok = ok && typ != "" && len(l.Value) <= maxDataString
				n.Labels = append(n.Labels, TraceLabel{l.Name, TraceValue{labelType(l.Name, typ), l.Value}})
				return err
			}, tokObjStart)
		case "value":
			var err error
			n.Value, n.Has, err = readFloat(d)
			return err
		}
		return skipValue(d)
	})
	if math.IsNaN(n.Value) || math.IsInf(n.Value, 0) {
		n.Value, n.Has = 0, false
	}
	return n, ok, err
}

// TraceStepsQuery asks for the steps of traces known by their ids.
type TraceStepsQuery struct {
	// Query finds all steps of Traces traces, and selects the parent, name, kind and status of each before any attribute.
	Query  string
	Traces int
	// Attributes say whether an attribute of the answer, which comes without its scope, is the one that was asked for: no two may
	// take the same.
	Attributes     []func(key string) bool
	StartNs, EndNs int64 // steps that began outside aren't found
}

// ListValue is the type of a value that no query can name: a list, or one longer than 4,096 bytes. Its text is empty.
const ListValue = "other"

// StepOf is a step as a search answers it. A search doesn't say whether a step still runs: such a one has no length.
type StepOf struct {
	tracefacts.Step
	Name string
	// Values are those of the attributes asked for, in their order; one without a type is of an attribute that the step lacks.
	Values []TraceValue
}

// StepsOf is a trace as a search answers it: at most MaxTraceSteps of its steps.
type StepsOf struct {
	ID         string
	StartNs    int64 // of the whole trace, and so is its length, in whole milliseconds
	DurationMs int64
	Matched    int // how many steps it has in the time asked for
	Steps      []StepOf
	// Unusable is how many of the steps that were answered have no usable id or no beginning, as on the page of one trace. They aren't among Steps,
	// of which there may be none.
	Unusable int
}

// TraceSteps reads the steps of the traces q.IDs with one search and hands each trace to each as soon as it was read. What each
// gets is valid during the call alone, so no more than one trace is held. Whether the source stopped early is known at the end only: then
// any of the traces may have more steps than it says.
func (c *Client) TraceSteps(ctx context.Context, rc *core.RequestCtx, q TraceStepsQuery, each func(*StepsOf)) (Completeness, error) {
	if q.Traces < 1 || q.StartNs < 0 || q.EndNs < q.StartNs {
		return Completeness{}, protocolError()
	}
	cl := call{route: "traces_steps", method: http.MethodGet, path: "/api/traces/v1/search", query: q.Query,
		form: url.Values{"q": {q.Query}, "start": {nsParam(q.StartNs)}, "end": {nsParam(q.EndNs)},
			"limit": {strconv.Itoa(q.Traces)}, "spss": {strconv.Itoa(traceSpans)}},
		inputs: []guardInput{{"query", q.Query}}, limit: min(c.o.Limits.DataBody, maxTraceBody), capped: true, retry: true}
	r := stepsReader{as: q.Attributes}
	var jobs jobCount
	return c.traceObject(ctx, rc, cl, 0, func(d *upstreamDecoder, _ *compBuilder, key string) error {
		switch key {
		case "traces":
			return eachElement(d, func() error {
				if err := r.trace(d); err != nil {
					return err
				}
				each(&r.t)
				return nil
			}, tokObjStart)
		case "metrics":
			return jobs.read(d)
		}
		return skipValue(d)
	}, jobs.mark)
}

// stepsReader reads traces one after the other into the same place.
type stepsReader struct {
	as []func(key string) bool
	t  StepsOf
}

// trace reads one trace, its '{' read.
func (r *stepsReader) trace(d *upstreamDecoder) error {
	r.t = StepsOf{Steps: r.t.Steps[:0]}
	err := membersOpen(d, func(key string) error {
		var err error
		switch key {
		case "traceID":
			var text string
			if text, err = readString(d); err == nil {
				var ok bool
				if r.t.ID, ok = traceID(text); !ok {
					err = protocolError()
				}
			}
		case "startTimeUnixNano":
			r.t.StartNs, err = readInt(d)
		case "durationMs":
			r.t.DurationMs, err = readInt(d)
			r.t.DurationMs = min(max(0, r.t.DurationMs), maxGridMs)
		case "spanSets":
			err = eachElement(d, func() error {
				return membersOpen(d, func(key string) error {
					switch key {
					case "matched":
						n, err := readInt(d)
						r.t.Matched += int(min(max(n, 0), math.MaxInt32))
						return err
					case "spans":
						return eachElement(d, func() error { return r.step(d) }, tokObjStart)
					}
					return skipValue(d)
				})
			}, tokObjStart)
		default:
			err = skipValue(d)
		}
		return err
	})
	if err == nil && r.t.ID == "" {
		err = protocolError()
	}
	return err
}

// step reads one step, its '{' read.
func (r *stepsReader) step(d *upstreamDecoder) error {
	if len(r.t.Steps)+r.t.Unusable == traceSpans { // more than was asked for
		return protocolError()
	}
	n := len(r.t.Steps)
	if n < cap(r.t.Steps) { // the values of the trace before are written over
		r.t.Steps = r.t.Steps[:n+1]
	} else {
		r.t.Steps = append(r.t.Steps, StepOf{})
	}
	s := &r.t.Steps[n]
	values := s.Values
	if values == nil {
		values = make([]TraceValue, len(r.as))
	}
	clear(values)
	*s = StepOf{Values: values}
	var took int64
	var seen uint8 // of what every step has, which stands before the attributes: one of them may have the same key
	err := membersOpen(d, func(key string) error {
		var err error
		var text string
		switch key {
		case "spanID":
			if text, err = readString(d); err == nil {
				s.ID, _ = stepID(text) // one that is none is 0
			}
		case "name":
			text, err = readString(d)
			s.Name = cutUTF8To(text, maxTraceName)
		case "startTimeUnixNano":
			s.Start, err = readInt(d)
		case "durationNanos":
			took, err = readInt(d)
		case "attributes":
			err = eachElement(d, func() error {
				l, typ, err := readAttribute(d)
				if err != nil {
					return err
				}
				return r.attribute(s, l, typ, &seen)
			}, tokObjStart)
		default:
			err = skipValue(d)
		}
		return err
	})
	if err != nil {
		return err
	}
	if seen != sawParent|sawKind|sawStatus { // another form of answer
		return protocolError()
	}
	took = max(0, took)
	if s.ID == 0 || s.Start <= 0 || took > math.MaxInt64-s.Start {
		r.t.Steps = r.t.Steps[:n]
		r.t.Unusable++
		return nil
	}
	s.End = s.Start + took
	return nil
}

const (
	sawParent = 1 << iota
	sawKind
	sawStatus
)

// The kinds and states as OTLP numbers them.
var (
	kindWords   = []string{"unspecified", "internal", "server", "client", "producer", "consumer"}
	statusWords = []string{"unset", "ok", "error"}
)

func (r *stepsReader) attribute(s *StepOf, l Label, typ string, seen *uint8) error {
	word := func(words []string) uint8 {
		for i, w := range words {
			if w == l.Value {
				return uint8(i) //nolint:gosec // few
			}
		}
		return 0
	}
	switch {
	case l.Name == "span:parentID" && *seen&sawParent == 0:
		*seen |= sawParent
		if strings.Trim(l.Value, "0") == "" {
			return nil // the first step
		}
		var ok bool
		if s.Parent, ok = stepID(l.Value); !ok {
			s.Flags |= tracefacts.Orphan
		}
		return nil
	case l.Name == "kind" && *seen&sawKind == 0:
		*seen |= sawKind
		s.Kind = word(kindWords)
		return nil
	case l.Name == "status" && *seen&sawStatus == 0:
		*seen |= sawStatus
		s.Status = word(statusWords)
		return nil
	}
	for i, is := range r.as {
		if !is(l.Name) {
			continue
		}
		if typ == "" || len(l.Value) > maxDataString {
			typ, l.Value = ListValue, ""
		}
		s.Values[i] = TraceValue{typ, l.Value}
		return nil
	}
	return protocolError() // nobody knows whose value it is
}

// stepID reads the id of a step, up to 16 hex digits.
func stepID(text string) (uint64, bool) {
	id, err := strconv.ParseUint(text, 16, 64)
	if err != nil {
		return 0, false
	}
	return id, true
}

func cutUTF8To(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return cutUTF8(s, n)
}

// StatusFailed is Step.Status of a step that failed.
const StatusFailed = 2

// KindWord is a step's kind as a query writes it.
func KindWord(kind uint8) string { return wordOf(kindWords, kind) }

// StatusWord is a step's status as a query writes it.
func StatusWord(status uint8) string { return wordOf(statusWords, status) }

func wordOf(words []string, i uint8) string {
	if int(i) >= len(words) {
		return words[0]
	}
	return words[i]
}

// WholeValue is an attribute's value in a trace that was read whole, as a search answers it.
func WholeValue(typ byte, text []byte) TraceValue {
	name := map[byte]string{'s': "string", 'i': "int", 'd': "float", 'b': "bool"}[typ]
	if name == "" || len(text) > maxDataString { // a longer one was cut, and says so by one more character
		return TraceValue{Type: ListValue}
	}
	return TraceValue{name, string(text)}
}
