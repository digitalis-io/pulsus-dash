package pulsusdb

import (
	"context"
	"net/http"
	"net/url"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// PatternListCap is the most entries a /patterns answer keeps: PulsusDB answers its top 1 000
// patterns per call, so a list this long may have been cut (T26-042).
const PatternListCap = 1000

// PatternsQuery is a /patterns call (T07 §4.12 R9, T26-042): a stream selector only (PulsusDB
// refuses any pipeline stage with a 400), over [StartMs, EndMs) at StepMs.
type PatternsQuery struct {
	Query          string // sent byte for byte
	StartMs, EndMs int64  // 0 ≤ StartMs < EndMs ≤ the latest ns time
	StepMs         int64  // > 0
}

// PatternSample is one sample of a pattern series: the lines of the step at Ms.
type PatternSample struct{ Ms, Count int64 }

// Pattern is one (pattern, level) series of a /patterns answer, in PulsusDB's order.
type Pattern struct {
	Template string // redacted, cut at 4 096 bytes
	Level    string // PulsusDB's level ("" when absent)
	Samples  []PatternSample
}

// PatternsResult is a /patterns answer: its first PatternListCap entries, and how many it had.
type PatternsResult struct {
	Patterns     []Pattern // never nil
	Entries      int
	Completeness Completeness
}

// valid checks what the caller guarantees.
func (q PatternsQuery) valid() bool {
	return q.StepMs > 0 && q.StartMs >= 0 && q.StartMs < q.EndMs && q.EndMs <= maxGridMs
}

// LogPatterns runs GET /api/logs/v1/patterns with query, start and end in ns and step in ms, the
// shape PulsusDB answers (sent as a POST form when the URL would be too long). It runs under the
// caller's deadline (the route's); the body is decoded completely before it returns.
func (c *Client) LogPatterns(ctx context.Context, rc *core.RequestCtx, q PatternsQuery) (*PatternsResult, error) {
	if !q.valid() {
		return nil, protocolError()
	}
	cl := call{route: "logs_patterns", method: http.MethodGet, path: "/api/logs/v1/patterns",
		form: url.Values{"query": {q.Query}, "start": {nsParam(q.StartMs * 1e6)}, "end": {nsParam(q.EndMs * 1e6)},
			"step": {strconv.FormatInt(q.StepMs, 10) + "ms"}},
		inputs: []guardInput{{"query", q.Query}}, limit: c.o.Limits.DataBody, retry: true, postOver: true}
	out := &PatternsResult{Patterns: []Pattern{}}
	comp, err := c.meta(ctx, rc, cl, 0, func(d *upstreamDecoder, _ *compBuilder) error {
		k, err := d.Next()
		if err != nil {
			return err
		}
		if k == tokNull {
			return nil
		}
		if k != tokArrStart {
			return protocolError()
		}
		for {
			k, err := d.Next()
			if err != nil {
				return err
			}
			if k == tokArrEnd {
				return nil
			}
			if k != tokObjStart {
				return protocolError()
			}
			p, err := readPattern(d)
			if err != nil {
				return err
			}
			out.Entries++
			if len(out.Patterns) < PatternListCap {
				out.Patterns = append(out.Patterns, p)
			}
		}
	})
	if err != nil {
		return nil, err
	}
	out.Completeness = comp
	return out, nil
}

// readPattern reads one entry after its '{': pattern (a string, required), level (a string) and
// samples ([[s, count], …], count a non-negative integer); other members are skipped.
func readPattern(d *upstreamDecoder) (Pattern, error) {
	var p Pattern
	havePattern := false
	for {
		k, err := d.Next()
		if err != nil {
			return p, err
		}
		if k == tokObjEnd {
			if !havePattern {
				return p, protocolError()
			}
			return p, nil
		}
		key := d.String()
		k, err = d.Next()
		if err != nil {
			return p, err
		}
		switch {
		case key == "pattern" && k == tokString:
			p.Template, havePattern = cutData(d.String()), true
		case key == "pattern":
			return p, protocolError()
		case key == "level" && k == tokString:
			p.Level = cutData(d.String())
		case key == "samples" && k == tokArrStart:
			if p.Samples, err = readPatternSamples(d); err != nil {
				return p, err
			}
		case key == "samples" && k != tokNull:
			return p, protocolError()
		default:
			if err := d.Skip(); err != nil {
				return p, err
			}
		}
	}
}

// readPatternSamples reads the samples after their '['.
func readPatternSamples(d *upstreamDecoder) ([]PatternSample, error) {
	var out []PatternSample
	for {
		k, err := d.Next()
		if err != nil {
			return nil, err
		}
		if k == tokArrEnd {
			return out, nil
		}
		if k != tokArrStart {
			return nil, protocolError()
		}
		var s PatternSample
		for i := range 2 {
			if k, err := d.Next(); err != nil || k != tokNumber {
				return nil, orProtocol(err)
			}
			n, _ := d.Number()
			var ok bool
			if i == 0 {
				s.Ms, ok = secondsToMs([]byte(n))
			} else {
				s.Count, ok = countOf(n)
			}
			if !ok {
				return nil, protocolError()
			}
		}
		if k, err := d.Next(); err != nil || k != tokArrEnd {
			return nil, orProtocol(err)
		}
		out = append(out, s)
	}
}

// countOf parses a non-negative integer count: digits only (no sign, fraction or exponent).
func countOf(n string) (int64, bool) {
	for i := 0; i < len(n); i++ {
		if n[i] < '0' || n[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.ParseInt(n, 10, 64)
	return v, err == nil
}
