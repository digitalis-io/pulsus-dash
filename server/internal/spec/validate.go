package spec

import (
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Limits of the board spec (plan #61 §3.4.3; SRF-019 for the panel count; plan #64 Part B §3.1 for
// thresholds).
const (
	maxThresholdSteps = 8
	// minThresholdAbs and maxThresholdAbs bound a non-zero threshold value: far inside the range
	// where the value axis ticks are safe at both ends (#97). The client's MIN_THRESHOLD_ABS and
	// MAX_THRESHOLD_ABS have the same values.
	minThresholdAbs = 1e-9
	maxThresholdAbs = 1e15

	maxTitleRunes  = 200
	maxDescription = 2000
	maxSections    = 50
	maxPanels      = 200
	maxQueryBytes  = 16384
	gridColumns    = 12
	maxGridRow     = 9999
	maxGridRowSpan = 100
	// maxBoardTags bounds a board's tags (T24-029), as AnnotationTag lists.
	maxBoardTags = 16

	// The widget bounds of board spec v5 (T24 §5.1; the client's MAX_CONTENT_BYTES, MAX_ZONES).
	minStepSeconds    = 15 // a data interval or minimum step (ADR-0092)
	maxStepSeconds    = 86400
	maxContentBytes   = 65536 // a text's content, UTF-8 bytes
	maxZones          = 12    // a clock's zones
	maxZoneNameBytes  = 64    // a zone's tz
	maxWidgetLabelLen = 64    // a zone's label and a countdown's label, runes

	// The board list bounds of board spec v6 (T24 §5.5; the client's MAX_BOARD_QUERY, BOARD_LIMIT).
	maxBoardQueryRunes = 100 // a board list's search text, runes (the gateway's maxSearchRunes)
	minBoardLimit      = 1   // a board list's rows
	maxBoardLimit      = 50

	// maxUnitSuffixRunes bounds a custom unit's suffix (board spec v8; the client's MAX_UNIT_SUFFIX).
	maxUnitSuffixRunes = 16

	// The state timeline's bounds (board spec v18, T21 §5; the client's MAX_MAPPINGS,
	// MAX_MAPPING_TEXT, ROW_HEIGHT_MIN, ROW_HEIGHT_MAX, PER_PAGE_MAX).
	maxMappings         = 32
	maxMappingTextRunes = 64
	minRowHeight        = 0.5
	maxRowHeight        = 1
	maxPerPage          = 100

	// maxRowLabels bounds a Logs panel's row labels (board spec v12; the client's MAX_ROW_LABELS).
	maxRowLabels = 8

	// A histogram's bins (board spec v21, T21 §5; the client's HIST_BINS): 1 to 200 counted bins, a
	// width above 0 and at most 1e15.
	maxBinCount = 200
	maxBinWidth = 1e15

	// maxLegendFormatRunes bounds a legend name template (board spec v10; the client's
	// MAX_LEGEND_FORMAT).
	maxLegendFormatRunes = 256

	// A multi-query panel has 2 to 4 refs (board spec v15, #204; the client's MAX_PANEL_QUERIES);
	// one query is the panel's query.
	minPanelQueries = 2
	maxPanelQueries = 4
	// langExpression is the language of an expression over a panel's other refs (T07 §4.14 v1).
	langExpression = "expression"
)

var (
	timePattern = regexp.MustCompile(`^(now|now/d|now-[1-9][0-9]{0,4}[smhdw]|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{3})?)?(Z|[+-]\d{2}:\d{2}))$`)
	idPattern   = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
	// tagPattern is the OpenAPI AnnotationTag (the gateway's tagPattern, the client's TAG_PATTERN).
	tagPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_.:/-]{0,63}$`)
	// stepDuration and stepVariable are what dataInterval and minStep hold (board spec v37, ADR-0092;
	// the client's boards/minStep.ts): a duration of one unit, or one variable, never a macro.
	stepDuration = regexp.MustCompile(`^([1-9][0-9]{0,4})([smhd])$`)
	stepVariable = regexp.MustCompile(`^\$(?:([A-Za-z_][A-Za-z0-9_]{0,63})|\{([A-Za-z_][A-Za-z0-9_]{0,63})\})$`)
	stepUnits    = map[string]int64{"s": 1, "m": 60, "h": 3600, "d": 86400}
	queryLangs   = []string{"promql", "logql"}
	// rankStats are a query's rankBy values (board spec v28, #543, SRF-079): the statistics of a
	// stable top-k, and step (PromQL's own, per step).
	rankStats = []string{"mean", "max", "p95", "last", "step"}
	// queryRefs and refLangs are a multi-query panel's refs and languages (board spec v15, #204;
	// the client's QUERY_REFS and REF_LANGS): an expression runs in the panel's data language.
	queryRefs = []string{"A", "B", "C", "D"}
	refLangs  = []string{"promql", "logql", langExpression}
	visKinds  = []string{"auto", "line", "bars", "heatmap", "stat", "logs", "barchart", "pie", "text", "clock", "boardList", "geomap", "stateTimeline", "table", "bargauge", "histogram", "gauge", "bullet"}
	// widgetKinds are the kinds without a query (board spec v5, T24-003; boardList by v6); the
	// others in visKinds are data panels.
	widgetKinds = []string{"text", "clock", "boardList"}
	directions  = []string{"above", "below"}
	stepStates  = []string{"watch", "degraded", "failing"}
	// thresholdModes are the modes of thresholds; without one the steps are values. percentKinds are the kinds
	// whose values have limits to be a percent of (the client's PERCENT_KINDS).
	thresholdModes = []string{"percent"}
	percentKinds   = []string{"stat", "gauge", "bullet", "bargauge"}
	legendModes    = []string{"table", "list", "hidden"}
	// legendPlacements and legendValues are a list legend's (board spec v11, #295); a table's
	// placement, its legendColumns and the legendSorts and legendOrders came with v41 (T22-019).
	legendPlacements = []string{"bottom", "right"}
	legendValues     = []string{"last", "none"}
	legendColumns    = []string{"min", "mean", "max", "last"}
	legendSorts      = []string{"series", "min", "mean", "max", "last"}
	legendOrders     = []string{"asc", "desc"}
	// unitIDs are the panel unit ids of board spec v8 (#290, T22-016), in catalogue order: they
	// equal api/fixtures/board-spec/unit-ids.json and the client's UNIT_IDS.
	unitIDs = []string{"count", "none", "custom", "seconds", "milliseconds", "microseconds",
		"nanoseconds", "bytes", "bytesSI", "bits", "bitsIEC", "perSecond", "reqPerSecond",
		"bytesPerSecond", "bytesSIPerSecond", "bitsPerSecond", "bitsIECPerSecond", "percent",
		"percentUnit"}

	// The option values of board spec v3 (T22 §6.1; client boards/options.ts OPTION_VALUES).
	// labelPattern is the client's FILTER_LABEL.
	labelPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.]{0,99}$`)
	// refreshIntervals are a board's saved refresh (board spec v13, #294; the client's
	// REFRESH_INTERVALS).
	refreshIntervals = []string{"off", "10s", "30s", "1m", "5m", "15m"}
	// logOrders and logLevels are a Logs panel's order and level display (board spec v12, #298).
	logOrders = []string{"newest", "oldest"}
	logLevels = []string{"tag", "none"}
	// logDedupes are a Logs panel's dedupe modes (board spec v17, #372).
	logDedupes = []string{"off", "exact", "numbers", "signature"}
	// logModes and patternBaselines are a Logs panel's view and patterns baseline (board spec v33,
	// #376).
	logModes         = []string{"lines", "patterns"}
	patternBaselines = []string{"prev", "1d", "7d"}
	// showValues and healthStates are a state timeline's (board spec v18, #170, T21 §5).
	showValues   = []string{"auto", "always", "never"}
	healthStates = []string{"ok", "watch", "degraded", "failing", "unknown"}
	// queryTypes are a stat's query type (board spec v14, #292), a table's (v25, the
	// table-instant version), a gauge's and a bullet's (v26), and a bar chart's, pie's, bar gauge's
	// and histogram's (v29, the instant-kinds version, #551). The rule is kind-agnostic: optionKinds
	// decides which kinds take the key.
	queryTypes = []string{"range", "instant"}
	// A histogram's enums (board spec v21, #208, T21 §5).
	binModes   = []string{"auto", "count", "width"}
	scales     = []string{"linear", "log"}
	groupModes = []string{"stack", "overlay"}
	// barGroupModes are a bar chart's group modes (board spec v30, the grouped-bars version, #434,
	// T22 §4.9.2; the client's OPTION_VALUES.barGroupMode).
	barGroupModes = []string{"grouped", "stacked", "percent"}
	cumulatives   = []string{"none", "cdf", "ecdf"}
	// gradientModes and stackModes are a line's fill gradient and stacking (board spec v20, #405,
	// T27 §6); stackGroupPattern is the client's STACK_GROUP.
	gradientModes     = []string{"none", "opacity", "hue", "scheme"}
	stackModes        = []string{"none", "normal", "percent"}
	stackGroupPattern = regexp.MustCompile(`^[A-Za-z0-9 _-]{1,40}$`)
	// drawStyles, lineStyles, showPointsModes, transforms and barAlignments are a line's draw
	// style values (board spec v22, #406, T27 §6).
	drawStyles      = []string{"line", "bars", "points"}
	lineStyles      = []string{"solid", "dash", "dot"}
	showPointsModes = []string{"auto", "always", "never"}
	transforms      = []string{"none", "negativeY"}
	barAlignments   = []string{"before", "centre", "after"}
	// interpolations and nullsModes are a line's interpolation and missing-data values (board
	// spec v23, #407, T27 §6).
	interpolations = []string{"linear", "smooth", "stepBefore", "stepAfter"}
	nullsModes     = []string{"gap", "connect", "zero"}
	// colourSources are a line's colourBy values (board spec v27, #484, T30-001).
	colourSources = []string{"auto", "series", "value", "thresholds"}
	// tooltipModes and tooltipSorts are a line's tooltip members (board spec v32, #583, T27-016).
	tooltipModes    = []string{"single", "all", "hidden"}
	tooltipSorts    = []string{"none", "asc", "desc"}
	reducers        = []string{"last", "first", "mean", "min", "max", "sum", "count"}
	baselineOffsets = []string{"1h", "1d", "7d", "28d"}
	sorts           = []string{"valueDesc", "valueAsc", "label", "none"}
	orientations    = []string{"horizontal", "vertical"}
	statOrients     = []string{"auto", "horizontal", "vertical"}
	pieLabels       = []string{"percent", "value", "name", "none"}
	pieStyles       = []string{"clean", "dial", "raised", "3d"}
	layouts         = []string{"single", "grid"}
	colourModes     = []string{"value", "background", "none"}
	textModes       = []string{"auto", "value", "valueAndName", "name"}
	graphModes      = []string{"sparkline", "none"}

	// The widget option values of board spec v5 (T24 §5.1; client OPTION_VALUES). tzName is the
	// client's TZ_NAME; rfc3339Offset is countdown.to's grammar, before validRFC3339Offset's ranges.
	markupModes   = []string{"markdown", "code"}
	codeLanguages = []string{"plaintext", "json", "yaml", "sql", "promql", "logql", "go", "shell"}
	hourCycles    = []string{"auto", "h12", "h23"}
	afterModes    = []string{"countUp", "hide"}
	tzName        = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$`)
	rfc3339Offset = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$`)

	// The board list option values of board spec v6 (T24 §5.5; client OPTION_VALUES boardListMode
	// and boardListSort). mode and sort are shared keys: each kind has its own values.
	boardListModes = []string{"starred", "recent", "search", "tag"}
	boardListSorts = []string{"default", "incidents"}

	// The geomap option values of board spec v7 (T24 §5.15; client OPTION_VALUES). labels is shared
	// with pie: each kind has its own values. countryPattern is a region's country prefix.
	geomapLabels   = []string{"auto", "none"}
	gazetteers     = []string{"country", "region", "iata", "cloud"}
	sizeBys        = []string{"value", "fixed"}
	colours        = []string{"group", "state"}
	symbols        = []string{"circle", "square", "triangle", "diamond"}
	countryPattern = regexp.MustCompile(`^[A-Z]{2}$`)

	// The table and bar gauge option values of the table version (#414, T22 §4.7.8; the client's
	// OPTION_VALUES). labels, sort, mode and groupBy are shared keys with values of each kind's own.
	tableRows      = []string{"series", "time"}
	tableLabels    = []string{"columns", "name"}
	footerScopes   = []string{"filtered", "all"}
	sortDirs       = []string{"asc", "desc"}
	columnAligns   = []string{"auto", "left", "right", "center"}
	footerCalcs    = []string{"sum", "mean", "min", "max", "count", "p95", "last"}
	filterCmps     = []string{">", ">=", "<", "<=", "=", "!="}
	bargaugeSorts  = []string{"valueDesc", "valueAsc", "label", "none", "worst"}
	bargaugeModes  = []string{"basic", "gradient", "lcd"}
	backgroundMode = []string{"basic", "gradient"}
	pivotIDs       = []string{"explore", "logs", "traces", "profiles", "entity", "labelFilter"}
	// plainCells are T22-025's cell types that take no member but type; validCell knows the others
	// (colorBackground, gauge, link, action).
	plainCells = []string{"auto", "colorText", "sparkline", "json", "tags", "markdown", "image", "entity", "state", "heatmap", "delta", "pivots"}
)

// The table's limits (the table version, #414, T22 §4.7.8; the client's TABLE_LIMITS).
const (
	maxTableReducers = 7
	maxJoinBy        = 8
	maxTableColumns  = 256
	maxFieldRunes    = 256
	minColumnWidth   = 48
	maxColumnWidth   = 800
	maxTableSorts    = 3
	maxTableFilters  = 32
	maxFrozen        = 3
	maxFilterRunes   = 1024
	maxPatternRunes  = 256
	maxURLRunes      = 2048
	maxCellLabel     = 256
)

// The geomap's size and view bounds (board spec v7, ADR-0027; the client's GEO_SIZE, GEO_VIEW).
const (
	geoSizeMin        = 2
	geoSizeMax        = 40
	geoSizeDefaultMin = 4
	geoSizeDefaultMax = 20
	geoMaxLat         = 85.0511
	geoMaxZoom        = 14
)

// maxOptionAbs bounds options.min and options.max (|v| <= 1e15, as the threshold values).
const maxOptionAbs = 1e15

// validator collects field errors in document order, at most maxFieldErrors.
type validator struct {
	fields []FieldError
	ids    map[string]bool // panel and section ids share one namespace
}

func (v *validator) add(pointer, key string) {
	if len(v.fields) < maxFieldErrors {
		v.fields = append(v.fields, FieldError{Pointer: pointer, MessageKey: key})
	}
}

// str checks a string: U+0000 (which jsonb rejects) first, then rule, which returns a message
// key or "".
func (v *validator) str(pointer, s string, rule func(string) string) {
	if strings.ContainsRune(s, 0) {
		v.add(pointer, "board.string.nul")
		return
	}
	if key := rule(s); key != "" {
		v.add(pointer, key)
	}
}

func maxRunes(key string) func(string) string {
	return func(s string) string {
		if utf8.RuneCountInString(s) > maxTitleRunes {
			return key
		}
		return ""
	}
}

func oneOf(set []string, key string) func(string) string {
	return func(s string) string {
		if !slices.Contains(set, s) {
			return key
		}
		return ""
	}
}

func (v *validator) id(pointer, id string) {
	v.str(pointer, id, func(s string) string {
		switch {
		case !idPattern.MatchString(s):
			return "board.id.invalid"
		case v.ids[s]:
			return "board.id.duplicate"
		}
		v.ids[s] = true
		return ""
	})
}

// Validate checks the semantic rules of plan #61 §3.4.3 and returns a *ValidationError, or nil.
// Errors are in document order: title, time, tags, panels, sections, each panel in field order.
func (b Board) Validate() error {
	v := &validator{ids: map[string]bool{}}
	v.str("/title", b.Title, func(s string) string {
		if strings.TrimSpace(s) == "" {
			return "board.title.required"
		}
		return maxRunes("board.title.tooLong")(s)
	})
	if b.Time != nil {
		valid := func(s string) string {
			if !timePattern.MatchString(s) {
				return "board.time.invalid"
			}
			return ""
		}
		v.str("/time/from", b.Time.From, valid)
		v.str("/time/to", b.Time.To, valid)
	}
	// The refresh and the zone the board opens with (board spec v13, #294); whether the zone exists
	// is CheckZones' (writes only).
	if b.Refresh != nil {
		v.str("/refresh", *b.Refresh, oneOf(refreshIntervals, "board.refresh.invalid"))
	}
	if b.TimeZone != nil {
		v.str("/timeZone", *b.TimeZone, func(s string) string {
			if s != browserZone && (s == "" || len(s) > maxZoneNameBytes || !tzName.MatchString(s) || s == "Local") {
				return "board.timeZone.invalid"
			}
			return ""
		})
	}
	v.tags(b.Tags)
	v.variables(b.Variables)
	total := len(b.Panels)
	for _, s := range b.Sections {
		total += len(s.Panels)
	}
	if total > maxPanels {
		v.add("/panels", "board.panels.tooMany")
	}
	v.panels("/panels", b.Panels)
	if len(b.Sections) > maxSections {
		v.add("/sections", "board.sections.tooMany")
	}
	for j, s := range b.Sections {
		p := "/sections/" + strconv.Itoa(j)
		v.id(p+"/id", s.ID)
		v.str(p+"/title", s.Title, maxRunes("board.section.title.tooLong"))
		v.panels(p+"/panels", s.Panels)
	}
	if len(v.fields) > 0 {
		return &ValidationError{Fields: v.fields}
	}
	return nil
}

// tags checks a board's tags (T24-029): at most 16 (reported at /tags), then each item, which
// must match tagPattern and differ from every earlier item.
func (v *validator) tags(tags []string) {
	if len(tags) > maxBoardTags {
		v.add("/tags", "board.tags.invalid")
	}
	for i, tag := range tags {
		v.str("/tags/"+strconv.Itoa(i), tag, func(s string) string {
			switch {
			case !tagPattern.MatchString(s):
				return "board.tags.invalid"
			case slices.Contains(tags[:i], s):
				return "board.tags.duplicate"
			}
			return ""
		})
	}
}

func inBounds(g Grid) bool {
	return g.X >= 0 && g.X < gridColumns && g.W >= 1 && g.W <= gridColumns && g.X+g.W <= gridColumns &&
		g.Y >= 0 && g.Y <= maxGridRow && g.H >= 1 && g.H <= maxGridRowSpan
}

func overlap(a, b Grid) bool {
	return a.X < b.X+b.W && b.X < a.X+a.W && a.Y < b.Y+b.H && b.Y < a.Y+a.H
}

// panels checks the panels of one grid (the top level or one section).
func (v *validator) panels(pointer string, panels []Panel) {
	placed := make([]Grid, 0, len(panels))
	for i, p := range panels {
		pp := pointer + "/" + strconv.Itoa(i)
		v.id(pp+"/id", p.ID)
		v.str(pp+"/title", p.Title, maxRunes("board.panel.title.tooLong"))
		if p.Description != nil {
			v.str(pp+"/description", *p.Description, func(s string) string {
				if !validDescription(s) {
					return "board.panel.description.invalid"
				}
				return ""
			})
		}
		switch {
		case !inBounds(p.Grid):
			v.add(pp+"/grid", "board.grid.outOfBounds")
		case slices.ContainsFunc(placed, func(g Grid) bool { return overlap(g, p.Grid) }):
			v.add(pp+"/grid", "board.grid.overlap")
		default:
			placed = append(placed, p.Grid)
		}
		// Board spec v5 (T24-003): a widget has no query and a data panel needs one; a panel of an
		// invalid kind reports only its kind.
		widget := slices.Contains(widgetKinds, p.Vis.Kind)
		switch {
		case p.Query != nil && widget:
			v.add(pp+"/query", "board.panel.query.forbidden")
		case p.Query == nil && p.Queries == nil && slices.Contains(visKinds, p.Vis.Kind) && !widget:
			v.add(pp+"/query", "board.panel.query.required")
		case p.Query != nil:
			v.str(pp+"/query/lang", p.Query.Lang, oneOf(queryLangs, "board.query.lang.invalid"))
			v.queryText(pp+"/query/text", p.Query.Text)
			v.rankBy(pp+"/query/rankBy", p.Query.Lang, p.Query.RankBy)
			v.stepInterval(pp+"/query/dataInterval", p.Query.DataInterval, "board.query.dataInterval.invalid", false)
		}
		if p.Queries != nil {
			v.queries(pp, p, widget)
		}
		v.stepInterval(pp+"/minStep", p.MinStep, "board.panel.minStep.invalid", widget)
		v.str(pp+"/vis/kind", p.Vis.Kind, oneOf(visKinds, "board.vis.kind.invalid"))
		v.vis(pp+"/vis", p.Vis)
	}
}

// validDescription reports whether s is a panel's description (board spec v40): 1 to maxDescription code
// points, with no control character (U+0000–001F, U+007F–009F) but tab and line feed.
func validDescription(s string) bool {
	n := 0
	for _, r := range s {
		if (r <= 0x1f && r != '\t' && r != '\n') || (r >= 0x7f && r <= 0x9f) {
			return false
		}
		n++
	}
	return n >= 1 && n <= maxDescription
}

// queryText checks a query's text: at most maxQueryBytes bytes.
func (v *validator) queryText(pointer, text string) {
	v.str(pointer, text, func(s string) string {
		if len(s) > maxQueryBytes {
			return "board.query.text.tooLong"
		}
		return ""
	})
}

// queries checks a multi-query panel's refs (board spec v15, #204; SRF-030), after query: a widget
// has none, and a data panel has query or queries, not both (each reported at the panel's queries,
// and nothing more). Then 2 to 4 refs, none on a logs panel; per ref, in order, the ref (A to D,
// unique), the language (a data language unlike the first data ref's is mixed), the text and the
// legend name; last, when there is a ref, at least one that is not an expression. Which refs an expression names is
// the client's run-time check: the server parses no query language (ADR-0015).
func (v *validator) queries(pp string, p Panel, widget bool) {
	qp := pp + "/queries"
	switch {
	case widget:
		v.add(qp, "board.panel.query.forbidden")
		return
	case p.Query != nil:
		v.add(qp, "board.panel.queries.conflict")
		return
	}
	if len(p.Queries) < minPanelQueries || len(p.Queries) > maxPanelQueries {
		v.add(qp, "board.queries.count")
	}
	if p.Vis.Kind == "logs" {
		v.add(qp, "board.queries.kind")
	}
	seen := make([]string, 0, len(p.Queries))
	first, data := "", false
	for i, q := range p.Queries {
		ip := qp + "/" + strconv.Itoa(i)
		v.str(ip+"/ref", q.Ref, func(s string) string {
			switch {
			case !slices.Contains(queryRefs, s):
				return "board.queries.ref.invalid"
			case slices.Contains(seen, s):
				return "board.queries.ref.duplicate"
			}
			seen = append(seen, s)
			return ""
		})
		v.str(ip+"/lang", q.Lang, func(s string) string {
			switch {
			case !slices.Contains(refLangs, s):
				return "board.query.lang.invalid"
			case s == langExpression:
				return ""
			case !data:
				first, data = s, true
			case s != first:
				return "board.queries.lang.mixed"
			}
			return ""
		})
		v.queryText(ip+"/text", q.Text)
		if f := q.LegendFormat; f != nil {
			v.legendFormat(ip+"/legendFormat", *f, false)
		}
		v.rankBy(ip+"/rankBy", q.Lang, q.RankBy)
		v.stepInterval(ip+"/dataInterval", q.DataInterval, "board.query.dataInterval.invalid", q.Lang == langExpression)
	}
	if len(p.Queries) > 0 && !slices.ContainsFunc(p.Queries, func(q PanelQueryRef) bool { return q.Lang != langExpression }) {
		v.add(qp, "board.queries.expression.only")
	}
}

// rankBy checks a query's stable top-k statistic (board spec v28, #543, SRF-079), after its text:
// one of rankStats, on a PromQL query only.
func (v *validator) rankBy(pointer, lang string, r *string) {
	if r == nil {
		return
	}
	v.str(pointer, *r, func(s string) string {
		switch {
		case !slices.Contains(rankStats, s):
			return "board.query.rankBy.invalid"
		case lang != "promql":
			return "board.query.rankBy.lang"
		}
		return ""
	})
}

// stepInterval checks a query's data interval or a panel's minimum step (board spec v37, ADR-0092): a
// duration from 15 s to 1 d or one variable, whose value the client reads. unknown: it has no place
// here (an expression, a widget), so its key is an unknown one.
func (v *validator) stepInterval(pointer string, s *string, key string, unknown bool) {
	switch {
	case s == nil:
		return
	case unknown:
		v.add(pointer, "board.json.unknownKey")
		return
	}
	v.str(pointer, *s, func(s string) string {
		if isStepInterval(s) {
			return ""
		}
		return key
	})
}

// isStepInterval reports whether s is such a duration or variable.
func isStepInterval(s string) bool {
	ms, variable := StepInterval(s)
	return ms > 0 || variable != ""
}

// StepInterval reads a data interval or a minimum step (board spec v37, ADR-0092): its milliseconds, or
// the name of the variable it is; 0 and "" for any other text.
func StepInterval(s string) (ms int64, variable string) {
	if m := stepDuration.FindStringSubmatch(s); m != nil {
		n, err := strconv.ParseInt(m[1], 10, 64)
		secs := n * stepUnits[m[2]]
		if err != nil || secs < minStepSeconds || secs > maxStepSeconds {
			return 0, ""
		}
		return secs * 1000, ""
	}
	m := stepVariable.FindStringSubmatch(s)
	if m == nil || strings.HasPrefix(m[1]+m[2], "__") {
		return 0, ""
	}
	return 0, m[1] + m[2]
}

// StepIntervalText is ms, 15 s to 1 d, as a data interval, in whole seconds, rounded up: 60000 is "1m".
func StepIntervalText(ms int64) string {
	secs := (ms + 999) / 1000
	for _, u := range []string{"d", "h", "m"} {
		if secs%stepUnits[u] == 0 {
			return strconv.FormatInt(secs/stepUnits[u], 10) + u
		}
	}
	return strconv.FormatInt(secs, 10) + "s"
}

// inThresholdRange reports whether a threshold value is 0 (-0 included) or has a magnitude in
// [minThresholdAbs, maxThresholdAbs]. The shape pass has already made it finite.
func inThresholdRange(x float64) bool {
	a := math.Abs(x)
	return x == 0 || (a >= minThresholdAbs && a <= maxThresholdAbs)
}

// thresholds checks the thresholds of a panel of kind, or of one of its fields (board spec v44): direction, mode,
// then every step, even past 8. Only percentKinds take a mode; there a step is a percent, 0 to 100.
func (v *validator) thresholds(tp, kind string, t Thresholds) {
	v.str(tp+"/direction", t.Direction, oneOf(directions, "board.thresholds.direction.invalid"))
	switch {
	case t.Mode == nil:
	case !slices.Contains(percentKinds, kind):
		v.add(tp+"/mode", keyUnknownKey)
	default:
		v.str(tp+"/mode", *t.Mode, oneOf(thresholdModes, "board.thresholds.mode.invalid"))
	}
	if len(t.Steps) == 0 || len(t.Steps) > maxThresholdSteps {
		v.add(tp+"/steps", "board.thresholds.steps.count")
	}
	percent := t.Mode != nil && *t.Mode == "percent" && slices.Contains(percentKinds, kind)
	for k, s := range t.Steps {
		sp := tp + "/steps/" + strconv.Itoa(k)
		switch {
		case percent && (s.Value < 0 || s.Value > 100):
			v.add(sp+"/value", "board.thresholds.value.invalid")
		case !inThresholdRange(s.Value):
			v.add(sp+"/value", "board.thresholds.value.range")
		case slices.ContainsFunc(t.Steps[:k], func(e ThresholdStep) bool { return e.Value == s.Value }):
			v.add(sp+"/value", "board.thresholds.value.duplicate")
		}
		v.str(sp+"/state", s.State, oneOf(stepStates, "board.thresholds.state.invalid"))
		v.str(sp+"/label", s.Label, maxRunes("board.thresholds.label.tooLong"))
	}
}

// vis checks a panel's thresholds and legend (plan #64 Part B §3.1), after vis.kind, then its
// options (board spec v3) when the kind is valid. Thresholds are valid on every data kind (thresholds). A widget has neither thresholds nor legend (board spec v5): each is an
// unknown key, reported here because the shape pass cannot know a kind that comes later.
func (v *validator) vis(pointer string, vis Vis) {
	widget := slices.Contains(widgetKinds, vis.Kind)
	// A state timeline's states come from its mappings, and a histogram's value axis holds bins:
	// neither has thresholds (T21 §5).
	noThresholds := widget || vis.Kind == "stateTimeline" || vis.Kind == "histogram"
	if vis.Thresholds != nil && noThresholds {
		v.add(pointer+"/thresholds", keyUnknownKey)
	}
	if vis.Legend != nil && widget {
		v.add(pointer+"/legend", keyUnknownKey)
	}
	if t := vis.Thresholds; t != nil && !noThresholds {
		v.thresholds(pointer+"/thresholds", vis.Kind, *t)
	}
	if l := vis.Legend; l != nil && !widget {
		v.legend(pointer+"/legend", *l)
	}
	if vis.Unit != nil {
		v.unit(pointer+"/unit", *vis.Unit, widget)
	}
	if f := vis.LegendFormat; f != nil {
		v.legendFormat(pointer+"/legendFormat", *f, widget)
	}
	if s := vis.Shown; s != nil {
		if widget {
			v.add(pointer+"/shown", keyUnknownKey)
		} else {
			v.str(pointer+"/shown", *s, func(s string) string {
				if !slices.Contains(shownChoices, s) {
					return "board.shown.invalid"
				}
				return ""
			})
		}
	}
	if vis.Options != nil && slices.Contains(visKinds, vis.Kind) {
		v.options(pointer+"/options", vis.Kind, *vis.Options)
		if vis.Kind == "geomap" {
			v.geomapOptions(pointer+"/options", *vis.Options, vis.Thresholds != nil && len(vis.Thresholds.Steps) > 0)
		}
		if vis.Kind == "histogram" {
			v.histogramOptions(pointer+"/options", *vis.Options)
		}
		if vis.Kind == "barchart" {
			v.barchartOptions(pointer+"/options", *vis.Options)
		}
	}
	if vis.Axes != nil {
		v.axes(pointer+"/axes", vis.Kind, *vis.Axes)
	}
	if vis.Fields != nil {
		v.fieldConfig(pointer+"/fields", vis.Kind, *vis.Fields)
	}
}

// The axis rules (board spec v24, the axes version, #408, T27 §6; the client's boards/axes.ts):
// limits finite with |v| <= axisLimit, a label of at most axisLabelRunes code points.
const (
	axisLimit      = 1e15
	axisLabelRunes = 64
)

var axisPlacements = []string{"auto", "hidden"}

// axes checks a panel's value axes (board spec v24): line and bars take both, a heatmap its left
// axis's scale only (any other member is an unknown key), any other kind none.
func (v *validator) axes(pointer, kind string, a Axes) {
	if kind != "line" && kind != "bars" && kind != "heatmap" {
		v.add(pointer, keyUnknownKey)
		return
	}
	for _, s := range []struct {
		name string
		axis *Axis
	}{{"left", a.Left}, {"right", a.Right}} {
		if s.axis == nil {
			continue
		}
		sp := pointer + "/" + s.name
		if kind == "heatmap" {
			if s.name == "right" {
				v.add(sp, keyUnknownKey)
				continue
			}
			x := s.axis
			for _, m := range []struct {
				name string
				set  bool
			}{{"softMin", x.SoftMin != nil}, {"softMax", x.SoftMax != nil}, {"min", x.Min != nil},
				{"max", x.Max != nil}, {"label", x.Label != nil}, {"decimals", x.Decimals != nil},
				{"placement", x.Placement != nil}} {
				if m.set {
					v.add(sp+"/"+m.name, keyUnknownKey)
				}
			}
		}
		v.axis(sp, *s.axis)
	}
}

// axisScaleValid reports whether a scale is linear alone, log with base 2 or 10, or symlog with
// base 10 or none and a threshold finite, > 0 and <= axisLimit, or none.
func axisScaleValid(s AxisScale) bool {
	switch s.Kind {
	case "linear":
		return s.Base == nil && s.LinearThreshold == nil
	case "log":
		return s.Base != nil && (*s.Base == 2 || *s.Base == 10) && s.LinearThreshold == nil
	case "symlog":
		c := s.LinearThreshold
		return (s.Base == nil || *s.Base == 10) && (c == nil || (*c > 0 && *c <= axisLimit))
	default:
		return false
	}
}

// axis checks one value axis (T27 §6): its scale; each limit finite, |v| <= 1e15 and, on log, > 0;
// softMin < softMax and min < max (else the second is invalid); the label; decimals an integer 0
// to 10; the placement.
func (v *validator) axis(pointer string, x Axis) {
	log := x.Scale != nil && x.Scale.Kind == "log"
	if x.Scale != nil && !axisScaleValid(*x.Scale) {
		v.add(pointer+"/scale", "board.axes.scale.invalid")
	}
	ok := func(p *float64) bool {
		return p == nil || (math.Abs(*p) <= axisLimit && (!log || *p > 0))
	}
	pair := func(lo, hi *float64, loKey, hiKey string) {
		if !ok(lo) {
			v.add(pointer+"/"+loKey, "board.axes."+loKey+".invalid")
		}
		switch {
		case !ok(hi):
			v.add(pointer+"/"+hiKey, "board.axes."+hiKey+".invalid")
		case lo != nil && hi != nil && ok(lo) && !(*lo < *hi):
			v.add(pointer+"/"+hiKey, "board.axes."+hiKey+".invalid")
		}
	}
	pair(x.SoftMin, x.SoftMax, "softMin", "softMax")
	pair(x.Min, x.Max, "min", "max")
	if x.Label != nil {
		v.str(pointer+"/label", *x.Label, func(s string) string {
			if utf8.RuneCountInString(s) > axisLabelRunes {
				return "board.axes.label.invalid"
			}
			return ""
		})
	}
	if d := x.Decimals; d != nil && (*d != math.Trunc(*d) || *d < 0 || *d > 10) {
		v.add(pointer+"/decimals", "board.axes.decimals.invalid")
	}
	if p := x.Placement; p != nil {
		v.str(pointer+"/placement", *p, oneOf(axisPlacements, "board.axes.placement.invalid"))
	}
}

// legend checks a data panel's legend: the mode, then the placement and the value (board spec v11, the
// legend-list version, #295), the columns and the sort (v41, the legend-table version, T22-019). A
// table has no value, a list no columns and hidden none of the four: each is an unknown key there.
func (v *validator) legend(pointer string, l Legend) {
	v.str(pointer+"/mode", l.Mode, oneOf(legendModes, "board.legend.mode.invalid"))
	list, table := l.Mode == "list", l.Mode == "table"
	if p := l.Placement; p != nil {
		if list || table {
			v.str(pointer+"/placement", *p, oneOf(legendPlacements, "board.legend.placement.invalid"))
		} else {
			v.add(pointer+"/placement", keyUnknownKey)
		}
	}
	if x := l.Value; x != nil {
		if list {
			v.str(pointer+"/value", *x, oneOf(legendValues, "board.legend.value.invalid"))
		} else {
			v.add(pointer+"/value", keyUnknownKey)
		}
	}
	if l.Columns != nil {
		known := func(s string) bool { return slices.Contains(legendColumns, s) }
		if !table {
			v.add(pointer+"/columns", keyUnknownKey)
		} else if len(l.Columns) < 1 || !distinct(l.Columns, known) {
			v.add(pointer+"/columns", "board.legend.columns.invalid")
		}
	}
	if s := l.Sort; s != nil {
		if !list && !table {
			v.add(pointer+"/sort", keyUnknownKey)
		} else if !slices.Contains(legendSorts, s.By) || !slices.Contains(legendOrders, s.Order) {
			v.add(pointer+"/sort", "board.legend.sort.invalid")
		}
	}
}

// unit checks a panel's unit (board spec v8, #290 §3.1), after the legend: a widget has none (an
// unknown key); the id is one of unitIDs; a suffix is present with custom only, of 1 to 16 runes
// with no White_Space or Cc code point (absent with custom: reported at the unit).
func (v *validator) unit(pointer string, u PanelUnit, widget bool) {
	if widget {
		v.add(pointer, keyUnknownKey)
		return
	}
	v.unitOf(pointer, u, unitIDs)
}

// unitOf checks unit u, whose id is one of ids: unitIDs, or a table column's columnUnitIDs (v36).
func (v *validator) unitOf(pointer string, u PanelUnit, ids []string) {
	v.str(pointer+"/id", u.ID, oneOf(ids, "board.unit.id.invalid"))
	const bad = "board.unit.suffix.invalid"
	switch {
	case u.ID == "custom" && u.Suffix == nil:
		v.add(pointer, bad)
	case u.ID != "custom" && u.Suffix != nil:
		v.add(pointer+"/suffix", bad)
	case u.Suffix != nil:
		v.str(pointer+"/suffix", *u.Suffix, func(s string) string {
			if n := utf8.RuneCountInString(s); n == 0 || n > maxUnitSuffixRunes || strings.ContainsFunc(s, spaceOrControl) {
				return bad
			}
			return ""
		})
	}
}

// shownChoices are the values of vis.shown (board spec v47, VIZ-153); all is none, and isn't stored.
var shownChoices = []string{"top10", "top20", "top50", "top100", "range"}

// legendFormat checks a panel's legend name template (board spec v10, #204), after the unit: a
// widget has none (an unknown key); the template is 1 to 256 runes. Any text is allowed: braces
// that are no {{label}} placeholder render literally (the client's renderLegendFormat).
func (v *validator) legendFormat(pointer, f string, widget bool) {
	if widget {
		v.add(pointer, keyUnknownKey)
		return
	}
	v.str(pointer, f, func(s string) string {
		if n := utf8.RuneCountInString(s); n == 0 || n > maxLegendFormatRunes {
			return "board.legendFormat.invalid"
		}
		return ""
	})
}

// spaceOrControl reports a Unicode White_Space or Cc code point (the client's
// /[\p{White_Space}\p{Cc}]/u).
func spaceOrControl(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }

// geomapOptions checks a geomap's own keys (board spec v7, T24 §5.15), after the shared ones, in
// OPTION_ORDER, each with one error at its key: location (validLocation), size (by value or fixed,
// 2 <= min <= max <= 40 with the defaults 4 and 20), colour (state only with a threshold step),
// groupBy (a label key; null is none), symbol and view (|lat| <= 85.0511, -180 <= lon < 180, 0 <=
// zoom <= 14; null is none). The shape pass has typed every member and made the numbers finite.
func (v *validator) geomapOptions(pointer string, o Options, steps bool) {
	if o.Location != nil && !validLocation(*o.Location) {
		v.add(pointer+"/location", optionKey("location"))
	}
	if s := o.Size; s != nil {
		lo, hi := float64(geoSizeDefaultMin), float64(geoSizeDefaultMax)
		if s.Min != nil {
			lo = *s.Min
		}
		if s.Max != nil {
			hi = *s.Max
		}
		by := s.By == nil || slices.Contains(sizeBys, *s.By)
		if !by || lo < geoSizeMin || lo > hi || hi > geoSizeMax {
			v.add(pointer+"/size", optionKey("size"))
		}
	}
	if o.Colour != nil {
		v.str(pointer+"/colour", *o.Colour, func(s string) string {
			if !slices.Contains(colours, s) || (s == "state" && !steps) {
				return optionKey("colour")
			}
			return ""
		})
	}
	if o.GroupBy != nil {
		v.str(pointer+"/groupBy", *o.GroupBy, func(s string) string {
			if !labelPattern.MatchString(s) {
				return optionKey("groupBy")
			}
			return ""
		})
	}
	if o.Symbol != nil {
		v.str(pointer+"/symbol", *o.Symbol, oneOf(symbols, optionKey("symbol")))
	}
	if w := o.View; w != nil && (math.Abs(w.Lat) > geoMaxLat || w.Lon < -180 || w.Lon >= 180 || w.Zoom < 0 || w.Zoom > geoMaxZoom) {
		v.add(pointer+"/view", optionKey("view"))
	}
}

// histogramOptions checks a histogram's keys (board spec v21, #208, T21 §5; the client's
// histogramRules), each with one error at its key: binMode; binCount a whole number 1 to 200, only
// with count; binWidth 0 < w <= 1e15, required with width and never with another mode or a log
// scale; scale; groupBy ” or a label key; groupMode and cumulative.
func (v *validator) histogramOptions(pointer string, o Options) {
	enum := func(key string, s *string, set []string) {
		if s != nil {
			v.str(pointer+"/"+key, *s, oneOf(set, optionKey(key)))
		}
	}
	enum("binMode", o.BinMode, binModes)
	mode := "auto"
	if o.BinMode != nil {
		mode = *o.BinMode
	}
	if n := o.BinCount; n != nil && (mode != "count" || *n != math.Trunc(*n) || *n < 1 || *n > maxBinCount) {
		v.add(pointer+"/binCount", optionKey("binCount"))
	}
	log := o.Scale != nil && *o.Scale == "log"
	switch w := o.BinWidth; {
	case w == nil:
		if mode == "width" {
			v.add(pointer+"/binWidth", optionKey("binWidth"))
		}
	case mode != "width" || log || !(*w > 0 && *w <= maxBinWidth):
		v.add(pointer+"/binWidth", optionKey("binWidth"))
	}
	enum("scale", o.Scale, scales)
	if o.GroupBy != nil && *o.GroupBy != "" {
		v.str(pointer+"/groupBy", *o.GroupBy, func(s string) string {
			if !labelPattern.MatchString(s) {
				return optionKey("groupBy")
			}
			return ""
		})
	}
	enum("groupMode", o.GroupMode, groupModes)
	enum("cumulative", o.Cumulative, cumulatives)
}

// barchartOptions checks a bar chart's groups (board spec v30, the grouped-bars version, #434, T22
// §4.9.2; the client's barchartRules), each with one error at its key: groupBy null or a label key
// other than a non-empty categoryBy; groupMode listed and only with groupBy.
func (v *validator) barchartOptions(pointer string, o Options) {
	if o.GroupBy != nil {
		v.str(pointer+"/groupBy", *o.GroupBy, func(s string) string {
			if !labelPattern.MatchString(s) || (o.CategoryBy != nil && *o.CategoryBy != "" && s == *o.CategoryBy) {
				return optionKey("groupBy")
			}
			return ""
		})
	}
	if o.GroupMode != nil {
		v.str(pointer+"/groupMode", *o.GroupMode, func(s string) string {
			if !slices.Contains(barGroupModes, s) || o.GroupBy == nil {
				return optionKey("groupMode")
			}
			return ""
		})
	}
}

// validLocation reports whether a geomap's location is valid (the client's validLocation, T24
// §5.11): a listed mode with exactly its members (coords lat and lon, geohash field, lookup field
// and gazetteer, and country only for the region gazetteer), each label key a labelPattern key,
// the gazetteer listed and the country two upper-case letters.
func validLocation(l GeoLocation) bool {
	label := func(s *string) bool { return s != nil && labelPattern.MatchString(*s) }
	switch l.Mode {
	case "auto":
		return l.Lat == nil && l.Lon == nil && l.Field == nil && l.Gazetteer == nil && l.Country == nil
	case "coords":
		return label(l.Lat) && label(l.Lon) && l.Field == nil && l.Gazetteer == nil && l.Country == nil
	case "geohash":
		return label(l.Field) && l.Lat == nil && l.Lon == nil && l.Gazetteer == nil && l.Country == nil
	case "lookup":
		region := l.Gazetteer != nil && *l.Gazetteer == "region"
		return label(l.Field) && l.Gazetteer != nil && slices.Contains(gazetteers, *l.Gazetteer) &&
			l.Lat == nil && l.Lon == nil && (l.Country == nil || (region && countryPattern.MatchString(*l.Country)))
	}
	return false
}

func optionKey(key string) string { return "board.options." + key + ".invalid" }

// options checks the values of a kind's options (plan #173 Part 1 §3.4), each present key in
// OPTION_ORDER: strings through str, then the key's rule. The shape pass has allowed only the
// kind's keys and made min and max finite. min >= max is reported at max, only when min is valid.
func (v *validator) options(pointer, kind string, o Options) {
	enum := func(name string, s *string, set []string) {
		if s != nil {
			v.str(pointer+"/"+name, *s, oneOf(set, optionKey(name)))
		}
	}
	bound := func(x float64) bool { return math.Abs(x) <= maxOptionAbs }
	enum("reducer", o.Reducer, reducers)
	enum("baselineOffset", o.BaselineOffset, baselineOffsets)
	if o.CategoryBy != nil {
		v.str(pointer+"/categoryBy", *o.CategoryBy, func(s string) string {
			if s != "" && !labelPattern.MatchString(s) {
				return optionKey("categoryBy")
			}
			return ""
		})
	}
	if o.Sort != nil {
		switch kind {
		case "boardList":
			enum("sort", o.Sort.Name, boardListSorts)
		case "bargauge":
			enum("sort", o.Sort.Name, bargaugeSorts)
		case "table":
			v.tableSort(pointer+"/sort", o.Sort.Keys)
		default:
			enum("sort", o.Sort.Name, sorts)
		}
	}
	if kind == "stat" {
		enum("orientation", o.Orientation, statOrients)
	} else {
		enum("orientation", o.Orientation, orientations)
	}
	minValid := o.Min != nil && bound(*o.Min)
	if o.Min != nil && !minValid {
		v.add(pointer+"/min", optionKey("min"))
	}
	if o.Max != nil && (!bound(*o.Max) || (minValid && *o.Min >= *o.Max)) {
		v.add(pointer+"/max", optionKey("max"))
	}
	switch kind {
	case "geomap":
		enum("labels", o.Labels, geomapLabels)
	case "table":
		enum("labels", o.Labels, tableLabels)
	default:
		enum("labels", o.Labels, pieLabels)
	}
	enum("layout", o.Layout, layouts)
	enum("colourMode", o.ColourMode, colourModes)
	if o.TextMode != nil {
		grid := o.Layout != nil && *o.Layout == "grid"
		v.str(pointer+"/textMode", *o.TextMode, func(s string) string {
			if !slices.Contains(textModes, s) || (grid && s == "value") {
				return optionKey("textMode")
			}
			return ""
		})
	}
	enum("graphMode", o.GraphMode, graphModes)
	v.widgetOptions(pointer, kind, o)
	if kind == "boardList" {
		v.boardListOptions(pointer, o)
	}
	// A Logs panel's display (board spec v12, #298), after the widget keys in OPTION_ORDER.
	enum("order", o.Order, logOrders)
	if o.RowLabels != nil {
		v.rowLabels(pointer+"/rowLabels", o.RowLabels)
	}
	enum("level", o.Level, logLevels)
	// The query type (board spec v14, #292; a table's v25, the gauge kinds' v26, a bar chart's,
	// pie's, bar gauge's and histogram's v29, #551).
	enum("queryType", o.QueryType, queryTypes)
	// A Logs panel's dedupe (board spec v17, #372).
	enum("dedupe", o.Dedupe, logDedupes)
	// A Logs panel's patterns baseline (board spec v33, #376).
	enum("patternBaseline", o.PatternBaseline, patternBaselines)
	v.stateOptions(pointer, o)
	v.lineStyleRules(pointer, o)
	v.lineOwn(pointer, o)
	// The table's and the bar gauge's own keys (the table version, #414), in OPTION_ORDER.
	if kind == "table" {
		v.tableOptions(pointer, o)
	}
	// A bullet's target (the gauge version, #430, T22 §4.8.2), after the table's keys in
	// OPTION_ORDER; bands is a bool without a rule.
	if t := o.Target; t != nil && !validTarget(*t, o.Min, o.Max) {
		v.add(pointer+"/target", optionKey("target"))
	}
	// A pie's style (board spec v35, T22 §6.5.3), last in OPTION_ORDER.
	enum("pieStyle", o.PieStyle, pieStyles)
}

// validTarget reports whether t is a valid target (#430, T22 §4.8.2; the client's validTarget):
// |t| <= 1e15 and, when min and max are both set and valid, min <= t <= max.
func validTarget(t float64, lo, hi *float64) bool {
	if math.Abs(t) > maxOptionAbs {
		return false
	}
	if lo == nil || hi == nil || math.Abs(*lo) > maxOptionAbs || math.Abs(*hi) > maxOptionAbs || *lo >= *hi {
		return true
	}
	return t >= *lo && t <= *hi
}

// fieldID reports whether s is a table field id: 1 to 256 code points.
func fieldID(s string) bool {
	n := utf8.RuneCountInString(s)
	return n >= 1 && n <= maxFieldRunes
}

// distinct reports whether every element of xs is in set (or passes ok) and none repeats.
func distinct(xs []string, ok func(string) bool) bool {
	for i, x := range xs {
		if !ok(x) || slices.Contains(xs[:i], x) || strings.ContainsRune(x, 0) {
			return false
		}
	}
	return true
}

// tableSort checks a table's sort (#414): 1 to 3 keys, each a field id and asc or desc; any
// problem is reported once at the list.
func (v *validator) tableSort(pointer string, keys []SortKey) {
	ok := len(keys) >= 1 && len(keys) <= maxTableSorts
	for _, k := range keys {
		if !fieldID(k.Field) || strings.ContainsRune(k.Field, 0) || !slices.Contains(sortDirs, k.Dir) {
			ok = false
		}
	}
	if !ok {
		v.add(pointer, optionKey("sort"))
	}
}

// tableOptions checks a table's own keys (the table version, #414, T22 §4.7.8), after the shared
// ones, in OPTION_ORDER: groupBy (a field id), rows, reducers (1 to 7 distinct), joinBy (1 to 8
// distinct label keys), columns (at most 256, each field unique, its width, cell, alignment and
// footer), filters (at most 32, each with exactly its operator's operands), footerScope and
// frozen (0 to 3). A list's count is reported at the list; an entry's problem at the entry.
func (v *validator) tableOptions(pointer string, o Options) {
	enum := func(name string, s *string, set []string) {
		if s != nil {
			v.str(pointer+"/"+name, *s, oneOf(set, optionKey(name)))
		}
	}
	if o.GroupBy != nil {
		v.str(pointer+"/groupBy", *o.GroupBy, func(s string) string {
			if !fieldID(s) {
				return optionKey("groupBy")
			}
			return ""
		})
	}
	enum("rows", o.Rows, tableRows)
	if o.Reducers != nil && (len(o.Reducers) < 1 || len(o.Reducers) > maxTableReducers ||
		!distinct(o.Reducers, func(s string) bool { return slices.Contains(reducers, s) })) {
		v.add(pointer+"/reducers", optionKey("reducers"))
	}
	if o.JoinBy != nil && (len(o.JoinBy) < 1 || len(o.JoinBy) > maxJoinBy ||
		!distinct(o.JoinBy, labelPattern.MatchString)) {
		v.add(pointer+"/joinBy", optionKey("joinBy"))
	}
	if o.Columns != nil {
		if len(o.Columns) > maxTableColumns {
			v.add(pointer+"/columns", optionKey("columns"))
		} else {
			seen := map[string]bool{}
			for i, c := range o.Columns {
				if !validColumn(c) || seen[c.Field] {
					v.add(pointer+"/columns/"+strconv.Itoa(i), optionKey("columns"))
				}
				seen[c.Field] = true
			}
		}
	}
	if o.Filters != nil {
		if len(o.Filters) > maxTableFilters {
			v.add(pointer+"/filters", optionKey("filters"))
		} else {
			for i, f := range o.Filters {
				if !validFilter(f) {
					v.add(pointer+"/filters/"+strconv.Itoa(i), optionKey("filters"))
				}
			}
		}
	}
	enum("footerScope", o.FooterScope, footerScopes)
	if f := o.Frozen; f != nil && (*f != math.Trunc(*f) || *f < 0 || *f > maxFrozen) {
		v.add(pointer+"/frozen", optionKey("frozen"))
	}
}

// runesIn reports whether s has lo to hi code points and no U+0000.
func runesIn(s string, lo, hi int) bool {
	n := utf8.RuneCountInString(s)
	return n >= lo && n <= hi && !strings.ContainsRune(s, 0)
}

// validColumn reports whether a column entry is valid: a field id, a whole width of 48 to 800,
// a valid cell, and a listed alignment and footer.
func validColumn(c TableColumn) bool {
	if !fieldID(c.Field) || strings.ContainsRune(c.Field, 0) {
		return false
	}
	if w := c.Width; w != nil && (*w != math.Trunc(*w) || *w < minColumnWidth || *w > maxColumnWidth) {
		return false
	}
	if c.Align != nil && !slices.Contains(columnAligns, *c.Align) {
		return false
	}
	if c.Footer != nil && !slices.Contains(footerCalcs, *c.Footer) {
		return false
	}
	return c.Cell == nil || validCell(*c.Cell)
}

// validCell reports whether a cell is one of T22-025's types with exactly the members its type
// takes: colorBackground an optional mode (basic or gradient) and row; gauge an optional mode
// (basic, gradient or lcd); link a url (1 to 2048 code points) and an optional label (1 to 256);
// action a label and either a url or a pivot; the others none.
func validCell(c TableCell) bool {
	label := c.Label == nil || runesIn(*c.Label, 1, maxCellLabel)
	url := c.URL != nil && runesIn(*c.URL, 1, maxURLRunes)
	switch {
	case slices.Contains(plainCells, c.Type):
		return c.Mode == nil && c.Row == nil && c.URL == nil && c.Label == nil && c.Pivot == nil
	case c.Type == "colorBackground":
		return (c.Mode == nil || slices.Contains(backgroundMode, *c.Mode)) && c.URL == nil && c.Label == nil && c.Pivot == nil
	case c.Type == "gauge":
		return (c.Mode == nil || slices.Contains(bargaugeModes, *c.Mode)) && c.Row == nil && c.URL == nil && c.Label == nil && c.Pivot == nil
	case c.Type == "link":
		return url && label && c.Mode == nil && c.Row == nil && c.Pivot == nil
	case c.Type == "action":
		pivot := c.Pivot != nil && slices.Contains(pivotIDs, *c.Pivot)
		return c.Label != nil && label && (url != pivot) && (c.URL == nil || url) && c.Mode == nil && c.Row == nil
	}
	return false
}

// validFilter reports whether a filter is a field id, a listed operator and exactly its operands:
// contains a text (at most 1024 code points), regex a pattern (1 to 256), cmp a comparison and a
// value, between from and to, expr an expression (1 to 1024). Numbers are finite (the shape pass)
// and at most 1e15 in size.
func validFilter(f TableFilter) bool {
	num := func(x *float64) bool { return x != nil && math.Abs(*x) <= maxOptionAbs }
	set := 0
	for _, x := range []bool{f.Text != nil, f.Pattern != nil, f.Cmp != nil, f.Value != nil, f.From != nil, f.To != nil, f.Expr != nil} {
		if x {
			set++
		}
	}
	if !fieldID(f.Field) || strings.ContainsRune(f.Field, 0) {
		return false
	}
	switch f.Op {
	case "contains":
		return set == 1 && f.Text != nil && runesIn(*f.Text, 0, maxFilterRunes)
	case "regex":
		return set == 1 && f.Pattern != nil && runesIn(*f.Pattern, 1, maxPatternRunes)
	case "cmp":
		return set == 2 && f.Cmp != nil && slices.Contains(filterCmps, *f.Cmp) && num(f.Value)
	case "between":
		return set == 2 && num(f.From) && num(f.To)
	case "expr":
		return set == 1 && f.Expr != nil && runesIn(*f.Expr, 1, maxFilterRunes)
	}
	return false
}

// stateOptions checks a state timeline's options (board spec v18, #170, T21 §5; the client's
// stateOptions): at most 32 mappings, each checked by mappingIssue at the member at fault;
// showValues; rowHeight 0.5 to 1; perPage a whole number 1 to 100.
func (v *validator) stateOptions(pointer string, o Options) {
	if o.Mappings != nil {
		if len(o.Mappings) > maxMappings {
			v.add(pointer+"/mappings", optionKey("mappings"))
		} else {
			for i, m := range o.Mappings {
				if at := mappingIssue(m); at != "" {
					v.add(pointer+"/mappings/"+strconv.Itoa(i)+"/"+at, optionKey("mappings"))
				}
			}
		}
	}
	if o.ShowValues != nil {
		v.str(pointer+"/showValues", *o.ShowValues, oneOf(showValues, optionKey("showValues")))
	}
	if x := o.RowHeight; x != nil && !(*x >= minRowHeight && *x <= maxRowHeight) {
		v.add(pointer+"/rowHeight", optionKey("rowHeight"))
	}
	if x := o.PerPage; x != nil && (*x != math.Trunc(*x) || *x < 1 || *x > maxPerPage) {
		v.add(pointer+"/perPage", optionKey("perPage"))
	}
}

// mappingIssue is the member of a state timeline mapping at fault (T21-011; the client's
// mappingIssue), or "" when it is valid: a value mapping has a value only, a range a from below its
// to only, a nan mapping no member; a text is 1 to 64 runes and not blank; a state colour names a
// health state (unknown on a nan mapping) and a series colour an index 0 to 7 (not on nan).
func mappingIssue(m ValueMapping) string {
	x := m.Match
	switch x.Kind {
	case "value":
		if x.Value == nil || x.From != nil || x.To != nil {
			return "match"
		}
	case "range":
		if x.From == nil || x.To == nil || x.Value != nil || !(*x.From < *x.To) {
			return "match"
		}
	case "nan":
		if x.Value != nil || x.From != nil || x.To != nil {
			return "match"
		}
	default:
		return "match"
	}
	if n := utf8.RuneCountInString(m.Text); n < 1 || n > maxMappingTextRunes || strings.TrimSpace(m.Text) == "" {
		return "text"
	}
	c := m.Colour
	switch c.Role {
	case "state":
		if c.State == nil || !slices.Contains(healthStates, *c.State) || c.Index != nil {
			return "colour"
		}
		if x.Kind == "nan" && *c.State != "unknown" {
			return "colour"
		}
	case "series":
		if c.Index == nil || *c.Index != math.Trunc(*c.Index) || *c.Index < 0 || *c.Index > 7 || c.State != nil || x.Kind == "nan" {
			return "colour"
		}
	default:
		return "colour"
	}
	return ""
}

// lineStyleRules checks a line's style in OPTION_ORDER: a panel's vis.options, or one series' own
// (an override's set.style, board spec v34, #565).
func (v *validator) lineStyleRules(pointer string, o Options) {
	enum := func(key string, s *string, set []string) {
		if s != nil {
			v.str(pointer+"/"+key, *s, oneOf(set, optionKey(key)))
		}
	}
	// A line's fill and stacking (board spec v20, the style version, #405, T27 §6): an integer
	// opacity 0 to 100; a gradient only with it; the stack mode and its group.
	if x := o.FillOpacity; x != nil && (*x != math.Trunc(*x) || *x < 0 || *x > 100) {
		v.add(pointer+"/fillOpacity", optionKey("fillOpacity"))
	}
	if o.GradientMode != nil {
		v.str(pointer+"/gradientMode", *o.GradientMode, func(s string) string {
			if o.FillOpacity == nil || !slices.Contains(gradientModes, s) {
				return optionKey("gradientMode")
			}
			return ""
		})
	}
	enum("stack", o.Stack, stackModes)
	if o.StackGroup != nil {
		v.str(pointer+"/stackGroup", *o.StackGroup, func(s string) string {
			if !stackGroupPattern.MatchString(s) {
				return optionKey("stackGroup")
			}
			return ""
		})
	}
	v.drawStyle(pointer, o)
}

// drawStyle checks a line's draw style (board spec v22, the draw-style version, #406, T27 §6): a
// width 0 to 10 in 0.5 steps; the dash, two integers 1 to 64, only with the dash line style; a
// point size 1 to 40; a bar width 0.1 to 1.
func (v *validator) drawStyle(pointer string, o Options) {
	enum := func(key string, s *string, set []string) {
		if s != nil {
			v.str(pointer+"/"+key, *s, oneOf(set, optionKey(key)))
		}
	}
	enum("drawStyle", o.DrawStyle, drawStyles)
	if x := o.LineWidth; x != nil && (*x < 0 || *x > 10 || *x*2 != math.Trunc(*x*2)) {
		v.add(pointer+"/lineWidth", optionKey("lineWidth"))
	}
	enum("lineStyle", o.LineStyle, lineStyles)
	if o.Dash != nil {
		ok := o.LineStyle != nil && *o.LineStyle == "dash" && len(o.Dash) == 2
		for _, x := range o.Dash {
			ok = ok && x == math.Trunc(x) && x >= 1 && x <= 64
		}
		if !ok {
			v.add(pointer+"/dash", optionKey("dash"))
		}
	}
	enum("showPoints", o.ShowPoints, showPointsModes)
	if x := o.PointSize; x != nil && (*x != math.Trunc(*x) || *x < 1 || *x > 40) {
		v.add(pointer+"/pointSize", optionKey("pointSize"))
	}
	enum("transform", o.Transform, transforms)
	if x := o.BarWidth; x != nil && (*x < 0.1 || *x > 1) {
		v.add(pointer+"/barWidth", optionKey("barWidth"))
	}
	enum("barAlignment", o.BarAlignment, barAlignments)
	v.interpolation(pointer, o)
}

// interpolation checks a line's interpolation and missing data (board spec v23, the
// interpolation version, #407, T27 §6): the connect span, an integer ms >= 1, only with connect;
// the break-above, an integer ms >= 1.
func (v *validator) interpolation(pointer string, o Options) {
	if s := o.LineInterpolation; s != nil {
		v.str(pointer+"/lineInterpolation", *s, oneOf(interpolations, optionKey("lineInterpolation")))
	}
	if s := o.Nulls; s != nil {
		v.str(pointer+"/nulls", *s, oneOf(nullsModes, optionKey("nulls")))
	}
	wholeMs := func(x float64) bool { return x == math.Trunc(x) && x >= 1 }
	if x := o.ConnectBelowMs; x != nil && (o.Nulls == nil || *o.Nulls != "connect" || !wholeMs(*x)) {
		v.add(pointer+"/connectBelowMs", optionKey("connectBelowMs"))
	}
	if x := o.GapAboveMs; x != nil && !wholeMs(*x) {
		v.add(pointer+"/gapAboveMs", optionKey("gapAboveMs"))
	}
}

// lineOwn checks what only the panel sets, never one series: colour by and the tooltip.
func (v *validator) lineOwn(pointer string, o Options) {
	// The colour-by version (board spec v27, #484, T30-001): a line's key only, checked with its other keys.
	if s := o.ColourBy; s != nil {
		v.str(pointer+"/colourBy", *s, oneOf(colourSources, optionKey("colourBy")))
	}
	// The tooltip version (board spec v32, #583, T27-016): a line's key only, after colourBy; at
	// least one member, each of its set.
	if t := o.Tooltip; t != nil {
		if t.Mode == nil && t.Sort == nil {
			v.add(pointer+"/tooltip", optionKey("tooltip"))
		}
		if s := t.Mode; s != nil {
			v.str(pointer+"/tooltip/mode", *s, oneOf(tooltipModes, optionKey("tooltip")))
		}
		if s := t.Sort; s != nil {
			v.str(pointer+"/tooltip/sort", *s, oneOf(tooltipSorts, optionKey("tooltip")))
		}
	}
}

// rowLabels checks a Logs panel's row labels (board spec v12, #298): 1 to 8 unique label names
// (labelPattern), any problem reported once at the list.
func (v *validator) rowLabels(pointer string, names []string) {
	ok := len(names) >= 1 && len(names) <= maxRowLabels
	for i, n := range names {
		if !labelPattern.MatchString(n) || slices.Contains(names[:i], n) {
			ok = false
		}
	}
	if !ok {
		v.add(pointer, optionKey("rowLabels"))
	}
}

// widgetOptions checks the text and clock options (board spec v5, T24 §5.1), each present key in
// OPTION_ORDER after the data keys; mode takes the kind's values (text, or the board list's by v6).
// Zone existence is not checked here (CheckZones, on writes only).
func (v *validator) widgetOptions(pointer, kind string, o Options) {
	key := func(rule string) string { return "board.options." + rule }
	if o.Mode != nil {
		modes := markupModes
		switch kind {
		case "boardList":
			modes = boardListModes
		case "bargauge":
			modes = bargaugeModes
		case "logs":
			modes = logModes
		}
		v.str(pointer+"/mode", *o.Mode, oneOf(modes, key("mode.invalid")))
	}
	if o.Content != nil {
		v.str(pointer+"/content", *o.Content, func(s string) string {
			if len(s) > maxContentBytes {
				return key("content.tooLong")
			}
			return ""
		})
	}
	if o.Language != nil {
		code := o.Mode != nil && *o.Mode == "code"
		v.str(pointer+"/language", *o.Language, func(s string) string {
			if !code || !slices.Contains(codeLanguages, s) {
				return key("language.invalid")
			}
			return ""
		})
	}
	if o.Zones != nil {
		v.zones(pointer+"/zones", o.Zones)
	}
	if o.HourCycle != nil {
		v.str(pointer+"/hourCycle", *o.HourCycle, oneOf(hourCycles, key("hourCycle.invalid")))
	}
	if c := o.Countdown; c != nil {
		invalid := key("countdown.invalid")
		v.str(pointer+"/countdown/to", c.To, func(s string) string {
			if !validRFC3339Offset(s) {
				return invalid
			}
			return ""
		})
		v.str(pointer+"/countdown/label", c.Label, func(s string) string {
			if n := utf8.RuneCountInString(s); n < 1 || n > maxWidgetLabelLen {
				return invalid
			}
			return ""
		})
		v.str(pointer+"/countdown/after", c.After, oneOf(afterModes, invalid))
	}
}

// boardListOptions checks a board list's query, tag and limit (board spec v6, T24 §5.5), after the
// widget keys, in OPTION_ORDER. m is the mode, starred when absent: query is valid in search mode
// only ("" included), at most 100 runes without a C0 or C1 control (the gateway's validSearch, with
// no minimum); tag is a tagPattern tag, present iff the mode is tag (absent: reported at /tag); and
// limit is a whole number from 1 to 50. An invalid mode skips the mode rules: query and tag get only
// their own checks.
func (v *validator) boardListOptions(pointer string, o Options) {
	m, modeValid := "starred", true
	if o.Mode != nil {
		m, modeValid = *o.Mode, slices.Contains(boardListModes, *o.Mode)
	}
	if o.Query != nil {
		v.str(pointer+"/query", *o.Query, func(s string) string {
			if !validBoardQuery(s) || (modeValid && m != "search") {
				return optionKey("query")
			}
			return ""
		})
	}
	switch {
	case o.Tag != nil:
		v.str(pointer+"/tag", *o.Tag, func(s string) string {
			if !tagPattern.MatchString(s) || (modeValid && m != "tag") {
				return optionKey("tag")
			}
			return ""
		})
	case modeValid && m == "tag":
		v.add(pointer+"/tag", optionKey("tag"))
	}
	if x := o.Limit; x != nil && (*x != math.Trunc(*x) || *x < minBoardLimit || *x > maxBoardLimit) {
		v.add(pointer+"/limit", optionKey("limit"))
	}
}

// validBoardQuery reports whether s is at most maxBoardQueryRunes runes with no rune in U+0000–001F
// or U+007F–009F (the gateway's validSearch, without its minimum of 1).
func validBoardQuery(s string) bool {
	n := 0
	for _, r := range s {
		if r <= 0x1f || (r >= 0x7f && r <= 0x9f) {
			return false
		}
		n++
	}
	return n <= maxBoardQueryRunes
}

// zones checks a clock's zones: 1 to 12 (reported at the list), then each item's tz (” or a
// well-formed name other than Local, unique) and label (at most 64 runes).
func (v *validator) zones(pointer string, zones []Zone) {
	const invalid, duplicate = "board.options.zones.invalid", "board.options.zones.duplicate"
	if len(zones) < 1 || len(zones) > maxZones {
		v.add(pointer, invalid)
	}
	for i, z := range zones {
		zp := pointer + "/" + strconv.Itoa(i)
		v.str(zp+"/tz", z.TZ, func(s string) string {
			switch {
			case s != "" && (len(s) > maxZoneNameBytes || !tzName.MatchString(s) || s == "Local"):
				return invalid
			case slices.ContainsFunc(zones[:i], func(e Zone) bool { return e.TZ == s }):
				return duplicate
			}
			return ""
		})
		v.str(zp+"/label", z.Label, func(s string) string {
			if utf8.RuneCountInString(s) > maxWidgetLabelLen {
				return invalid
			}
			return ""
		})
	}
}

// validRFC3339Offset reports whether s is an RFC 3339 date-time with an offset (Z or ±hh:mm) that
// names a real time: month 1–12, day 1 to the month's length (29 February in leap years only), hour
// 0–23, minute and second 0–59, offset at most 23:59. The client's isRfc3339Offset is the same.
func validRFC3339Offset(s string) bool {
	m := rfc3339Offset.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	n := func(i int) int {
		if m[i] == "" {
			return 0
		}
		x, _ := strconv.Atoi(m[i]) // two or four digits: the pattern matched
		return x
	}
	year, month, day := n(1), n(2), n(3)
	if month < 1 || month > 12 || day < 1 || day > daysIn(year, month) {
		return false
	}
	return n(4) <= 23 && n(5) <= 59 && n(6) <= 59 && n(9) <= 23 && n(10) <= 59
}

// daysIn is the number of days of month (1–12) in year, Gregorian.
func daysIn(year, month int) int {
	switch month {
	case 2:
		if year%4 == 0 && (year%100 != 0 || year%400 == 0) {
			return 29
		}
		return 28
	case 4, 6, 9, 11:
		return 30
	}
	return 31
}
