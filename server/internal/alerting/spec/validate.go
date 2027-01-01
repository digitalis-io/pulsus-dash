package spec

import (
	"math"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// The rules pass's limits and patterns (plan #524 §3.2, T16 §5.3).
const (
	maxTitleRunes    = 200
	maxQueries       = 4
	maxQueryBytes    = 16384
	maxRateBytes     = 64
	minIntervalSecs  = 30
	maxLabels        = 32
	maxLabelBytes    = 1024
	maxAnnotations   = 16
	maxAnnotationLen = 16384
	maxVars          = 32
	maxVarValues     = 200
	maxVarValueRunes = 200 // as a board's text and values (spec.maxVariableValueRunes)
	maxFilters       = 20
	maxFanOutValues  = 200
	maxLinks         = 8
	maxLinkRefs      = 4
)

var (
	uidPattern       = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
	intervalPattern  = regexp.MustCompile(`^[1-9][0-9]{0,4}[smh]$`)
	durationPattern  = regexp.MustCompile(`^(0|[1-9][0-9]{0,4}[smh])$`)
	overPattern      = regexp.MustCompile(`^[1-9][0-9]{0,4}[smhd]$`)
	labelPattern     = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	varNamePattern   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	queryHashPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

	queryRefs        = []string{"A", "B", "C", "D"}
	kinds            = []string{"threshold", "sloBurn", "entityTemplate", "anomaly", "absence", "journey", "composite"}
	unsupportedKinds = []string{"entityTemplate", "anomaly", "journey", "composite"}
	conditionTypes   = []string{"threshold", "range", "change", "noData", "anomaly", "sloBurn"}
	severities       = []string{"SEV1", "SEV2", "SEV3", "SEV4"}
	noDataModes      = []string{NoDataIgnore, NoDataAlert}
	errorModes       = []string{"alert", "ignore", "keepLast", "ok"}
	// conditionOps are the ops each supported condition type takes (noData takes none).
	conditionOps = map[string][]string{"threshold": {"above", "below"}, "range": {"inside", "outside"},
		"change": {"increase", "decrease"}, "noData": nil, "sloBurn": nil}
	// conditionFields are the value fields each supported condition type requires; any other value
	// field is unexpected.
	conditionFields = map[string][]string{"threshold": {"value"}, "range": {"low", "high"},
		"change": {"by", "byMode", "over"}, "noData": {"over"}, "sloBurn": {"objective", "windows"}}
	// valueFields are the condition's value fields, in the order their problems are reported.
	valueFields = []string{"value", "low", "high", "by", "byMode", "over", "minScore", "objective", "windows"}
	// kindConditions are the condition types each supported kind takes.
	kindConditions = map[string][]string{"threshold": {"threshold", "range", "change"}, "absence": {"noData"},
		"sloBurn": {"sloBurn"}}
)

// Kinds are the values of AlertRuleSpec.kind, in the schema's order (the rule list's kind
// filter, #529).
func Kinds() []string { return slices.Clone(kinds) }

// Severities are the values of AlertRuleSpec.severity (the rule list's severity filter, #529).
func Severities() []string { return slices.Clone(severities) }

// validator collects the rules pass's problems, at most 50.
type validator struct{ fields []FieldError }

func (v *validator) add(pointer, key string) {
	if len(v.fields) < maxFieldErrors {
		v.fields = append(v.fields, FieldError{Pointer: pointer, MessageKey: "rule." + key})
	}
}

// validate is the rules pass over a rule whose shape is clean, in the order of plan #524 §3.2:
// title, ownerTeam, tenant, kind, queries, condition, interval, for, keepFiringFor, severity,
// noData, error, labels, annotations, vars, varAll, filters, fanOut, sloRef, links; lists by
// index, maps by byte-sorted key.
func validate(r *Rule) []FieldError {
	v := &validator{}
	if !validTitle(r.Title) {
		v.add("/title", "title.invalid")
	}
	if !uidPattern.MatchString(r.OwnerTeam) {
		v.add("/ownerTeam", "ownerTeam.invalid")
	}
	if r.Tenant != nil && !uidPattern.MatchString(*r.Tenant) {
		v.add("/tenant", "tenant.invalid")
	}
	switch {
	case !slices.Contains(kinds, r.Kind):
		v.add("/kind", "kind.invalid")
	case slices.Contains(unsupportedKinds, r.Kind):
		v.add("/kind", "kind.unsupported")
	}
	v.queries(r.Queries)
	v.condition(r)
	switch {
	case !intervalPattern.MatchString(r.Interval):
		v.add("/interval", "interval.invalid")
	case seconds(r.Interval) < minIntervalSecs:
		v.add("/interval", "interval.min")
	}
	if !durationPattern.MatchString(r.For) {
		v.add("/for", "for.invalid")
	}
	if r.KeepFiringFor != nil && !durationPattern.MatchString(*r.KeepFiringFor) {
		v.add("/keepFiringFor", "keepFiringFor.invalid")
	}
	if !slices.Contains(severities, r.Severity) {
		v.add("/severity", "severity.invalid")
	}
	if r.NoData != nil && !slices.Contains(noDataModes, *r.NoData) {
		v.add("/noData", "noData.invalid")
	}
	if r.Error != nil && !slices.Contains(errorModes, *r.Error) {
		v.add("/error", "error.invalid")
	}
	v.stringMap("labels", r.Labels, maxLabels, maxLabelBytes)
	v.stringMap("annotations", r.Annotations, maxAnnotations, maxAnnotationLen)
	v.vars(r.Vars)
	v.varAll(r)
	if len(r.Filters) > maxFilters {
		v.add("/filters", "filters.count")
	}
	for i, f := range r.Filters {
		if !labelPattern.MatchString(f.Label) {
			v.add("/filters/"+strconv.Itoa(i)+"/label", "filters.label.invalid")
		}
	}
	v.fanOut(r)
	if r.SloRef != nil {
		v.add("/sloRef", "sloRef.unsupported")
	}
	v.links(r)
	return v.fields
}

// validTitle is 1 to 200 code points with no Cc (U+0000–001F, U+007F–009F).
func validTitle(s string) bool {
	n := utf8.RuneCountInString(s)
	return n >= 1 && n <= maxTitleRunes && !hasCc(s)
}

func hasCc(s string) bool {
	for _, r := range s {
		if r <= 0x1f || (r >= 0x7f && r <= 0x9f) {
			return true
		}
	}
	return false
}

// blank is a text of JSON white space only (space, tab, LF, CR), or empty.
func blank(s string) bool { return strings.Trim(s, " \t\n\r") == "" }

// seconds is a duration of the interval pattern in seconds.
func seconds(d string) int64 {
	n, _ := strconv.ParseInt(d[:len(d)-1], 10, 64)
	switch d[len(d)-1] {
	case 'm':
		return n * 60
	case 'h':
		return n * 3600
	case 'd':
		return n * 86400
	}
	return n
}

func refOf(qs []Query, ref string) (Query, bool) {
	for _, q := range qs {
		if q.Ref == ref {
			return q, true
		}
	}
	return Query{}, false
}

func isData(lang string) bool { return lang == "promql" || lang == "logql" }

func (v *validator) queries(qs []Query) {
	if len(qs) == 0 || len(qs) > maxQueries {
		v.add("/queries", "queries.count")
	}
	dataLang := ""
	allExpr := len(qs) > 0
	for _, q := range qs {
		if isData(q.Lang) && dataLang == "" {
			dataLang = q.Lang
		}
		if q.Lang != "expression" {
			allExpr = false
		}
	}
	if allExpr {
		v.add("/queries", "queries.data.none")
	}
	for i, q := range qs {
		p := "/queries/" + strconv.Itoa(i)
		switch {
		case !slices.Contains(queryRefs, q.Ref):
			v.add(p+"/ref", "queries.ref.invalid")
		case slices.ContainsFunc(qs[:i], func(o Query) bool { return o.Ref == q.Ref }):
			v.add(p+"/ref", "queries.ref.duplicate")
		}
		switch {
		case !isData(q.Lang) && q.Lang != "expression":
			v.add(p+"/lang", "queries.lang.invalid")
		case isData(q.Lang) && q.Lang != dataLang:
			v.add(p+"/lang", "queries.lang.mixed")
		}
		switch {
		case blank(q.Text):
			v.add(p+"/text", "queries.text.empty")
		case len(q.Text) > maxQueryBytes:
			v.add(p+"/text", "queries.text.tooLong")
		case q.Lang == "expression":
			if key := expressionProblem(qs, q.Text); key != "" {
				v.add(p+"/text", key)
			}
		}
		if q.Rate != nil && len(*q.Rate) > maxRateBytes {
			v.add(p+"/rate", "queries.rate.invalid")
		}
	}
}

// expressionProblem is the first refusal of an expression (T07 §4.14 v1): a ref it names that is
// not in qs, or that is an expression; or no ref at all.
func expressionProblem(qs []Query, text string) string {
	named := alertlinks.ReferencedRefs(text)
	if len(named) == 0 {
		return "queries.expression.none"
	}
	for _, ref := range named {
		q, ok := refOf(qs, ref)
		if !ok {
			return "queries.expression.ref.unknown"
		}
		if q.Lang == "expression" {
			return "queries.expression.chained"
		}
	}
	return ""
}

func (v *validator) condition(r *Rule) {
	c := r.Condition
	supported := false
	switch {
	case !slices.Contains(conditionTypes, c.Type):
		v.add("/condition/type", "condition.type.invalid")
	case c.Type == "anomaly":
		v.add("/condition/type", "condition.type.unsupported")
	default:
		supported = true
		if allowed, ok := kindConditions[r.Kind]; ok && !slices.Contains(allowed, c.Type) {
			v.add("/condition/type", "condition.kind.mismatch")
		}
	}
	if c.Ref == nil {
		v.add("/condition/ref", "condition.ref.required")
	} else if _, ok := refOf(r.Queries, *c.Ref); !ok {
		v.add("/condition/ref", "condition.ref.unknown")
	}
	if !supported {
		return
	}
	ops := conditionOps[c.Type]
	if (c.Op == nil) != (len(ops) == 0) || (c.Op != nil && !slices.Contains(ops, *c.Op)) {
		v.add("/condition/op", "condition.op.invalid")
	}
	present := map[string]bool{"value": c.Value != nil, "low": c.Low != nil, "high": c.High != nil, "by": c.By != nil,
		"byMode": c.ByMode != nil, "over": c.Over != nil, "minScore": c.MinScore != nil, "objective": c.Objective != nil,
		"windows": c.Windows != nil}
	need := conditionFields[c.Type]
	for _, f := range valueFields {
		switch {
		case slices.Contains(need, f) && !present[f]:
			v.add("/condition/"+f, "condition."+f+".required")
		case !slices.Contains(need, f) && present[f]:
			v.add("/condition/"+f, "condition."+f+".unexpected")
		}
	}
	if c.Type == "range" && c.Low != nil && c.High != nil && *c.Low >= *c.High {
		v.add("/condition/high", "condition.range.order")
	}
	if c.Type == "change" && c.By != nil && *c.By <= 0 {
		v.add("/condition/by", "condition.by.invalid")
	}
	if c.Type == "change" && c.ByMode != nil && *c.ByMode != "absolute" && *c.ByMode != "percent" {
		v.add("/condition/byMode", "condition.byMode.invalid")
	}
	if slices.Contains(need, "over") && c.Over != nil && !overPattern.MatchString(*c.Over) {
		v.add("/condition/over", "condition.over.invalid")
	}
	if c.Type == "sloBurn" {
		v.burn(r)
	}
}

// The SLO burn limits (#684 §3.1, T16-041).
const (
	maxObjective    = 99.9999 // per cent: a budget of 100 units of 10⁻⁸
	maxBurnWindows  = 4
	maxWindowPoints = 10_000 // ticks of the rule's interval in a long window
	minBurnFactor   = 0.001
	maxBurnFactor   = 1000
	// maxBurnProduct bounds factorQ × budgetQ: a ratio of 1 must be able to burn faster than the
	// factor, and the core's integer comparison stays below 2⁵³.
	maxBurnProduct = 100_000_000_000
)

// BurnBudgetQ is an objective's error budget in units of 10⁻⁸: 100 000 000 − round(objective ×
// 10⁶) (T16-041). round is half away from zero, as math.Round and JS Math.round agree on it for
// non-negative values.
func BurnBudgetQ(objective float64) int64 {
	return 100_000_000 - int64(math.Round(objective*1e6))
}

// BurnFactorQ is a factor in thousandths: round(factor × 1000).
func BurnFactorQ(factor float64) int64 { return int64(math.Round(factor * 1000)) }

// burn is the rules pass's SLO burn checks, after the condition's field checks (#684 §3.1): the
// objective's range, the number of pairs, then each pair's long, short, order, grid, points,
// factor range and reachability, and a repeated pair.
func (v *validator) burn(r *Rule) {
	c := r.Condition
	objOK := c.Objective != nil && *c.Objective > 0 && *c.Objective <= maxObjective
	if c.Objective != nil && !objOK {
		v.add("/condition/objective", "condition.objective.range")
	}
	if c.Windows == nil {
		return
	}
	if len(c.Windows) == 0 || len(c.Windows) > maxBurnWindows {
		v.add("/condition/windows", "condition.windows.count")
	}
	iv := int64(0)
	if intervalPattern.MatchString(r.Interval) && seconds(r.Interval) >= minIntervalSecs {
		iv = seconds(r.Interval)
	}
	for i, w := range c.Windows {
		p := "/condition/windows/" + strconv.Itoa(i)
		longOK, shortOK := overPattern.MatchString(w.Long), overPattern.MatchString(w.Short)
		if !longOK {
			v.add(p+"/long", "condition.windows.long.invalid")
		}
		if !shortOK {
			v.add(p+"/short", "condition.windows.short.invalid")
		}
		if longOK && shortOK && seconds(w.Short) >= seconds(w.Long) {
			v.add(p+"/short", "condition.windows.order")
		}
		if iv > 0 && longOK {
			switch {
			case seconds(w.Long)%iv != 0:
				v.add(p+"/long", "condition.windows.grid")
			case seconds(w.Long)/iv > maxWindowPoints:
				v.add(p+"/long", "condition.windows.points")
			}
		}
		if iv > 0 && shortOK && seconds(w.Short)%iv != 0 {
			v.add(p+"/short", "condition.windows.grid")
		}
		switch {
		case !(w.Factor >= minBurnFactor && w.Factor <= maxBurnFactor):
			v.add(p+"/factor", "condition.windows.factor.range")
		case objOK && BurnFactorQ(w.Factor)*BurnBudgetQ(*c.Objective) >= maxBurnProduct:
			v.add(p+"/factor", "condition.windows.factor.unreachable")
		}
		if slices.ContainsFunc(c.Windows[:i], func(o BurnWindowSpec) bool { return sameWindow(o, w) }) {
			v.add(p, "condition.windows.duplicate")
		}
	}
}

// sameWindow is two pairs of the same long and short windows: by duration when both read, else
// by text.
func sameWindow(a, b BurnWindowSpec) bool {
	if overPattern.MatchString(a.Long) && overPattern.MatchString(a.Short) &&
		overPattern.MatchString(b.Long) && overPattern.MatchString(b.Short) {
		return seconds(a.Long) == seconds(b.Long) && seconds(a.Short) == seconds(b.Short)
	}
	return a.Long == b.Long && a.Short == b.Short
}

// sortedKeys are m's keys in byte order.
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func (v *validator) stringMap(name string, m map[string]string, maxN, maxBytes int) {
	if len(m) > maxN {
		v.add("/"+name, name+".count")
	}
	for _, k := range sortedKeys(m) {
		p := "/" + name + "/" + escapePointer(k)
		if !labelPattern.MatchString(k) {
			v.add(p, name+".key.invalid")
		}
		if len(m[k]) > maxBytes {
			v.add(p, name+".value.tooLong")
		}
	}
}

func (v *validator) vars(m map[string][]string) {
	if len(m) > maxVars {
		v.add("/vars", "vars.count")
	}
	for _, k := range sortedKeys(m) {
		p := "/vars/" + escapePointer(k)
		if !varNamePattern.MatchString(k) {
			v.add(p, "vars.name.invalid")
		}
		if len(m[k]) > maxVarValues {
			v.add(p, "vars.values.count")
		}
		for j, val := range m[k] {
			if utf8.RuneCountInString(val) > maxVarValueRunes {
				v.add(p+"/"+strconv.Itoa(j), "vars.value.tooLong")
			}
		}
		// The planners refuse a longer list, at each evaluation.
		if vars.SelectionBytes(m[k]) > vars.MaxSelectionBytes {
			v.add(p, "vars.values.tooLong")
		}
	}
}

// validAllValue is an All marker's regex: 1 to 4096 bytes (a board variable's allValue,
// vars.MaxValueBytes), no U+0000 (the shape pass refuses one first).
func validAllValue(s string) bool {
	return len(s) >= 1 && len(s) <= vars.MaxValueBytes && strings.IndexByte(s, 0) < 0
}

// varAll is the All markers (T16 §5.3): each names a variable of vars whose list is [], and holds
// a valid regex.
func (v *validator) varAll(r *Rule) {
	for _, k := range sortedKeys(r.VarAll) {
		p := "/varAll/" + escapePointer(k)
		list, ok := r.Vars[k]
		if !ok {
			v.add(p, "varAll.unknown")
		}
		if !validAllValue(r.VarAll[k]) {
			v.add(p, "varAll.invalid")
		}
		if ok && len(list) > 0 {
			v.add(p, "varAll.values")
		}
	}
}

// VarUses is the uses of variable name in a data query, by its language's scanner (none in an
// expression); the re-sync's unbound-variable check uses it too (#579).
func VarUses(q Query, name string) []vars.Use {
	switch q.Lang {
	case "promql":
		return prom.VarUses(q.Text, name)
	case "logql":
		return logs.VarUses(q.Text, name)
	}
	return nil
}

func (v *validator) fanOut(r *Rule) {
	f := r.FanOut
	if f == nil {
		return
	}
	switch {
	case !varNamePattern.MatchString(f.Variable):
		v.add("/fanOut/variable", "fanout.variable.invalid")
	default:
		if _, ok := r.Vars[f.Variable]; !ok {
			v.add("/fanOut/variable", "fanout.variable.unknown")
		}
	}
	if !labelPattern.MatchString(f.Label) {
		v.add("/fanOut/label", "fanout.label.invalid")
	}
	if f.AllValue != nil && !validAllValue(*f.AllValue) {
		v.add("/fanOut/allValue", "fanout.allValue.invalid")
	}
	// Over All the values are []; else 1 to 200 literal values.
	if (f.AllValue != nil && len(f.Values) != 0) || (f.AllValue == nil && (len(f.Values) == 0 || len(f.Values) > maxFanOutValues)) {
		v.add("/fanOut/values", "fanout.values.count")
	}
	// T16-034: the fan-out variable is the whole value of a positive selector matcher in every
	// data query, so one query covers every value.
	if varNamePattern.MatchString(f.Variable) {
		for i, q := range r.Queries {
			if slices.ContainsFunc(VarUses(q, f.Variable), func(u vars.Use) bool { return !u.Whole }) {
				v.add("/queries/"+strconv.Itoa(i)+"/text", "fanout.partialUse")
			}
		}
	}
}

func (v *validator) links(r *Rule) {
	if len(r.Links) > maxLinks {
		v.add("/links", "links.tooMany")
	}
	origin := false
	for i, l := range r.Links {
		p := "/links/" + strconv.Itoa(i)
		if !uidPattern.MatchString(l.Board) {
			v.add(p+"/board", "links.board.invalid")
		}
		if !uidPattern.MatchString(l.Panel) {
			v.add(p+"/panel", "links.panel.invalid")
		}
		if len(l.Refs) == 0 || len(l.Refs) > maxLinkRefs {
			v.add(p+"/refs", "links.refs.count")
		}
		for j, ref := range l.Refs {
			switch {
			case slices.Contains(l.Refs[:j], ref):
				v.add(p+"/refs/"+strconv.Itoa(j), "links.refs.duplicate")
			default:
				if _, ok := refOf(r.Queries, ref); !ok {
					v.add(p+"/refs/"+strconv.Itoa(j), "links.ref.unknown")
				}
			}
		}
		if slices.ContainsFunc(r.Links[:i], func(o Link) bool { return o.Board == l.Board && o.Panel == l.Panel }) {
			v.add(p, "links.duplicate")
		}
		if l.Origin {
			if origin {
				v.add(p+"/origin", "links.origin.multiple")
			}
			origin = true
		}
		if !queryHashPattern.MatchString(l.Source.QueryHash) {
			v.add(p+"/source/queryHash", "links.source.queryHash.invalid")
		}
	}
}
