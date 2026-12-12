package gateway

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strconv"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The rule filter options route (plan #529 §3.4): GET /alerting/rule-filter-options, the boards,
// teams or folders of the rules the caller can read, in keyset pages of at most 50. Hand-written
// like the other rule routes; described in api/openapi.yaml and excluded from server generation.
const (
	ruleOptionsRoute = "/api/dash/v1/alerting/rule-filter-options"
	// ruleOptionsCursorMax bounds an encoded cursor: a sort key and a value of at most 200
	// characters each, as JSON in base64url.
	ruleOptionsCursorMax = 2048
)

type (
	ruleOptionJSON struct {
		Value  string `json:"value"`
		Label  string `json:"label"`
		Detail string `json:"detail,omitempty"`
	}
	ruleOptionsJSON struct {
		Items []ruleOptionJSON `json:"items"`
		Next  *string          `json:"next,omitempty"`
	}
	// ruleOptionCursorJSON is a cursor's JSON before base64url: the last option's sort key and
	// value.
	ruleOptionCursorJSON struct {
		S string `json:"s"`
		V string `json:"v"`
	}
)

// encodeOptionCursor is the unpadded base64url of {"s": sort, "v": value}.
func encodeOptionCursor(c core.RuleOptionCursor) string {
	b, _ := json.Marshal(ruleOptionCursorJSON{S: c.Sort, V: c.Value}) //nolint:errchkjson // two strings always marshal
	return base64.RawURLEncoding.EncodeToString(b)
}

// decodeOptionCursor reads a cursor encodeOptionCursor wrote: valid UTF-8 strings, a non-empty
// value.
func decodeOptionCursor(s string) (*core.RuleOptionCursor, bool) {
	if len(s) > ruleOptionsCursorMax {
		return nil, false
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, false
	}
	var c ruleOptionCursorJSON
	if err := json.Unmarshal(b, &c); err != nil || c.V == "" || !utf8.ValidString(c.S) || !utf8.ValidString(c.V) {
		return nil, false
	}
	return &core.RuleOptionCursor{Sort: c.S, Value: c.V}, true
}

// ruleOptionsParams validates field, q, limit and cursor in that order; the first failure is
// returned, with one field (rules.options.<name>.invalid).
func ruleOptionsParams(r *http.Request) (core.RuleOptionsQuery, *reqError) {
	q := r.URL.Query()
	var out core.RuleOptionsQuery
	fail := func(name string) (core.RuleOptionsQuery, *reqError) {
		return core.RuleOptionsQuery{}, fieldError("/"+name, "rules.options."+name+".invalid", msgInvalidRequest)
	}
	s, _, ok := single(q, "field")
	switch f := core.RuleOptionField(s); {
	case ok && (f == core.RuleOptionBoard || f == core.RuleOptionTeam || f == core.RuleOptionFolder):
		out.Field = f
	default:
		return fail("field")
	}
	if s, has, ok := single(q, "q"); has {
		if !ok || !validSearch(s) {
			return fail("q")
		}
		out.Q = s
	}
	out.Limit = core.RuleOptionsMax
	if s, has, ok := single(q, "limit"); has {
		n, err := strconv.Atoi(s)
		if !ok || !rulesLimitPattern.MatchString(s) || err != nil || n < 1 || n > core.RuleOptionsMax {
			return fail("limit")
		}
		out.Limit = n
	}
	if s, has, ok := single(q, "cursor"); has {
		c, valid := decodeOptionCursor(s)
		if !ok || !valid {
			return fail("cursor")
		}
		out.After = c
	}
	return out, nil
}

// options answers GET /alerting/rule-filter-options (alert.rule.read): 400 before anything is read,
// then the page over the caller's readable rules, all under one core.RuleOptionsDeadline; errors
// as the list's (a passed deadline is 503 with no items).
func (a *ruleRoutes) options(w http.ResponseWriter, r *http.Request) {
	q, e := ruleOptionsParams(r)
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	// One deadline over the whole request (review r2): the readable set, then the service's
	// transaction, pages and checks, which run under this ctx.
	ctx, cancel := context.WithTimeout(r.Context(), core.RuleOptionsDeadline)
	defer cancel()
	set, err := readable(ctx, a.d)
	if err == nil {
		q.Readable = set
		var items []core.RuleOption
		var next *core.RuleOptionCursor
		if items, next, err = a.d.AlertRules.RuleFilterOptions(ctx, ruleRC(ctx), q); err == nil {
			writeOptions(w, items, next)
			return
		}
	}
	a.fail(ctx, w, "options", err, nil)
}

// writeOptions writes a 200 page of options: value, label and detail; next when set.
func writeOptions(w http.ResponseWriter, items []core.RuleOption, next *core.RuleOptionCursor) {
	out := ruleOptionsJSON{Items: make([]ruleOptionJSON, 0, len(items))}
	for _, o := range items {
		out.Items = append(out.Items, ruleOptionJSON{Value: o.Value, Label: o.Label, Detail: o.Detail})
	}
	if next != nil {
		c := encodeOptionCursor(*next)
		out.Next = &c
	}
	writeJSON(w, http.StatusOK, out)
}
