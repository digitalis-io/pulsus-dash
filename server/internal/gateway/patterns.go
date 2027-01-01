package gateway

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// The LogQL patterns route (T26-042, T07 §4.12 R9 BFF fallback, plan #375): POST
// /api/dash/v1/query/logql/patterns. The raw text is validated and planned before any I/O; a
// selector-only text lists PulsusDB's patterns over the window W and the baseline B in parallel,
// merges W onto 60 bins and diffs it against B; at most 10 candidates absent from B are verified
// by a count. Any other text answers the plan alone, or the statuses of the templates the browser
// sent, read against the first selector's baseline. Every 200 body carries the plan (ADR-0021 §3)
// and, when the diff ran, completeness names the fallback (T07-024).

// logPatternsRequest has pointer fields so a missing field is detected.
type logPatternsRequest struct {
	Query     *string   `json:"query"`
	From      *int64    `json:"from"`
	To        *int64    `json:"to"`
	Baseline  *string   `json:"baseline"`
	Templates *[]string `json:"templates"`
	TimeoutMs *int64    `json:"timeout_ms"`
	Vars      vars.Map  `json:"vars"`
	// Filters are the label filters (#193), checked by the planner.
	Filters []labelfilter.Filter `json:"filters"`
	// Shared: the kinds of a time on the grid of countedOnce, counted once for all who ask for them.
	Shared bool `json:"shared"`
}

// rawQuery is readBody's UTF-8 pointer: bad bytes in the query are /query, else /vars.
func (r *logPatternsRequest) rawQuery() *string { return r.Query }

// countConcurrency is the most verification counts in flight for one request (T26-042).
const countConcurrency = 4

// maxPatternMessages is the most warnings (and infos) a merged completeness keeps.
const maxPatternMessages = 20

// patternStatus is a row's or a template's status against the baseline (T26 §5.5).
type patternStatus uint8

const (
	statusSeen patternStatus = iota
	statusNew
	statusUnverified
)

func (s patternStatus) String() string {
	switch s {
	case statusNew:
		return "new"
	case statusUnverified:
		return "unverified"
	}
	return "seen"
}

// patternCoverage is completeness.pattern_coverage's counts (the caps are constants).
type patternCoverage struct {
	Candidates, VerifiedNew, VerifiedSeen, Unverified int
	Saturated                                         bool
}

// patternRow is one template of W, its levels merged.
type patternRow struct {
	template string
	level    string // the one with most lines
	total    int64
	bins     [logplan.SparkBins]int64
}

// unverifiedWarning is the warning of n candidates no count proved (T26-042).
func unverifiedWarning(n int) string {
	return "NEW not verified for " + strconv.Itoa(n) + " patterns"
}

// satAdd is a + b for a, b ≥ 0, or (MaxInt64, true) when the sum overflows.
func satAdd(a, b int64) (int64, bool) {
	if a > math.MaxInt64-b {
		return math.MaxInt64, true
	}
	return a + b, false
}

// mergeCompleteness merges the completeness of the route's calls, in call order (W, B, counts):
// truncated ORed; warnings and infos concatenated without exact duplicates, at most 20 each; the
// query id and read cache of the first call; no newest sample (no data age).
func mergeCompleteness(cs ...pulsusdb.Completeness) pulsusdb.Completeness {
	out := pulsusdb.Completeness{Warnings: []string{}, Infos: []string{}, ReadCacheThroughMs: -1, NewestSampleMs: -1}
	add := func(dst, xs []string) []string {
		for _, x := range xs {
			if len(dst) < maxPatternMessages && !slices.Contains(dst, x) {
				dst = append(dst, x)
			}
		}
		return dst
	}
	for i, c := range cs {
		if i == 0 {
			out.QueryID, out.ReadCache, out.ReadCacheThroughMs = c.QueryID, c.ReadCache, c.ReadCacheThroughMs
		}
		out.Truncated, out.Stopped = out.Truncated || c.Truncated, out.Stopped || c.Stopped
		out.Warnings = add(out.Warnings, c.Warnings)
		out.Infos = add(out.Infos, c.Infos)
	}
	return out
}

// appendPatternCompleteness appends c's block with the fallback's approximation and coverage.
func appendPatternCompleteness(b []byte, c pulsusdb.Completeness, cov patternCoverage) []byte {
	b = appendCompletenessMembers(b, c, -1)
	b = append(b, `,"approximation":"pattern_diff","pattern_coverage":{"list_cap":`...)
	b = strconv.AppendInt(b, logplan.PatternListCap, 10)
	b = append(b, `,"verify_cap":`...)
	b = strconv.AppendInt(b, logplan.NewVerify, 10)
	for _, m := range []struct {
		name string
		n    int
	}{{"candidates", cov.Candidates}, {"verified_new", cov.VerifiedNew}, {"verified_seen", cov.VerifiedSeen}, {"unverified", cov.Unverified}} {
		b = append(b, `,"`...)
		b = append(b, m.name...)
		b = append(b, `":`...)
		b = strconv.AppendInt(b, int64(m.n), 10)
	}
	b = append(b, `,"saturated":`...)
	b = strconv.AppendBool(b, cov.Saturated)
	return append(b, "}}"...)
}

// patternsWindow is the validated request: W, the baseline window B, if there is one, and the templates.
type patternsWindow struct {
	tenant    string
	from, to  int64
	lo, hi    int64 // B
	templates []string
	timeout   time.Duration
	baseline  string // "": none, and no statuses
	shared    bool
}

// readPatterns is steps 1–6 of the request order (plan #375 §4.1): the window, or false once the
// refusal is written.
func readPatterns(w http.ResponseWriter, r *http.Request, req *logPatternsRequest) (patternsWindow, bool) {
	tenant, e := tenantParam(r)
	if e == nil {
		e = readBody(w, r, req)
	}
	if e == nil {
		e = firstError(required("query", req.Query != nil), required("from", req.From != nil), required("to", req.To != nil),
			required("baseline", req.Baseline != nil || req.Templates == nil))
		if e == nil && req.Shared && req.Templates != nil {
			e = fieldError("/templates", "field.unexpected", "shared is for the kinds of line that the source lists, without templates")
		}
	}
	if e != nil {
		writeReqError(w, e)
		return patternsWindow{}, false
	}
	pw := patternsWindow{tenant: tenant, from: *req.From, to: *req.To, shared: req.Shared}
	timeout, te := timeoutOf(req.TimeoutMs)
	if e := firstError(rangeIf(pw.from < 0, "/from", "from must be at least 0"), toBeyond(pw.to),
		rangeIf(pw.from >= pw.to, "/to", "to must be after from"), te); e != nil {
		writeReqError(w, e)
		return patternsWindow{}, false
	}
	pw.timeout = timeout
	if pw.shared {
		s := stretch{pw.from, pw.to}.forAll()
		pw.from, pw.to = s.from, s.to
		if e := toBeyond(pw.to); e != nil {
			writeReqError(w, e)
			return patternsWindow{}, false
		}
	}
	if req.Baseline == nil {
		return pw, true
	}
	bl, ok := logplan.ParseBaseline(*req.Baseline)
	if !ok {
		writeReqError(w, fieldError("/baseline", "field.range", "baseline must be prev, 1d or 7d"))
		return patternsWindow{}, false
	}
	pw.baseline = *req.Baseline
	pw.lo, pw.hi = logplan.BaselineWindow(bl, pw.from, pw.to)
	if pw.lo < 0 {
		writeReqError(w, fieldError("/baseline", "field.range", "the baseline window starts before 1970"))
		return patternsWindow{}, false
	}
	if req.Templates != nil {
		ts := *req.Templates
		bad := len(ts) < 1 || len(ts) > logplan.MaxTemplates
		for _, t := range ts {
			bad = bad || len(t) > logplan.MaxTemplateBytes
		}
		if bad {
			writeReqError(w, fieldError("/templates", "patterns.templates", "templates must hold 1 to 200 strings of at most 512 bytes"))
			return patternsWindow{}, false
		}
		pw.templates = ts
	}
	return pw, true
}

// servePatterns is POST /api/dash/v1/query/logql/patterns (T26-042).
func (a *analysisRoutes) servePatterns(w http.ResponseWriter, r *http.Request) {
	q := a.q
	var req logPatternsRequest
	pw, ok := readPatterns(w, r, &req)
	if !ok {
		return
	}
	planned, e := q.logPlanFor(r.Context(), logplan.Inputs{Query: *req.Query, Vars: req.Vars, Kind: logplan.KindRange,
		StepMs: logplan.PatternStepMs(pw.from, pw.to), RangeMs: pw.to - pw.from, Filters: req.Filters})
	if e != nil {
		writeReqError(w, e)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), pw.timeout)
	defer cancel()
	tc, e := resolveTenant(ctx, q.d, pw.tenant)
	if e != nil {
		writeReqError(w, withLogPlanned(e, planned))
		return
	}
	selectorOnly := logplan.SelectorOnly(planned.Query, planned.Class)
	if !selectorOnly && pw.templates == nil {
		b := append(make([]byte, 0, 128+2*len(planned.Query)), `{"kind":"pipeline","planned":`...)
		b = appendLogPlanned(b, planned.Wire())
		writePatternsBody(w, append(b, '}'))
		return
	}
	sel, ok := logplan.FirstSelector(planned.Query, planned.Class)
	if !ok {
		writeReqError(w, withLogPlanned(fieldError("/query", "query.invalid",
			"the query has no closed stream selector to read the baseline patterns of"), planned))
		return
	}
	if q.d.PulsusDB == nil {
		q.failLogPlanned(w, r, &pulsusdb.Error{Kind: pulsusdb.KindConfig}, planned)
		return
	}
	pr := patternsRun{q: q, w: w, r: r, ctx: ctx, rc: dataRequestCtx(r, tc), tc: tc, planned: planned, pw: pw, sel: sel}
	switch {
	case !selectorOnly:
		pr.statuses()
	case pw.shared:
		a.sharedKinds(pr)
	default:
		pr.list()
	}
}

// writePatternsBody writes a 200 JSON body.
func writePatternsBody(w http.ResponseWriter, b []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b)
}

// patternsRun is one request's upstream work; the handler goroutine owns every result.
type patternsRun struct {
	q       *dataRoutes
	w       http.ResponseWriter
	r       *http.Request
	ctx     context.Context // the route deadline
	rc      *core.RequestCtx
	tc      core.TenantCtx
	planned logplan.Planned
	pw      patternsWindow
	sel     string // the first (selector-only: the only) closed selector
	turns   *turns // of a shared run: its reads take the places of T07-036
}

// read runs one read.
func (p *patternsRun) read(ctx context.Context, f func() error) error {
	if p.turns == nil {
		return f()
	}
	return p.turns.read(ctx, f)
}

func (p *patternsRun) ranged() [2]int64 { return [2]int64{p.pw.from, p.pw.to} }
func (p *patternsRun) before() [2]int64 { return [2]int64{p.pw.lo, p.pw.hi} }

// fetch runs the /patterns calls over windows in parallel, each writing its own slot; the first
// error cancels the others.
func (p *patternsRun) fetch(windows ...[2]int64) ([]*pulsusdb.PatternsResult, error) {
	out := make([]*pulsusdb.PatternsResult, len(windows))
	g, gctx := errgroup.WithContext(p.ctx)
	step := logplan.PatternStepMs(p.pw.from, p.pw.to)
	for i, win := range windows {
		g.Go(func() error {
			return p.read(gctx, func() (err error) {
				out[i], err = p.q.d.PulsusDB.LogPatterns(gctx, p.rc, pulsusdb.PatternsQuery{Query: p.sel, StartMs: win[0], EndMs: win[1], StepMs: step})
				return err
			})
		})
	}
	return out, g.Wait()
}

// candidatesOf are the indices of templates absent from the baseline (none when it is empty).
func candidatesOf(n int, template func(int) string, inB map[string]struct{}, baselineEmpty bool) []int {
	var out []int
	if baselineEmpty {
		return out
	}
	for i := range n {
		if _, ok := inB[template(i)]; !ok {
			out = append(out, i)
		}
	}
	return out
}

// list is the selector-only branch: W and, with a baseline, B, the diff, the verification; and the patterns body.
func (p *patternsRun) list() {
	windows := [][2]int64{p.ranged()}
	if p.pw.baseline != "" {
		windows = append(windows, p.before())
	}
	res, err := p.fetch(windows...)
	var j *kindsJudged
	var k *kindsCounted
	if err == nil {
		k = countKinds(res[0], p.pw.from, p.pw.to)
		if p.pw.baseline != "" {
			j, err = p.judge(k, res[1])
		}
	}
	if err != nil {
		p.q.failLogPlanned(p.w, p.r, err, p.planned)
		return
	}
	p.answer(k, j, nil)
}

// sharedKinds is list for all who ask in the same minute. What is new is looked up by itself, once somebody asks.
func (a *analysisRoutes) sharedKinds(p patternsRun) {
	fail := func(err error) { a.fail(p.w, p.r, err, p.planned) }
	if !p.rc.Scope.IsFullTenant() {
		fail(pulsusdb.NewError(pulsusdb.KindScopeDenied))
		return
	}
	// The run isn't this request's: it has its own context, and writes nothing.
	run := p
	run.w, run.r, run.turns = nil, nil, a.turns(p.rc)
	s := stretch{p.pw.from, p.pw.to}
	v, at, err := a.countedOnce(p.ctx, p.rc, s, "kinds", []string{p.sel}, func(ctx context.Context) (any, int, error) {
		run := run
		run.ctx = ctx
		res, err := run.fetch(run.ranged())
		if err != nil {
			return nil, 0, err
		}
		k := countKinds(res[0], s.from, s.to)
		return k, k.size(), nil
	})
	if err != nil {
		fail(err)
		return
	}
	k := v.(*kindsCounted)
	var j *kindsJudged
	if p.pw.baseline != "" {
		// Its statuses are of the rows of k, whose time is therefore in the key.
		v, _, err := a.countedOnce(p.ctx, p.rc, s, "new kinds", []string{p.sel, p.pw.baseline, strconv.FormatInt(at.UnixNano(), 10)}, func(ctx context.Context) (any, int, error) {
			run := run
			run.ctx = ctx
			res, err := run.fetch(run.before())
			if err != nil {
				return nil, 0, err
			}
			j, err := run.judge(k, res[0])
			return j, 1024 + len(k.rows), err
		})
		if err != nil {
			fail(err)
			return
		}
		j = v.(*kindsJudged)
	}
	p.answer(k, j, &at)
}

// countKinds makes the rows of W.
func countKinds(r *pulsusdb.PatternsResult, from, to int64) *kindsCounted {
	out := &kindsCounted{entries: r.Entries, merged: r.Completeness}
	out.rows, out.saturated = mergeRows(r.Patterns, from, to)
	return out
}

// judge diffs the rows against the baseline and verifies what it lacks.
func (p *patternsRun) judge(k *kindsCounted, br *pulsusdb.PatternsResult) (*kindsJudged, error) {
	out := &kindsJudged{statuses: make([]patternStatus, len(k.rows)), empty: br.Entries == 0, cut: br.Entries >= logplan.PatternListCap}
	cands := candidatesOf(len(k.rows), func(i int) string { return k.rows[i].template }, templateSet(br.Patterns), out.empty)
	tpls := make([]string, len(cands))
	for i, c := range cands {
		tpls[i] = k.rows[c].template
	}
	outcomes, counts, err := p.verify(p.sel, tpls, &out.cov)
	if err != nil {
		return nil, err
	}
	for i, c := range cands {
		out.statuses[c] = outcomes[i]
	}
	out.merged = append([]pulsusdb.Completeness{br.Completeness}, counts...)
	return out, nil
}

// answer writes the patterns body. j is nil without a baseline, at with nobody to share it.
func (p *patternsRun) answer(k *kindsCounted, j *kindsJudged, at *time.Time) {
	merged, cov, truncated := []pulsusdb.Completeness{k.merged}, patternCoverage{}, k.entries >= logplan.PatternListCap
	if j != nil {
		merged, cov, truncated = append(merged, j.merged...), j.cov, truncated || j.cut
	}
	cov.Saturated = k.saturated
	comp := p.completeness(merged, truncated, cov)

	b := make([]byte, 0, 1024+2*len(p.planned.Query)+len(k.rows)*(128+8*logplan.SparkBins))
	b = p.head(b, "patterns")
	b = append(b, `,"step_ms":`...)
	b = strconv.AppendInt(b, logplan.PatternStepMs(p.pw.from, p.pw.to), 10)
	if j != nil {
		b = append(b, `,"baseline_empty":`...)
		b = strconv.AppendBool(b, j.empty)
	}
	b = append(b, `,"truncated":`...)
	b = strconv.AppendBool(b, truncated)
	if at != nil {
		b = fmt.Appendf(b, `,"from":%d,"to":%d,"as_of":%d`, p.pw.from, p.pw.to, at.UnixMilli())
	}
	b = append(b, `,"patterns":[`...)
	for i := range k.rows {
		if i > 0 {
			b = append(b, ',')
		}
		b = appendPatternRow(b, &k.rows[i])
		if j != nil {
			b = append(b, `,"status":"`...)
			b = append(b, j.statuses[i].String()...)
			b = append(b, '"')
		}
		b = append(b, '}')
	}
	b = append(b, `],"completeness":`...)
	if j != nil {
		b = appendPatternCompleteness(b, comp, cov)
	} else {
		b = append(appendCompletenessMembers(b, comp, -1), '}')
	}
	p.done("patterns", len(k.rows), cov)
	writePatternsBody(p.w, append(b, '}'))
}

// statuses is the pipeline branch with templates: B over the first selector, the diff of the
// templates in request order, the verification over the whole planned text.
func (p *patternsRun) statuses() {
	res, err := p.fetch([2]int64{p.pw.lo, p.pw.hi})
	if err != nil {
		p.q.failLogPlanned(p.w, p.r, err, p.planned)
		return
	}
	br := res[0]
	baselineEmpty := br.Entries == 0
	ts := p.pw.templates
	cands := candidatesOf(len(ts), func(i int) string { return ts[i] }, templateSet(br.Patterns), baselineEmpty)
	tpls := make([]string, len(cands))
	for i, c := range cands {
		tpls[i] = ts[c]
	}
	var cov patternCoverage
	outcomes, counts, err := p.verify(p.planned.Query, tpls, &cov)
	if err != nil {
		p.q.failLogPlanned(p.w, p.r, err, p.planned)
		return
	}
	sts := make([]patternStatus, len(ts))
	for i, c := range cands {
		sts[c] = outcomes[i]
	}
	truncated := br.Entries >= logplan.PatternListCap
	comp := p.completeness(append([]pulsusdb.Completeness{br.Completeness}, counts...), truncated, cov)

	b := make([]byte, 0, 512+2*len(p.planned.Query)+16*len(sts))
	b = p.head(b, "statuses")
	b = appendDiffFlags(b, baselineEmpty, truncated)
	b = append(b, `,"statuses":[`...)
	for i, s := range sts {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(b, '"')
		b = append(b, s.String()...)
		b = append(b, '"')
	}
	b = append(b, `],"completeness":`...)
	b = appendPatternCompleteness(b, comp, cov)
	p.done("statuses", len(sts), cov)
	writePatternsBody(p.w, append(b, '}'))
}

// head appends {"kind":…,"planned":{…}.
func (p *patternsRun) head(b []byte, kind string) []byte {
	b = append(b, `{"kind":"`...)
	b = append(b, kind...)
	b = append(b, `","planned":`...)
	return appendLogPlanned(b, p.planned.Wire())
}

// completeness merges the calls' completeness, ORs the list cut in and adds the unverified warning.
func (p *patternsRun) completeness(cs []pulsusdb.Completeness, truncated bool, cov patternCoverage) pulsusdb.Completeness {
	c := mergeCompleteness(cs...)
	c.Truncated = c.Truncated || truncated
	if cov.Unverified > 0 {
		c.Warnings = append(c.Warnings, unverifiedWarning(cov.Unverified))
	}
	return c
}

// done logs the request at debug: never the query, templates or fragments.
func (p *patternsRun) done(kind string, rows int, cov patternCoverage) {
	p.q.d.Logger.DebugContext(p.r.Context(), "logql_patterns", "tenant", p.tc.Binding.Slug, "kind", kind, "rows", rows,
		"candidates", cov.Candidates, "verified_new", cov.VerifiedNew, "verified_seen", cov.VerifiedSeen,
		"unverified", cov.Unverified, "saturated", cov.Saturated, "request_id", p.rc.RequestID)
}

// verify is the status of each candidate template (T26-042): the first NewVerify with a fragment
// are counted over text over exactly B, at most countConcurrency at a time; a count that proves
// presence is seen, one that proves absence is new, and every other candidate is unverified. A
// count error never fails the request; the route deadline does. counts holds the completeness of each count that answered,
// in candidate order.
func (p *patternsRun) verify(text string, cands []string, cov *patternCoverage) ([]patternStatus, []pulsusdb.Completeness, error) {
	out := make([]patternStatus, len(cands))
	comps := make([]*pulsusdb.Completeness, len(cands))
	var g errgroup.Group
	g.SetLimit(countConcurrency)
	checked := 0
	for i, t := range cands {
		out[i] = statusUnverified
		frag, ok := logplan.FragmentOf(t)
		if !ok || checked >= logplan.NewVerify {
			continue
		}
		checked++
		qt := logplan.VerifyQuery(text, frag, p.pw.to-p.pw.from)
		if len(qt) > logplan.MaxSentBytes {
			continue
		}
		g.Go(func() error {
			_ = p.read(p.ctx, func() error { // without a place it stays unverified
				out[i], comps[i] = p.count(qt)
				return nil
			})
			return nil
		})
	}
	_ = g.Wait()
	if err := p.ctx.Err(); err != nil {
		return nil, nil, err
	}
	var counts []pulsusdb.Completeness
	cov.Candidates = len(cands)
	for i, s := range out {
		switch s {
		case statusNew:
			cov.VerifiedNew++
		case statusSeen:
			cov.VerifiedSeen++
		default:
			cov.Unverified++
		}
		if comps[i] != nil {
			counts = append(counts, *comps[i])
		}
	}
	return out, counts, nil
}

// count runs one verification count and judges its answer (T26-042): any finite value > 0 is
// seen; values all exactly 0 (or none) with a complete answer are new; else unverified. The
// completeness is nil when the count failed.
func (p *patternsRun) count(text string) (patternStatus, *pulsusdb.Completeness) {
	// At hi − 1 ns the range (at − (hi − lo), at] is exactly the baseline [lo, hi) at ns resolution.
	at := time.UnixMilli(p.pw.hi).Add(-time.Nanosecond)
	rs, err := p.q.d.PulsusDB.LogQuery(p.ctx, p.rc, pulsusdb.LogInstantQuery{Query: text, At: at})
	if err != nil {
		return statusUnverified, nil
	}
	defer func() { _ = rs.Close() }()
	positive, bad := false, false
	judge := func(v float64) {
		switch {
		case math.IsNaN(v) || math.IsInf(v, 0) || v < 0:
			bad = true
		case v > 0:
			positive = true
		}
	}
	if _, v, ok := rs.Scalar(); ok {
		judge(v)
	} else {
		for {
			s, err := rs.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return statusUnverified, nil
			}
			for j, v := range s.Values {
				if s.Present[j] {
					judge(v)
				}
			}
		}
	}
	c := rs.Completeness()
	switch {
	case positive:
		return statusSeen, &c
	case !bad && !c.Truncated && c.SkippedHistograms == 0 && len(c.Warnings) == 0:
		return statusNew, &c
	}
	return statusUnverified, &c
}

// mergeRows merges W's (template, level) series into one row per template, in PulsusDB's order
// (first position kept), the counts binned onto W and summed with saturation, and the level of the most lines.
func mergeRows(ps []pulsusdb.Pattern, from, to int64) (rows []patternRow, saturated bool) {
	rows = make([]patternRow, 0, len(ps))
	at := make(map[string]int, len(ps))
	levels := make([][pulsusdb.LevelCritical + 1]int64, 0, len(ps)) // the lines of each row by level, whatever its spellings
	for _, pt := range ps {
		i, ok := at[pt.Template]
		if !ok {
			i = len(rows)
			at[pt.Template] = i
			rows = append(rows, patternRow{template: strings.Clone(pt.Template)})
			levels = append(levels, [pulsusdb.LevelCritical + 1]int64{})
		}
		row := &rows[i]
		lines := &levels[i][pulsusdb.LevelOf([]pulsusdb.Label{{Name: "level", Value: pt.Level}})]
		for _, s := range pt.Samples {
			k := logplan.BinOf(s.Ms, from, to)
			var o1, o2 bool
			row.bins[k], o1 = satAdd(row.bins[k], s.Count)
			row.total, o2 = satAdd(row.total, s.Count)
			*lines, _ = satAdd(*lines, s.Count)
			saturated = saturated || o1 || o2
		}
	}
	for i, of := range levels {
		most := pulsusdb.LevelCritical // of equals the worst
		for l := range of {
			if x := pulsusdb.Level(len(of) - 1 - l); of[x] > of[most] { // #nosec G115 -- 0 to 6
				most = x
			}
		}
		rows[i].level = most.String()
	}
	return rows, saturated
}

// templateSet is the templates of a /patterns answer.
func templateSet(ps []pulsusdb.Pattern) map[string]struct{} {
	m := make(map[string]struct{}, len(ps))
	for _, p := range ps {
		m[p.Template] = struct{}{}
	}
	return m
}

// appendDiffFlags appends baseline_empty and truncated.
func appendDiffFlags(b []byte, baselineEmpty, truncated bool) []byte {
	b = append(b, `,"baseline_empty":`...)
	b = strconv.AppendBool(b, baselineEmpty)
	b = append(b, `,"truncated":`...)
	return strconv.AppendBool(b, truncated)
}

// appendPatternRow appends one LogqlPattern object, up to its status.
func appendPatternRow(b []byte, row *patternRow) []byte {
	b = append(b, `{"template":`...)
	b = appendString(b, row.template)
	b = append(b, `,"total":`...)
	b = strconv.AppendInt(b, row.total, 10)
	b = append(b, `,"bins":[`...)
	for i, v := range row.bins {
		if i > 0 {
			b = append(b, ',')
		}
		b = strconv.AppendInt(b, v, 10)
	}
	b = append(b, `],"level":"`...)
	b = append(b, row.level...)
	return append(b, '"')
}
