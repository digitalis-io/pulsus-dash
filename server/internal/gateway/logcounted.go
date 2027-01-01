package gateway

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/logfields"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// What was counted of log lines for all who ask for the same in the same minute: fields and kinds of line (T07-033, T07-034). Only numbers, names, the
// values shown and the texts of kinds are kept, as they come from the redactor, and only in memory: never a line, nor a sample.

const (
	countedAge      = time.Minute
	countedAgeLong  = 5 * time.Minute // when the time range is long
	countedLong     = 6 * time.Hour
	countedOfTenant = 8 << 20
	countedOfAll    = 16 << 20
	countedMost     = 1 << 20 // of one answer; a larger one isn't kept
	countedValues   = 10      // of a field, as many as anybody may ask for
)

// fieldsCounted is what an answer with fields is made from. Of fields that aren't like ids it has all values of the sample, so that they can be looked for.
type fieldsCounted struct {
	sample api.LogSample
	fields []logfields.Field
	more   bool // than these
	level  *api.LogLevelField
	merged pulsusdb.Completeness
}

// counting is how long counts of a time range are kept, which is also the grid that its times go to.
func (s stretch) counting() time.Duration {
	if s.to-s.from > countedLong.Milliseconds() {
		return countedAgeLong
	}
	return countedAge
}

// forAll is the stretch that everybody gets who asks within one step of the grid: from goes down, to goes up.
func (s stretch) forAll() stretch {
	ms := s.counting().Milliseconds()
	return stretch{s.from / ms * ms, (s.to + ms - 1) / ms * ms}
}

// uncounted stands for a count that was too slow, or refused: it isn't tried again as long as that is kept.
type uncounted struct{ err error }

// countedOnce gives what is kept under a key, or runs f once for all who ask now, and keeps what it gives, with its size. The times of s are on the grid.
// Before it the tenant, the permission and the scope of the asker were checked (prepared).
func (a *analysisRoutes) countedOnce(ctx context.Context, rc *core.RequestCtx, s stretch, kind string, parts []string, f func(context.Context) (any, int, error)) (any, time.Time, error) {
	rules, err := a.q.d.PulsusDB.RedactionKey(ctx, rc)
	if err != nil {
		return nil, time.Time{}, err
	}
	k := key(rc, kind, append([]string{rules, s.key()}, parts...)...)
	v, at, ok := a.counted.get(k, s.counting())
	if !ok {
		r, err := a.run(ctx, k, func(ctx context.Context) (any, error) {
			if v, at, ok := a.counted.get(k, s.counting()); ok { // by a run that ended just now
				return timed{v, at}, nil
			}
			at := a.counted.now()
			v, size, err := f(ctx)
			if err = tooLateOr(ctx, err); kindOf(err) == pulsusdb.KindTimeout || kindOf(err) == pulsusdb.KindTooBroad {
				v, size = uncounted{err}, len(err.Error())
			} else if err != nil {
				return nil, err
			}
			if size <= countedMost && !errors.Is(ctx.Err(), context.Canceled) {
				a.counted.putAt(rc.Tenant.Binding.ID, k, found{v: v, size: size}, at, 0)
			}
			return timed{v, at}, nil
		})
		if err != nil {
			return nil, time.Time{}, err
		}
		v, at = r.(timed).v, r.(timed).at
	}
	if x, failed := v.(uncounted); failed {
		return nil, at, x.err
	}
	return v, at, nil
}

func countFields(s *sample) *fieldsCounted {
	out := &fieldsCounted{sample: s.wire(), merged: s.merged}
	out.fields, out.more = s.Fields(countedValues), s.More
	if out.size() > countedMost/2 {
		for i := range out.fields {
			f := &out.fields[i]
			f.Values = f.Values[:min(countedValues, len(f.Values))]
		}
		if out.size() > countedMost/2 && len(out.fields) > logfields.MaxFields {
			out.fields, out.more = slices.Clone(out.fields[:logfields.MaxFields]), true
		}
	}
	// Names and values are parts of the lines that they were found in: only copies let go of those.
	for i := range out.fields {
		f := &out.fields[i]
		f.Name, f.Path = strings.Clone(f.Name), slices.Clone(f.Path)
		for j, p := range f.Path {
			f.Path[j] = strings.Clone(p)
		}
		f.Values = slices.Clone(f.Values) // no longer than what it has
		for j, v := range f.Values {
			f.Values[j].Value = strings.Clone(v.Value)
		}
	}
	if k, lines, ok := s.Level(); ok {
		f, _ := s.Field(k.Name, k.Source, 0)
		out.level = &api.LogLevelField{Field: strings.Clone(k.Name), Source: api.LogFieldSource(k.Source), Parsers: toParsers(f.Parsers), Lines: lines}
	}
	return out
}

// size is about how many bytes it takes.
func (c *fieldsCounted) size() int {
	n := 1024
	for _, f := range c.fields {
		n += 256 + 2*len(f.Name)
		for _, p := range f.Path {
			n += len(p) + keptPerText
		}
		for _, v := range f.Values {
			n += len(v.Value) + 2*keptPerText
		}
	}
	return n
}

// wire is the answer with so many values of each field.
func (c *fieldsCounted) wire(values int) api.LogqlFieldsResponse {
	out := api.LogqlFieldsResponse{Sample: c.sample, Fields: make([]api.LogField, min(len(c.fields), logfields.MaxFields)), Level: c.level, MoreFields: c.more || len(c.fields) > logfields.MaxFields, Completeness: toAPI(c.merged)}
	for i, f := range c.fields[:len(out.Fields)] {
		f.Values = f.Values[:min(values, len(f.Values))]
		out.Fields[i] = toLogField(f)
	}
	return out
}

// kindsCounted are the kinds of line of a time range, kindsJudged what is new among them since another one.
type kindsCounted struct {
	rows      []patternRow
	entries   int
	saturated bool
	merged    pulsusdb.Completeness
}

type kindsJudged struct {
	statuses   []patternStatus
	empty, cut bool // the baseline
	cov        patternCoverage
	merged     []pulsusdb.Completeness
}

func (c *kindsCounted) size() int {
	n := 1024
	for _, r := range c.rows {
		n += len(r.template) + 8*len(r.bins) + 4*keptPerText
	}
	return n
}
