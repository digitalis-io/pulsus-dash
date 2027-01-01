package gateway

import (
	"cmp"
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
	afterBytes  = 1024
)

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
	What *string `json:"what"`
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
	step   int64 // of the window, in ms
	find   string
	only   []string
	after  *listPlace
	limit  int
	wait   bool
	uses   bool // may see what boards use
	unsure bool // whether they may couldn't be told
	narrow bool // by matchers, filters or a metric
}

// notYet refuses what the lists don't serve so far.
func notYet(pointer string) *reqError {
	return fieldError(pointer, "lists.not_yet", "this list isn't served yet: so far there are the metrics, with lang promql and what metrics")
}

// readList does first what both routes do. check has the route's own. False: the refusal is written, and nothing was read.
func (p *promReads) readList(w http.ResponseWriter, r *http.Request, dst any, req *listRequest, check func() *reqError) (*listAsk, bool) {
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
			check())
	}
	if e == nil && *req.Lang != "promql" {
		e = notYet("/lang")
	}
	if e == nil {
		e = out.read(p, r, req)
	}
	if e == nil {
		ms := req.Matchers
		if req.Metric != nil {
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
	out.window, out.step = stretch{*req.From, *req.To}.hours()
	out.promAsk = p.listAsking(rc, m, out.window)
	out.retry = req.Retry != nil && *req.Retry
	may, err := authz.Or(p.a.q.d.Authz).Holds(r.Context(), rc, core.PermBoardRead)
	out.uses, out.unsure = may && err == nil, err != nil
	return out, true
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
	if req.Query != nil {
		return fieldError("/query", "field.unexpected", "query is for logql and traceql")
	}
	if req.Page != nil {
		if e = rangeIf(*req.Page == "" || len(*req.Page) > pageBytes, "/page", "page must be 1 to 64 bytes"); e != nil {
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
		q.only = *req.Only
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
		if q.after = placeOf(*req.After); q.after == nil {
			return fieldError("/after", "field.range", "after must be the next of an answer")
		}
	}
	return nil
}

func (p *promReads) serveNames(w http.ResponseWriter, r *http.Request) {
	var req listNamesRequest
	q, ok := p.readList(w, r, &req, &req.listRequest, func() *reqError {
		if req.What == nil {
			return required("what", false)
		}
		e := rangeIf(*req.What != "metrics" && *req.What != "labels", "/what", "what must be metrics or labels")
		if e == nil && *req.What == "labels" {
			e = notYet("/what")
		}
		return e
	})
	if !ok {
		return
	}
	ctx, cancel := p.within(r)
	defer cancel()
	l, e, err := q.metrics(ctx)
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
	out := q.answer(l)
	p.a.done(r, "list_names", q.rc, "items", len(out.Items), "listed", out.Listed, "find", q.find != "", "only", len(q.only), "missing", len(out.Missing))
	answerJSON(w, out)
}

// serveValuesOf checks a request for values. They aren't served yet.
func (p *promReads) serveValuesOf(w http.ResponseWriter, r *http.Request) {
	var req listValuesRequest
	if _, ok := p.readList(w, r, &req, &req.listRequest, func() *reqError {
		if req.Of == nil {
			return nil
		}
		return firstError(required("of/name", req.Of.Name != nil), notYet(""))
	}); ok {
		writeReqError(w, notYet(""))
	}
}

// listPlace is the place of an entry in the order of its list, so that a page goes on behind it also in a list that was read anew:
// first what begins with the text that is looked for, then the most used, the largest, and by name.
type listPlace struct {
	At     int64  `json:"t,omitempty"` // ms: when the list was read
	Inside int    `json:"i,omitempty"` // 1: the text is inside the name
	Uses   int64  `json:"u,omitempty"`
	Series int64  `json:"s,omitempty"`
	Name   string `json:"n"`
}

func (p listPlace) compare(o listPlace) int {
	return cmp.Or(cmp.Compare(p.Inside, o.Inside), cmp.Compare(o.Uses, p.Uses), cmp.Compare(o.Series, p.Series), cmp.Compare(p.Name, o.Name))
}

func (p listPlace) text() *string {
	b, _ := json.Marshal(p) // numbers and a text
	s := base64.RawURLEncoding.EncodeToString(b)
	return &s
}

// placeOf reads a place; nil: it isn't one.
func placeOf(text string) *listPlace {
	b, err := base64.RawURLEncoding.DecodeString(text)
	if len(text) > afterBytes || err != nil {
		return nil
	}
	var p listPlace
	if json.Unmarshal(b, &p) != nil || p.Name == "" {
		return nil
	}
	return &p
}

func countOf(n int64, is api.ListCountIs) *api.ListCount { return &api.ListCount{N: n, Is: is} }

func textOr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
