package gateway

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// POST lists/names and lists/values (T07-041): lists of any size, page by page. A list says whether it is whole, what it is of, and
// each number whether it is exact; what the source couldn't give in time is missing and said, which is no error.

const (
	listPage    = 100
	listPageMax = 200
	listBytes   = 256 << 10 // of an answer
	onlyMost    = 20
	findFewest  = 3 // letters, where a list isn't whole
	pageBytes   = 64
	afterBytes  = 8 << 10
)

var listTypes = []string{"counter", "gauge", "histogram", "summary", "unknown"}

// listRequest is what both requests have in common.
type listRequest struct {
	Lang     *string              `json:"lang"`
	From     *int64               `json:"from"`
	To       *int64               `json:"to"`
	Metric   *string              `json:"metric"`
	Matchers []promplan.Matcher   `json:"matchers"`
	Query    *string              `json:"query"`
	Filters  []labelfilter.Filter `json:"filters"`
	Find     *string              `json:"find"`
	Only     *[]string            `json:"only"`
	After    *string              `json:"after"`
	Limit    *int                 `json:"limit"`
	Wait     *bool                `json:"wait"`
	Retry    *bool                `json:"retry"`
	Page     *string              `json:"page"`
}

type listNamesRequest struct {
	listRequest
	What  *string   `json:"what"`
	Types *[]string `json:"types"`
}

type listValuesRequest struct {
	listRequest
	Of *struct {
		Name   *string `json:"name"`
		Scope  *string `json:"scope"`
		Source *string `json:"source"`
	} `json:"of"`
}

// listAsk is a request for a list, checked.
type listAsk struct {
	*promAsk
	window stretch
	exact  stretch // the time as it was asked for
	step   int64   // of the window, in ms
	find   string
	only   []string
	types  []string // of metrics; nil: all
	after  *listCursor
	limit  int
	wait   bool
	metric string
	label  string // whose values; "": all of them
	page   string
	uses   bool // may see what boards use
	unsure bool // whether they may couldn't be told
	narrow bool // by matchers, filters or a metric
	logs   *logAsk
	traces *traceListAsk
}

// readList does first what both routes do. check has the route's own. False: the refusal is written, and nothing was read.
func (p *promReads) readList(w http.ResponseWriter, r *http.Request, dst any, req *listRequest, check func(q *listAsk) *reqError) (*listAsk, bool) {
	refuse := func(e *reqError) { writeReqError(w, e) }
	tenant, e := tenantParam(r)
	if e == nil {
		e = readBody(w, r, dst)
	}
	out := &listAsk{}
	var m *promplan.Matchers
	if e == nil {
		e = firstError(required("lang", req.Lang != nil), required("from", req.From != nil), required("to", req.To != nil))
	}
	if e == nil {
		e = firstError(rangeIf(!slices.Contains([]string{"promql", "logql", "traceql"}, *req.Lang), "/lang", "lang must be promql, logql or traceql"),
			rangeIf(*req.From < 0, "/from", "from must be at least 0"), toBeyond(*req.To), rangeIf(*req.From >= *req.To, "/to", "to must be after from"),
			check(out))
	}
	if e == nil {
		e = out.read(p, r, req)
	}
	if e == nil && out.logs != nil {
		m, e = p.readLogQuery(r, req, out)
	} else if e == nil && out.traces != nil {
		m, e = p.readTraceQuery(r, req, out)
	} else if e == nil {
		ms := req.Matchers
		if req.Metric != nil {
			out.metric = *req.Metric
			e = p.metricIn(r, "/metric", req.Metric)
			ms = append(slices.Clone(ms), promplan.Matcher{Label: nameLabel, Op: "=", Value: *req.Metric})
		}
		var pe *promplan.PlanError
		if e != nil {
		} else if m, pe = promplan.ReadMatchers(ms, req.Filters); pe != nil {
			e = planError(pe)
		} else {
			e = p.reserved(r, "matchers", m.Selector(nameLabel))
			out.narrow = len(ms)+len(req.Filters) > 0
		}
	}
	if e != nil {
		refuse(e)
		return nil, false
	}
	rc, ok := p.a.prepared(w, r, tenant, refuse)
	if !ok {
		return nil, false
	}
	s := stretch{*req.From, *req.To}
	out.exact = s
	if out.window, out.step = s.hours(); out.logs != nil || out.traces != nil { // what the redactor takes out is in what is kept
		rules, err := p.a.q.d.PulsusDB.RedactionKey(r.Context(), rc)
		if err != nil {
			refuse(p.a.q.failure(r.Context(), err))
			return nil, false
		}
		if out.traces != nil {
			out.window, out.traces.rules, out.traces.rc = s, rules, rc
		} else {
			out.window, out.step, out.logs.rules = s.onGrid(), s.grid().Milliseconds(), rules
		}
	}
	out.promAsk = &promAsk{rc: rc, m: m, p: p}
	out.promAsk = out.asked(out.window)
	out.retry = req.Retry != nil && *req.Retry
	may, err := authz.Or(p.a.q.d.Authz).Holds(r.Context(), rc, core.PermBoardRead)
	out.uses, out.unsure = may && err == nil, err != nil
	return out, true
}

// over is q for another window.
func (q *listAsk) over(w stretch) *listAsk {
	out := *q
	out.window, out.promAsk = w, q.asked(w)
	out.retry = q.retry
	return &out
}

func (q *listAsk) asked(w stretch) *promAsk {
	if q.logs != nil {
		return q.p.logAsking(q, w)
	}
	if q.traces != nil {
		return q.p.traceAsking(q, w)
	}
	return q.p.listAsking(q.rc, q.m, w)
}

// before is q for the hour before, or the day.
func (q *listAsk) before() *listAsk {
	return q.over(stretch{q.window.from - q.step, q.window.to - q.step})
}

// listAsking is asking for a list over whole hours. The last minute is left out of what is sent: the source would take the end of an
// hour for the hour that begins there.
func (p *promReads) listAsking(rc *core.RequestCtx, m *promplan.Matchers, w stretch) *promAsk {
	q := p.asking(rc, m, stretch{w.from, w.to - time.Minute.Milliseconds()})
	q.pre, q.paced = key(rc, "list", w.key()), true
	return q
}

// read checks what can be told from the request alone.
func (q *listAsk) read(p *promReads, r *http.Request, req *listRequest) (e *reqError) {
	if q.limit, e = intIn("limit", req.Limit, 1, listPageMax, listPage); e != nil {
		return e
	}
	q.wait = req.Wait == nil || *req.Wait
	if req.Query != nil && q.logs == nil && q.traces == nil {
		return fieldError("/query", "field.unexpected", "query is for logql and traceql")
	}
	if req.Page != nil {
		q.page = *req.Page
		if e = rangeIf(q.page == "" || len(q.page) > pageBytes, "/page", "page must be 1 to 64 bytes"); e != nil {
			return e
		}
	}
	if req.Find != nil {
		q.find = *req.Find
		if e = firstError(textIn("/find", q.find), rangeIf(!utf8.ValidString(q.find), "/find", "find must be valid UTF-8"), p.reserved(r, "find", q.find)); e != nil {
			return e
		}
	}
	if req.Only != nil {
		q.only, q.limit = *req.Only, onlyMost // all in one answer
		e = firstError(rangeIf(len(q.only) == 0 || len(q.only) > onlyMost, "/only", "only takes 1 to 20 names"),
			rangeIf(req.Find != nil || req.After != nil, "/only", "only doesn't go with find or after"))
		for i, n := range q.only {
			e = firstError(e, textIn("/only/"+strconv.Itoa(i), n), p.reserved(r, "only", n))
		}
		if e != nil {
			return e
		}
	}
	if req.After != nil {
		if q.after = cursorOf(*req.After); q.after == nil {
			return fieldError("/after", "field.range", "after must be the next of an answer")
		}
	}
	return nil
}

func (p *promReads) serveNames(w http.ResponseWriter, r *http.Request) {
	var req listNamesRequest
	q, ok := p.readList(w, r, &req, &req.listRequest, func(q *listAsk) *reqError {
		if req.What == nil {
			return required("what", false)
		}
		if *req.Lang == "traceql" {
			q.traces = &traceListAsk{}
			if req.Types != nil {
				return fieldError("/types", "field.unexpected", "only metrics have a type")
			}
			return req.ofTraces()
		}
		has := "metrics"
		if *req.Lang == "logql" {
			has, q.logs = "fields", &logAsk{fields: *req.What == "fields"}
		}
		if e := rangeIf(*req.What != has && *req.What != "labels", "/what", "what must be labels, metrics (promql) or fields (logql)"); e != nil || req.Types == nil {
			return e
		}
		if *req.What != "metrics" {
			return fieldError("/types", "field.unexpected", "only metrics have a type")
		}
		e := rangeIf(len(*req.Types) == 0 || len(*req.Types) > len(listTypes), "/types", "types takes 1 to 5 types")
		for i, x := range *req.Types {
			e = firstError(e, rangeIf(!slices.Contains(listTypes, x), "/types/"+strconv.Itoa(i), "a type is counter, gauge, histogram, summary or unknown"))
		}
		return e
	})
	if !ok {
		return
	}
	if q.traces != nil {
		p.a.serveTraceNames(w, r, q)
		return
	}
	if req.Types != nil {
		q.types = *req.Types
	}
	ctx, cancel := p.within(r)
	defer cancel()
	var out api.ListNamesResponse
	var e *reqError
	var err error
	if *req.What != "metrics" {
		var l *rowList
		if l, err = q.labels(ctx); err == nil {
			out = q.labelsAnswer(l)
		}
	} else {
		var l *metricList
		if l, e, err = q.metrics(ctx); e == nil && err == nil {
			out = q.answer(l)
		}
	}
	if e != nil {
		writeReqError(w, e)
		return
	}
	if err != nil {
		p.a.refuse(w, r, err)
		return
	}
	if r.Context().Err() != nil {
		return
	}
	p.a.done(r, "list_names", q.rc, "what", *req.What, "items", len(out.Items), "listed", out.Listed, "find", q.find != "", "only", len(q.only), "missing", len(out.Missing))
	answerJSON(w, out)
}

func (p *promReads) serveValuesOf(w http.ResponseWriter, r *http.Request) {
	var req listValuesRequest
	q, ok := p.readList(w, r, &req, &req.listRequest, func(q *listAsk) *reqError {
		if *req.Lang == "traceql" {
			return req.ofTraces(p, r, q)
		}
		if req.Of == nil {
			return required("of", req.Find != nil && req.Only == nil && *req.Lang != "logql")
		}
		if req.Of.Name == nil {
			return required("of/name", false)
		}
		q.label = *req.Of.Name
		unexpected := func(pointer string, v *string) *reqError {
			if v == nil {
				return nil
			}
			return fieldError(pointer, "field.unexpected", "the labels of metrics have no scope and no source")
		}
		e := firstError(textIn("/of/name", q.label), rangeIf(q.label == nameLabel, "/of/name", "the names of metrics are a list of their own, lists/names"),
			p.reserved(r, "of/name", q.label), unexpected("/of/scope", req.Of.Scope))
		if *req.Lang != "logql" {
			return firstError(e, unexpected("/of/source", req.Of.Source))
		}
		if e = firstError(e, required("of/source", req.Of.Source != nil)); e == nil {
			q.logs = &logAsk{source: pulsusdb.FieldSource(*req.Of.Source)}
			e = rangeIf(!api.LogFieldSource(q.logs.source).Valid(), "/of/source", "source must be label, metadata, query or line")
		}
		return e
	})
	if !ok {
		return
	}
	within := p.a.within
	if q.find != "" {
		within = p.lists.wait + p.a.wait + p.lists.find + time.Second
	}
	ctx, cancel := context.WithTimeout(r.Context(), within)
	defer cancel()
	if q.traces != nil {
		p.a.serveTraceValues(ctx, w, r, q)
		return
	}
	l, e, err := q.values(ctx)
	if e != nil {
		writeReqError(w, e)
		return
	}
	if err != nil {
		p.a.refuse(w, r, err)
		return
	}
	if r.Context().Err() != nil {
		return
	}
	out := q.valuesAnswer(l)
	p.a.done(r, "list_values", q.rc, "items", len(out.Items), "listed", out.Listed, "find", q.find != "", "only", len(q.only), "all", q.label == "", "missing", len(out.Missing))
	answerJSON(w, out)
}

// listPlace is the place of an entry in the order of its list: first what begins with the text that is looked for, then the most used,
// the largest, and by name.
type listPlace struct {
	Inside int    `json:"i,omitempty"` // 1: the text is inside the name
	Uses   int64  `json:"u,omitempty"`
	Series int64  `json:"s,omitempty"`
	Name   string `json:"n"`
}

func (p listPlace) compare(o listPlace) int {
	return cmp.Or(cmp.Compare(p.Inside, o.Inside), cmp.Compare(o.Uses, p.Uses), cmp.Compare(o.Series, p.Series), cmp.Compare(p.Name, o.Name))
}

// listCursor is the last entry of a page, and the name of its list, which is made from all its entries. Where that list is kept the next page is
// of it, whatever was read anew meanwhile. Elsewhere, as at another server, it goes on behind the place of the entry.
type listCursor struct {
	List string `json:"l"`
	listPlace
	Left bool `json:"o,omitempty"` // of a search through all labels, in which Name is the last label: something was left out before
}

// cursorWire is a cursor as it is sent: bytes, so that no sign of a long name takes six.
type cursorWire struct {
	listCursor
	Name []byte `json:"n"`
}

func (c listCursor) text() *string {
	b, _ := json.Marshal(cursorWire{c, append([]byte{}, c.Name...)}) // numbers and texts
	s := base64.RawURLEncoding.EncodeToString(b)
	return &s
}

// cursorOf reads a cursor; nil: it isn't one.
func cursorOf(text string) *listCursor {
	b, err := base64.RawURLEncoding.DecodeString(text)
	var c cursorWire
	if len(text) > afterBytes || err != nil || json.Unmarshal(b, &c) != nil || c.List == "" || len(c.Name) == 0 {
		return nil
	}
	c.listCursor.Name = string(c.Name)
	return &c.listCursor
}

// changed is true when the page before was of another list than this one.
func (q *listAsk) changed(list string) *bool {
	if q.after == nil || q.after.List == list {
		return nil
	}
	yes := true
	return &yes
}

// pageOf is the page of items that q asks for, which are in the order of their places, of the list with this name, and where the next one goes on.
func pageOf[T, W any](q *listAsk, list string, items []T, placed func(T) listPlace, wire func(T) W) (out []W, next *string) {
	out = []W{}
	place := func(x T) listPlace {
		p := placed(x)
		if q.find != "" {
			p.Inside = insideOf(p.Name, q.find)
		}
		return p
	}
	from := 0
	if q.after != nil {
		from, _ = slices.BinarySearchFunc(items, q.after.listPlace, func(x T, p listPlace) int {
			return cmp.Or(place(x).compare(p), -1) // behind it
		})
	}
	size := 0
	for i := from; i < len(items); i++ {
		x := wire(items[i])
		b, _ := json.Marshal(x) // texts and numbers
		if size += len(b) + 1; len(out) == q.limit || size > listBytes && len(out) > 0 {
			return out, listCursor{List: list, listPlace: place(items[i-1])}.text()
		}
		out = append(out, x)
	}
	return out, nil
}

func countOf(n int64, is api.ListCountIs) *api.ListCount { return &api.ListCount{N: n, Is: is} }

func textOr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
