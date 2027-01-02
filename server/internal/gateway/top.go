package gateway

import (
	"errors"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// topRequest is how an answer is cut (T07-043): to the K highest by By, or to the series with the
// keys of Keep.
type topRequest struct {
	K    *int64   `json:"k"`
	By   *string  `json:"by"`
	Keep []string `json:"keep"`
	// Buckets: a histogram is drawn as one picture, so it is given whole.
	Buckets bool `json:"buckets"`
	// Rest: what else is given of the series that are left out, "sum" or "range" (T07-044).
	Rest *string `json:"rest"`
	// Many is what an earlier answer said of a source that doesn't give all series: it isn't asked
	// for them again.
	Many *manyRequest `json:"many"`
}

type manyRequest struct {
	Series     *int64 `json:"series"`
	AsOf       *int64 `json:"as_of"`
	EachMoment bool   `json:"each_moment"`
}

// topOf is a request's cut, checked; nil when it asks for none.
func topOf(r *topRequest) (*promplan.Top, *reqError) {
	if r == nil {
		return nil, nil //nolint:nilnil // no cut is asked for
	}
	if e := firstError(required("top/k", r.K != nil), required("top/by", r.By != nil)); e != nil {
		return nil, e
	}
	by := promplan.RankBy(*r.By)
	if e := firstError(rangeIf(*r.K < 1 || *r.K > promplan.MaxTop, "/top/k", "k must be between 1 and 1000"),
		rangeIf(by == promplan.RankNone || !promplan.ValidRank(by), "/top/by", "by must be mean, max, p95 or last"),
		rangeIf(len(r.Keep) > promplan.MaxTop, "/top/keep", "keep takes at most 1000 keys")); e != nil {
		return nil, e
	}
	t := &promplan.Top{K: int(*r.K), By: by, Buckets: r.Buckets}
	if r.Rest != nil {
		if t.Rest = promplan.Rest(*r.Rest); !promplan.ValidRest(t.Rest) {
			return nil, fieldError("/top/rest", "field.range", "rest must be sum or range")
		}
		if r.Keep != nil {
			return nil, fieldError("/top/rest", "field.range", "rest doesn't go with keep")
		}
	}
	if r.Keep != nil {
		t.Keep = make(map[uint64]struct{}, len(r.Keep))
		for i, k := range r.Keep {
			v, err := strconv.ParseUint(k, 16, 64)
			if err != nil || len(k) != 16 {
				return nil, fieldError("/top/keep/"+strconv.Itoa(i), "field.range", "a key has 16 hexadecimal digits")
			}
			t.Keep[v] = struct{}{}
		}
	}
	if m := r.Many; m != nil {
		if e := firstError(required("top/many/series", m.Series != nil)); e != nil {
			return nil, e
		}
		if e := firstError(rangeIf(*m.Series < 0 || *m.Series > maxTimeMs, "/top/many/series", "series must be at least 0"),
			rangeIf(m.AsOf != nil && (*m.AsOf < 1 || *m.AsOf > maxTimeMs), "/top/many/as_of", "as_of is out of range")); e != nil {
			return nil, e
		}
		t.Many = &promplan.Many{Series: int(*m.Series), EachMoment: m.EachMoment}
		if m.AsOf != nil {
			t.Many.AsOf = *m.AsOf
		}
	}
	return t, nil
}

// topCut cuts one answer. read asks the source for another text on the same grid, and ends the
// answer before. again gives what is read next the whole time of a request: a source that took most of it to
// give a part of all series would have none left to choose.
type topCut struct {
	top   promplan.Top
	grid  pulsusdb.Grid
	read  func(promplan.Planned) (promplan.Stream, error)
	again func()
}

// of cuts src, the answer to p, and says so in the plan. Where the source doesn't give all series the
// highest can't be told from those it gives: it chooses them itself then. src is nil when that is
// known already.
func (c topCut) of(src promplan.Stream, p promplan.Planned) (promplan.Stream, promplan.Planned, error) {
	if c.top.Rest == promplan.RestRange {
		return c.ranged(src, p)
	}
	own := p.AtEach()
	if c.top.Many != nil && !own {
		return c.atSource(p, *c.top.Many, nil)
	}
	if src == nil {
		var err error
		if src, err = c.read(p); err != nil {
			return nil, p, err
		}
	}
	sel := promplan.SelectTop
	if own {
		sel = promplan.SelectAtEach
	}
	out, n, err := sel(src, c.top)
	if err != nil && !pulsusdb.IsBodyCap(err) {
		return nil, p, err
	}
	if own {
		// The source can't choose better: an average over the range says nothing of what was chosen for each moment.
		if err != nil {
			return nil, p, err
		}
		if out.Completeness().Truncated {
			p.Top = &promplan.TopWire{K: c.top.K, By: string(c.top.By), Series: n, Partial: true}
			if c.top.Keep == nil && promplan.Held(out) < n {
				p.Top.Chosen = n
			}
			return out, p, nil
		}
	}
	if err != nil || out.Completeness().Truncated {
		c.again()
		return c.atSource(p, promplan.Many{Series: n}, err)
	}
	if kept := promplan.Held(out); c.top.Keep == nil && kept < n {
		p.Top = &promplan.TopWire{K: kept, By: string(c.top.By), Series: n, Rest: restOf(out)}
		if own {
			p.Top.Chosen = n
		}
	}
	return out, p, nil
}

// restOf is what out has of the series that it leaves out.
func restOf(out promplan.Stream) string {
	if promplan.HasRest(out) {
		return string(promplan.RestSum)
	}
	return ""
}

// ranged gives the highest, the average and the lowest of all series at each step in place of any of them. A source that
// doesn't give all series works them out itself.
func (c topCut) ranged(src promplan.Stream, p promplan.Planned) (promplan.Stream, promplan.Planned, error) {
	said := promplan.TopWire{K: c.top.K, By: string(c.top.By), Rest: string(promplan.RestRange)}
	var cause error
	if c.top.Many == nil {
		if src == nil {
			var err error
			if src, err = c.read(p); err != nil {
				return nil, p, err
			}
		}
		out, n, err := promplan.SelectRange(src)
		if err != nil && !pulsusdb.IsBodyCap(err) {
			return nil, p, err
		}
		if err == nil && !out.Completeness().Truncated {
			said.Series = n
			p.Top = &said
			return out, p, nil
		}
		said.Series, cause = n, err
		c.again()
	} else {
		said.Series = c.top.Many.Series
	}
	said.Partial = true
	at, ok := p.RangeAtSource()
	if !ok {
		if cause == nil {
			cause = tooMany("the query has too many series, and is too long to ask for their range")
		}
		return nil, p, cause
	}
	at.Top = &said
	s, err := c.read(at)
	if err != nil {
		return nil, at, err
	}
	out, n, err := promplan.SidesOf(s)
	said.Series = max(said.Series, n)
	return out, at, err
}

func tooMany(msg string) error {
	return &pulsusdb.Error{Kind: pulsusdb.KindTooBroad, Status: 422, Message: msg}
}

// atSource has the source choose: the highest over the range before one moment, the same series at
// each step and for as long as that moment is asked for; or, when it refuses that, those of each step.
// cause is the error when its text would be too long.
func (c topCut) atSource(p promplan.Planned, m promplan.Many, cause error) (promplan.Stream, promplan.Planned, error) {
	said := promplan.TopWire{K: c.top.K, By: string(c.top.By), Series: m.Series, Partial: true}
	if !m.EachMoment {
		if said.AsOf = m.AsOf; said.AsOf == 0 {
			said.AsOf = c.grid.End
		}
		if at, ok := p.TopAsOf(c.top, said.AsOf, c.grid.End-c.grid.Start, c.grid.Step); ok {
			out, _, err := c.chosen(at, promplan.SelectTop)
			if err == nil || !refused(err) {
				at.Top = &said
				return out, at, err
			}
		}
		said.AsOf = 0
	}
	at, ok := p.TopAtEach(c.top.K)
	if !ok {
		if cause == nil {
			cause = tooMany("the query has too many series, and is too long to ask for the highest")
		}
		return nil, p, cause
	}
	at.Top = &said
	out, n, err := c.chosen(at, promplan.SelectAtEach)
	if c.top.Keep == nil && n > promplan.MaxAtEach {
		said.Chosen = n
	}
	return out, at, err
}

// chosen reads the source's choice, of which sel keeps what was asked for.
func (c topCut) chosen(p promplan.Planned, sel func(promplan.Stream, promplan.Top) (promplan.Stream, int, error)) (promplan.Stream, int, error) {
	s, err := c.read(p)
	if err != nil {
		return nil, 0, err
	}
	top := c.top
	top.Buckets = false
	return sel(s, top)
}

// refused reports whether the source doesn't take a text, or finds it too much.
func refused(err error) bool {
	var e *pulsusdb.Error
	return errors.As(err, &e) && (e.Kind == pulsusdb.KindQueryInvalid || e.Kind == pulsusdb.KindTooBroad)
}
