// Package spec is the board spec (plan #61 §3.4; v2 by plan #64 Part B §3.1, v3 by #173 Part 1, v4 by
// #215, v5 by #198 Part 1, v6 by #216 Part 1, v7 by #234 Part 1, v8 by #290, v9 by #289, v10 by #204, v11 by #295, v12 by #298, v13 by #294, v14 by #292,
// v15 by #204, v16 by #370, v17 by #372, v18 by #170, v19 by #414, v20 by #405, v21 by #208, v22 by
// #406, v23 by #407, v24 by #408, v25, the table-instant version, v26 by #430, v27 by #484, v28 by #543, v29 by #551, v30 by #434, v31 by #421): strict,
// presence-aware decoding, validation with JSON-pointer field errors, the upcaster entry point
// (T11 §4.0), canonical JSON and the RFC 6902 patch recorded in the audit trail (T11-006).
package spec

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
)

// BoardSchemaVersion is the current board spec version, stored in board_versions.schema_version:
// 2 adds vis.thresholds and vis.legend (#64 Part B); 3 adds vis.options and the kinds barchart and
// pie (#173); 4 adds tags (#215, T24-029); 5 adds widgets: query optional, the kinds text and clock
// and their options (#198 Part 1, T24-003); 6 adds the board list widget, the kind boardList and its
// options (#216 Part 1, T24 §5.5); 7 adds the geomap, the kind geomap and its options (#234 Part 1,
// T24 §5.15); 8, the units version, adds vis.unit (#290, T22 §6.2); 9, the variables version,
// adds variables (#289, IA-006); 10, the legend-name version, adds vis.legendFormat (#204, T22-001);
// 11, the legend-list version, adds the legend mode list with its placement and value (#295,
// VIZ-057); 12, the log-display version, adds a Logs panel's options wrap, order, rowLabels and
// level (#298); 13, the refresh-zone version, adds the board's refresh and timeZone (#294); 14, the
// stat-instant version, adds a stat's options.queryType (#292, T22-020); 15, the multi-query
// version, adds a data panel's queries A to D (#204, SRF-030, T22 §6.6); 16, the log-view version,
// adds a Logs panel's options minimap and prettify (#370, T26 §5.3); 17, the log-dedupe version,
// adds a Logs panel's option dedupe (#372, T26 §5.3); 18, the state-timeline version, adds vis.kind
// stateTimeline with its options mappings, showValues, rowHeight and perPage (#170, T21 §5); 19, the
// table version, adds the kinds table and bargauge and their options (#414, T22 §4.7.8); 20, the
// style version, adds a line's options fillOpacity, gradientMode, stack and stackGroup (#405, T27
// §6); 21, the histogram version, adds vis.kind histogram with its options binMode, binCount,
// binWidth, scale, groupMode and cumulative (#208, T21 §5); 22, the draw-style version, adds a
// line's options drawStyle, lineWidth, lineStyle, dash, showPoints, pointSize, transform, barWidth
// and barAlignment (#406, T27 §6); 23, the interpolation version, adds a line's options
// lineInterpolation, nulls, connectBelowMs and gapAboveMs (#407, T27 §6); 24, the axes version,
// adds a panel's vis.axes (#408, T27 §6); 25, the table-instant version, adds a table's
// options.queryType (T22-020); 26, the gauge version, adds the kinds gauge and bullet with their
// options target and bands (#430, T22 §4.8.2); 27, the colour-by version, adds a line's option
// colourBy (#484, T30 §6); 28, the rank version, adds a PromQL query's and ref's rankBy (#543,
// SRF-079, T24 §5.0); 29, the instant-kinds version, adds options.queryType to the kinds barchart,
// pie, bargauge and histogram (#551, T22-020); 30, the grouped-bars version, adds a bar chart's
// options groupBy and groupMode (#434, T22 §4.9.2); 31, the field-config version, adds a line's
// and stat's vis.fields (#421, T28 §6); 32, the tooltip version, adds a line's options.tooltip,
// its mode and sort (#583, T27-016); 33, the log-patterns version, adds a Logs panel's options
// mode (lines or patterns) and patternBaseline (#376, T26 §5.3); 34, the field-style version,
// adds a line override's set.style (#565, T28 §6); 35, the pie-style version, adds a pie's
// options.pieStyle (T22 §6.5.3); 36, the table-fields version, adds a table's vis.fields and the
// date units of its columns (#888, T28 §6); 37, the min-step version, adds a query's dataInterval and a
// data panel's minStep (#888, ADR-0092); 38, the all-listed version, adds a variable's allMode (#888,
// SRF-017); 39, the tile-fields version, adds vis.fields to the kinds gauge, bullet, bargauge, barchart
// and pie (#565, T28 §6); 40, the description version, adds a panel's description (#888, VIZ-152);
// 41, the legend-table version, adds a legend table's placement and columns and the first sort of a
// table or a list (#888, T22-019); 42, the field-colour version, adds the colour of its own of a series,
// tile, bar or slice (#888, T28-004); 43, the field-mappings version, adds vis.fields' value mappings
// (#423, T28-005); 44, the field-thresholds version, adds a field's own thresholds and thresholds in percent
// (#422, T28-003); 45, the colour-by-value version, adds the colour by value of a bar gauge's bars, and a colour for all
// of them (#422, T28-004); 46, the text version, adds the variable kind text and its pattern (#888, SRF-017); 47, the
// shown version, adds a data panel's vis.shown (VIZ-153). Each version is a subset of the next.
const BoardSchemaVersion int64 = 47 // adds vis.shown, how many of its series a panel shows, the shown version (VIZ-153)

// Board is a board spec. Panels are the ungrouped panels drawn above the sections. Tags are 0 to
// 16 unique AnnotationTags in their order; an empty list is the same as none (no key).
type Board struct {
	Title string     `json:"title"`
	Time  *TimeRange `json:"time,omitempty"`
	// Refresh and TimeZone are what the board opens with (board spec v13, the refresh-zone
	// version, #294): an interval of refreshIntervals, and "browser" or a zone of this build.
	Refresh   *string    `json:"refresh,omitempty"`
	TimeZone  *string    `json:"timeZone,omitempty"`
	Tags      []string   `json:"tags,omitempty"`
	Variables []Variable `json:"variables,omitempty"`
	Panels    []Panel    `json:"panels"`
	Sections  []Section  `json:"sections"`
}

// Variable is a board variable (board spec v9, #289 §3.1): kind query (values from Query),
// custom (Values), constant (one value) or, from board spec v46, text (what the viewer types). Which
// optional keys a kind takes is validateVariables'.
// Default is in the address encoding: ["$__all"] is All, a literal starting with $ has one more.
type Variable struct {
	Name       string   `json:"name"`
	Label      string   `json:"label"`
	Kind       string   `json:"kind"`
	Query      *Query   `json:"query,omitempty"`
	Values     []string `json:"values,omitempty"`
	Multi      *bool    `json:"multi,omitempty"`
	IncludeAll *bool    `json:"includeAll,omitempty"`
	AllValue   *string  `json:"allValue,omitempty"`
	// AllMode is what All means (board spec v38, the all-listed version): "listed" is the values
	// that the variable lists; absent, All is its pattern, AllValue or ".*".
	AllMode *string  `json:"allMode,omitempty"`
	Default []string `json:"default,omitempty"`
	Sort    *string  `json:"sort,omitempty"`
	Refresh *string  `json:"refresh,omitempty"`
	// Pattern is whether the text of a text variable is a regular expression (board spec v46, the text
	// version); absent, it is matched as it is written.
	Pattern *bool `json:"pattern,omitempty"`
}

// TimeRange is the board's saved time range: relative (now, now/d, now-6h) or RFC 3339.
type TimeRange struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// Section is a titled group of panels with its own grid; a collapsed section renders and queries
// nothing.
type Section struct {
	ID        string  `json:"id"`
	Title     string  `json:"title"`
	Collapsed bool    `json:"collapsed"`
	Panels    []Panel `json:"panels"`
}

// Panel is one panel of a grid. A data panel has a Query, or from board spec v15 Queries (2 to 4
// refs); a widget (text, clock, boardList) has neither.
type Panel struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	// Description says what the panel shows (board spec v40, the description version, VIZ-152): Markdown
	// written by people, 1 to 2,000 code points without control characters but tab and line feed.
	Description *string `json:"description,omitempty"`
	Grid        Grid    `json:"grid"`
	Query       *Query  `json:"query,omitempty"`
	// Queries are a data panel's refs A to D (board spec v15, the multi-query version, #204).
	Queries []PanelQueryRef `json:"queries,omitempty"`
	// MinStep is a data panel's minimum step (board spec v37, the min-step version, ADR-0092): a
	// duration from 15 s to 1 d, or one variable that holds one.
	MinStep *string `json:"minStep,omitempty"`
	Vis     Vis     `json:"vis"`
}

// PanelQueryRef is one query of a multi-query panel (board spec v15): Ref A to D, Lang promql,
// logql or expression, its Text and an optional LegendFormat for its series.
type PanelQueryRef struct {
	Ref          string  `json:"ref"`
	Lang         string  `json:"lang"`
	Text         string  `json:"text"`
	LegendFormat *string `json:"legendFormat,omitempty"`
	// RankBy is a PromQL ref's stable top-k statistic (board spec v28, the rank version, #543,
	// SRF-079): mean (absent), max, p95, last or step.
	RankBy *string `json:"rankBy,omitempty"`
	// DataInterval is how often the ref's data arrives (board spec v37, the min-step version,
	// ADR-0092), as Panel.MinStep; an expression has none.
	DataInterval *string `json:"dataInterval,omitempty"`
}

// Grid is a panel's position in its grid of 12 columns: column X, row Y, W columns, H rows.
type Grid struct {
	X int `json:"x"`
	Y int `json:"y"`
	W int `json:"w"`
	H int `json:"h"`
}

// Query is a panel's query: Lang promql or logql.
type Query struct {
	Lang string `json:"lang"`
	Text string `json:"text"`
	// RankBy is a PromQL query's stable top-k statistic (board spec v28, the rank version, #543,
	// SRF-079): mean (absent), max, p95, last or step.
	RankBy *string `json:"rankBy,omitempty"`
	// DataInterval is how often the query's data arrives (board spec v37, the min-step version,
	// ADR-0092), as Panel.MinStep.
	DataInterval *string `json:"dataInterval,omitempty"`
}

// Vis is a panel's visualisation: auto, line, bars, heatmap, stat, logs, barchart, pie or geomap
// (data panels), or the widgets text, clock and boardList. Unit is a data panel's unit (board spec
// v8); LegendFormat its series name template (board spec v10).
type Vis struct {
	Kind       string      `json:"kind"`
	Thresholds *Thresholds `json:"thresholds,omitempty"`
	Legend     *Legend     `json:"legend,omitempty"`
	Unit       *PanelUnit  `json:"unit,omitempty"`
	// LegendFormat is a data panel's series name template, {{label}} replaced by the series'
	// label value (board spec v10, the legend-name version, #204).
	LegendFormat *string `json:"legendFormat,omitempty"`
	// Shown is how many of its series a data panel shows at first (board spec v47, the shown version, VIZ-153): the highest 10, 20,
	// 50 or 100, or the range of all; none is all of them. A kind without such a choice shows all whatever it is.
	Shown   *string  `json:"shown,omitempty"`
	Options *Options `json:"options,omitempty"`
	// Axes are the value axes (board spec v24, the axes version, #408, T27 §6): line and bars
	// take both, a heatmap its left axis's scale only.
	Axes *Axes `json:"axes,omitempty"`
	// Fields are the field defaults and overrides (board spec v31, the field-config version, #421,
	// T28 §6) of the kinds of fieldKindProps.
	Fields *FieldConfig `json:"fields,omitempty"`
}

// Axes are a panel's value axes (board spec v24, T27 §6): the left and the right.
type Axes struct {
	Left  *Axis `json:"left,omitempty"`
	Right *Axis `json:"right,omitempty"`
}

// Axis is one value axis (T27-006): its scale, soft and hard limits, label, tick decimals and
// placement (auto or hidden).
type Axis struct {
	Scale     *AxisScale `json:"scale,omitempty"`
	SoftMin   *float64   `json:"softMin,omitempty"`
	SoftMax   *float64   `json:"softMax,omitempty"`
	Min       *float64   `json:"min,omitempty"`
	Max       *float64   `json:"max,omitempty"`
	Label     *string    `json:"label,omitempty"`
	Decimals  *float64   `json:"decimals,omitempty"`
	Placement *string    `json:"placement,omitempty"`
}

// AxisScale is an axis's scale (T27-006): linear, log with Base 2 or 10, or symlog with an
// optional LinearThreshold (default 1).
type AxisScale struct {
	Kind            string   `json:"kind"`
	Base            *float64 `json:"base,omitempty"`
	LinearThreshold *float64 `json:"linearThreshold,omitempty"`
}

// PanelUnit is a panel's unit (board spec v8, the units version; T22-015, T22-016): an ID of
// unitIDs and, for custom only, its Suffix.
type PanelUnit struct {
	ID     string  `json:"id"`
	Suffix *string `json:"suffix,omitempty"`
}

// visJSON is Vis with its options kept raw (UnmarshalJSON).
type visJSON struct {
	Kind         string          `json:"kind"`
	Thresholds   *Thresholds     `json:"thresholds"`
	Legend       *Legend         `json:"legend"`
	Unit         *PanelUnit      `json:"unit"`
	LegendFormat *string         `json:"legendFormat"`
	Shown        *string         `json:"shown"`
	Options      json.RawMessage `json:"options"`
	Axes         *Axes           `json:"axes"`
	Fields       *FieldConfig    `json:"fields"`
}

// UnmarshalJSON decodes a vis whose shape is clean. The shape pass checks options only for a kind
// in visKinds, so the options of any other kind are not decoded: Validate reports that kind, and
// the spec is refused.
func (v *Vis) UnmarshalJSON(b []byte) error {
	var r visJSON
	if err := json.Unmarshal(b, &r); err != nil {
		return err
	}
	*v = Vis{Kind: r.Kind, Thresholds: r.Thresholds, Legend: r.Legend, Unit: r.Unit, LegendFormat: r.LegendFormat,
		Shown: r.Shown, Axes: r.Axes, Fields: r.Fields}
	if len(r.Options) == 0 || !slices.Contains(visKinds, r.Kind) {
		return nil
	}
	return json.Unmarshal(r.Options, &v.Options)
}

// Options are a panel's vis.options (board spec v3, T22 §6.1; the widget keys by v5, T24 §5.1; the
// board list keys by v6, T24 §5.5, which shares sort with the charts and mode with text): one
// optional key per field, in OPTION_ORDER. Which keys a kind allows is the shape pass's
// (optionShape); the values are Validate's (board.options.<key>.<rule>).
type Options struct {
	Reducer        *string  `json:"reducer,omitempty"`
	BaselineOffset *string  `json:"baselineOffset,omitempty"`
	CategoryBy     *string  `json:"categoryBy,omitempty"`
	Sort           *Sort    `json:"sort,omitempty"`
	Orientation    *string  `json:"orientation,omitempty"`
	ValueLabels    *bool    `json:"valueLabels,omitempty"`
	Min            *float64 `json:"min,omitempty"`
	Max            *float64 `json:"max,omitempty"`
	Donut          *bool    `json:"donut,omitempty"`
	Labels         *string  `json:"labels,omitempty"`
	Parts          *bool    `json:"parts,omitempty"`
	Layout         *string  `json:"layout,omitempty"`
	ColourMode     *string  `json:"colourMode,omitempty"`
	TextMode       *string  `json:"textMode,omitempty"`
	GraphMode      *string  `json:"graphMode,omitempty"`
	// Text (v5): markdown or code, the content, the code language.
	Mode     *string `json:"mode,omitempty"`
	Content  *string `json:"content,omitempty"`
	Language *string `json:"language,omitempty"`
	// Clock (v5): 1 to 12 zones, the hour cycle, seconds and date, an optional countdown.
	Zones     []Zone     `json:"zones,omitempty"`
	HourCycle *string    `json:"hourCycle,omitempty"`
	Seconds   *bool      `json:"seconds,omitempty"`
	Date      *bool      `json:"date,omitempty"`
	Countdown *Countdown `json:"countdown,omitempty"`
	// Board list (v6): the search text, the tag, the row limit.
	Query *string  `json:"query,omitempty"`
	Tag   *string  `json:"tag,omitempty"`
	Limit *float64 `json:"limit,omitempty"` // a JSON number; the rules pass requires an integer 1–50
	// Geomap (v7, T24 §5.15): where a series is, the marker sizes, the colour, the groups, the
	// symbol, clustering, wheel zoom and the stored view. A null groupBy or view decodes to nil.
	Location  *GeoLocation `json:"location,omitempty"`
	Size      *GeoSize     `json:"size,omitempty"`
	Colour    *string      `json:"colour,omitempty"`
	GroupBy   *string      `json:"groupBy,omitempty"`
	Symbol    *string      `json:"symbol,omitempty"`
	Cluster   *bool        `json:"cluster,omitempty"`
	WheelZoom *bool        `json:"wheelZoom,omitempty"`
	View      *GeoView     `json:"view,omitempty"`
	// Logs (v12, the log-display version, #298): wrap lines, the order (newest or oldest), the
	// stream labels shown on each row (1 to 8 unique label names) and the level display (tag or
	// none).
	Wrap      *bool    `json:"wrap,omitempty"`
	Order     *string  `json:"order,omitempty"`
	RowLabels []string `json:"rowLabels,omitempty"`
	Level     *string  `json:"level,omitempty"`
	// Stat (v14, the stat-instant version, #292) and table (v25, the table-instant version): range
	// (default) or instant.
	QueryType *string `json:"queryType,omitempty"`
	// Logs (v16, the log-view version, #370): the minimap column (true when absent) and Prettify
	// JSON (false when absent).
	Minimap  *bool `json:"minimap,omitempty"`
	Prettify *bool `json:"prettify,omitempty"`
	// Logs (v17, the log-dedupe version, #372): off (default), exact, numbers or signature.
	Dedupe *string `json:"dedupe,omitempty"`
	// Logs (v33, the log-patterns version, #376): the patterns baseline, prev, 1d or 7d (default);
	// the view is Mode (lines, the default, or patterns).
	PatternBaseline *string `json:"patternBaseline,omitempty"`
	// State timeline (v18, the state-timeline version, #170; T21 §5): value mappings (at most 32,
	// first match wins), when to draw value texts (auto, always or never), the bar's share of a row
	// (0.5 to 1) and rows per page (a whole number 1 to 100).
	Mappings   []ValueMapping `json:"mappings,omitempty"`
	ShowValues *string        `json:"showValues,omitempty"`
	RowHeight  *float64       `json:"rowHeight,omitempty"`
	PerPage    *float64       `json:"perPage,omitempty"`
	// Table (v19, the table version, #414, T22 §4.7.8): series or time rows, the reducers of a
	// range, the join labels, the columns, the filters, the footer scope and the frozen columns.
	// The bar gauge's track (v19).
	Rows        *string       `json:"rows,omitempty"`
	Reducers    []string      `json:"reducers,omitempty"`
	JoinBy      []string      `json:"joinBy,omitempty"`
	Columns     []TableColumn `json:"columns,omitempty"`
	Filters     []TableFilter `json:"filters,omitempty"`
	FooterScope *string       `json:"footerScope,omitempty"`
	Frozen      *float64      `json:"frozen,omitempty"` // a JSON number; the rules pass requires 0–3
	Track       *bool         `json:"track,omitempty"`
	// Line (v20, the style version, #405, T27 §6): the fill opacity (an integer 0 to 100; absent =
	// auto), its gradient (only with an opacity), the stack mode and the stack group.
	FillOpacity  *float64 `json:"fillOpacity,omitempty"`
	GradientMode *string  `json:"gradientMode,omitempty"`
	Stack        *string  `json:"stack,omitempty"`
	StackGroup   *string  `json:"stackGroup,omitempty"`
	// Histogram (v21, the histogram version, #208; T21 §5): the bins (auto, count or width), the
	// bin count (a whole number 1 to 200, only with count), the bin width (0 < w <= 1e15, required
	// with width, never with a log scale), the value axis (linear or log), stacked or overlaid
	// groups (GroupBy above names the label) and the cumulative curve (none, cdf or ecdf). A bar
	// chart's GroupBy and GroupMode (grouped, stacked or percent) are v30's, the grouped-bars
	// version (#434, T22 §4.9.2).
	BinMode    *string  `json:"binMode,omitempty"`
	BinCount   *float64 `json:"binCount,omitempty"`
	BinWidth   *float64 `json:"binWidth,omitempty"`
	Scale      *string  `json:"scale,omitempty"`
	GroupMode  *string  `json:"groupMode,omitempty"`
	Cumulative *string  `json:"cumulative,omitempty"`
	// Line (v22, the draw-style version, #406, T27 §6): the draw style, the stroke's width (0 to
	// 10 in 0.5 steps), style and dash (two integers 1 to 64, only with the dash style), when the
	// points show and their size (an integer 1 to 40), the negative-Y transform, and the bars draw
	// style's bar width (0.1 to 1) and alignment.
	DrawStyle    *string   `json:"drawStyle,omitempty"`
	LineWidth    *float64  `json:"lineWidth,omitempty"`
	LineStyle    *string   `json:"lineStyle,omitempty"`
	Dash         []float64 `json:"dash,omitempty"`
	ShowPoints   *string   `json:"showPoints,omitempty"`
	PointSize    *float64  `json:"pointSize,omitempty"`
	Transform    *string   `json:"transform,omitempty"`
	BarWidth     *float64  `json:"barWidth,omitempty"`
	BarAlignment *string   `json:"barAlignment,omitempty"`
	// Line (v23, the interpolation version, #407, T27 §6): how the line joins its samples, what it
	// draws at a missing value and the longest NaN run connect bridges (an integer ms >= 1, only
	// with connect), and the longest join before it breaks (an integer ms >= 1).
	LineInterpolation *string  `json:"lineInterpolation,omitempty"`
	Nulls             *string  `json:"nulls,omitempty"`
	ConnectBelowMs    *float64 `json:"connectBelowMs,omitempty"`
	GapAboveMs        *float64 `json:"gapAboveMs,omitempty"`
	// Gauge and bullet (v26, the gauge version, #430, T22 §4.8.2): a bullet's (or an auto panel's)
	// target, |v| <= 1e15 and inside [min, max] when both are set, and a gauge's band ring.
	Target *float64 `json:"target,omitempty"`
	Bands  *bool    `json:"bands,omitempty"`
	// Line (v27, the colour-by version, #484, T30-001): what colours the line, auto (the default),
	// series, value or thresholds.
	ColourBy *string `json:"colourBy,omitempty"`
	// Line (v32, the tooltip version, #583, T27-016): the tooltip's mode and sort; at least one
	// member.
	Tooltip *TooltipOptions `json:"tooltip,omitempty"`
	// Pie (v35, the pie-style version, T22 §6.5.3): clean, dial, raised or 3d; absent = dial.
	PieStyle *string `json:"pieStyle,omitempty"`
}

// TooltipOptions is a line's options.tooltip (v32, #583, T27-016): absent members are the
// defaults, mode all and sort desc.
type TooltipOptions struct {
	Mode *string `json:"mode,omitempty"`
	Sort *string `json:"sort,omitempty"`
}

// Sort is options.sort: a name (every kind but the table) or a table's 1 to 3 keys (v19). The
// shape pass has typed it per kind, so exactly one is set.
type Sort struct {
	Name *string
	Keys []SortKey
}

// SortKey is one key of a table's sort (v19).
type SortKey struct {
	Field string `json:"field"`
	Dir   string `json:"dir"`
}

// UnmarshalJSON decodes a name or an array of keys.
func (s *Sort) UnmarshalJSON(b []byte) error {
	if len(b) > 0 && b[0] == '[' {
		s.Keys = []SortKey{}
		return json.Unmarshal(b, &s.Keys)
	}
	return json.Unmarshal(b, &s.Name)
}

// MarshalJSON encodes the name or the keys.
func (s Sort) MarshalJSON() ([]byte, error) {
	if s.Name != nil {
		return json.Marshal(*s.Name)
	}
	return json.Marshal(s.Keys)
}

// TableColumn is one entry of a table's columns (v19): the field id, the width in CSS px (48–800),
// hidden, the cell type, the alignment, wrap and the footer calculation.
type TableColumn struct {
	Field  string     `json:"field"`
	Width  *float64   `json:"width,omitempty"`
	Hidden *bool      `json:"hidden,omitempty"`
	Cell   *TableCell `json:"cell,omitempty"`
	Align  *string    `json:"align,omitempty"`
	Wrap   *bool      `json:"wrap,omitempty"`
	Footer *string    `json:"footer,omitempty"`
}

// TableCell is a column's cell type (T22-025) and the members its type takes.
type TableCell struct {
	Type  string  `json:"type"`
	Mode  *string `json:"mode,omitempty"`
	Row   *bool   `json:"row,omitempty"`
	URL   *string `json:"url,omitempty"`
	Label *string `json:"label,omitempty"`
	Pivot *string `json:"pivot,omitempty"`
}

// TableFilter is one of a table's filters (v19, T22 §4.7.2 ColumnFilter): the field, the operator
// and its operands.
type TableFilter struct {
	Field   string   `json:"field"`
	Op      string   `json:"op"`
	Text    *string  `json:"text,omitempty"`
	Pattern *string  `json:"pattern,omitempty"`
	Cmp     *string  `json:"cmp,omitempty"`
	Value   *float64 `json:"value,omitempty"`
	From    *float64 `json:"from,omitempty"`
	To      *float64 `json:"to,omitempty"`
	Expr    *string  `json:"expr,omitempty"`
}

// ValueMapping is one state timeline value mapping (T21-011).
type ValueMapping struct {
	Match  MappingMatch  `json:"match"`
	Text   string        `json:"text"`
	Colour MappingColour `json:"colour"`
}

// MappingMatch is what a value mapping matches: a value, a range [From, To) or no data (nan).
type MappingMatch struct {
	Kind  string   `json:"kind"`
	Value *float64 `json:"value,omitempty"`
	From  *float64 `json:"from,omitempty"`
	To    *float64 `json:"to,omitempty"`
}

// MappingColour is a mapping's colour: a health state, or a series colour index 0 to 7.
type MappingColour struct {
	Role  string   `json:"role"`
	State *string  `json:"state,omitempty"`
	Index *float64 `json:"index,omitempty"` // a JSON number; the rules pass requires an integer 0–7
}

// GeoLocation is a geomap's location option (T24 §5.11 LocationOption): Mode auto, coords (Lat and
// Lon label keys), geohash (Field) or lookup (Field, Gazetteer and, for region only, Country).
type GeoLocation struct {
	Mode      string  `json:"mode"`
	Lat       *string `json:"lat,omitempty"`
	Lon       *string `json:"lon,omitempty"`
	Field     *string `json:"field,omitempty"`
	Gazetteer *string `json:"gazetteer,omitempty"`
	Country   *string `json:"country,omitempty"`
}

// GeoSize is a geomap's marker size: By value or fixed, the radii Min and Max in CSS px (defaults
// value, 4 and 20).
type GeoSize struct {
	By  *string  `json:"by,omitempty"`
	Min *float64 `json:"min,omitempty"`
	Max *float64 `json:"max,omitempty"`
}

// GeoView is a geomap's stored view (ADR-0027): the centre and the zoom.
type GeoView struct {
	Lat  float64 `json:"lat"`
	Lon  float64 `json:"lon"`
	Zoom float64 `json:"zoom"`
}

// Zone is one zone of a clock: TZ is "" (the Context zone) or an IANA name; Label "" shows the
// city.
type Zone struct {
	TZ    string `json:"tz"`
	Label string `json:"label"`
}

// Countdown is a clock's countdown: To is RFC 3339 with an offset, Label 1 to 64 runes, After
// countUp or hide.
type Countdown struct {
	To    string `json:"to"`
	Label string `json:"label"`
	After string `json:"after"`
}

// Thresholds are a panel's threshold steps (1 to 8, distinct values), or those of one of its fields; Direction
// is above (worse when the value is at or above a step) or below. The steps are values, or with Mode percent
// (board spec v44, the field-thresholds version, #422) percents, 0 to 100, of a field's own limits (T28-003).
type Thresholds struct {
	Direction string          `json:"direction"`
	Mode      *string         `json:"mode,omitempty"`
	Steps     []ThresholdStep `json:"steps"`
}

// ThresholdStep is one threshold: a value (0, or 1e-9 <= |value| <= 1e15), a state (watch,
// degraded or failing) and a label of at most 200 runes ("" = the value as text).
type ThresholdStep struct {
	Value float64 `json:"value"`
	State string  `json:"state"`
	Label string  `json:"label"`
}

// Legend is a panel's legend; Mode is table, list or hidden. A list legend (board spec v11, the
// legend-list version, #295) may set Placement (bottom or right; bottom when absent) and Value
// (last or none; last when absent). From board spec v41, the legend-table version (T22-019), a table
// may set Placement and Columns (1 to 4 of min, mean, max and last, none twice; mean, max and last
// when absent), and a table or a list Sort. Hidden has none of them.
type Legend struct {
	Mode      string      `json:"mode"`
	Placement *string     `json:"placement,omitempty"`
	Value     *string     `json:"value,omitempty"`
	Columns   []string    `json:"columns,omitempty"`
	Sort      *LegendSort `json:"sort,omitempty"`
}

// LegendSort is what a legend is first sorted by: By is series (the name) or a column, shown or not;
// Order is asc or desc. Absent: the order of the answer.
type LegendSort struct {
	By    string `json:"by"`
	Order string `json:"order"`
}

// ErrSchemaTooNew is returned for a spec written by a newer server (rolling upgrade, N+1).
var ErrSchemaTooNew = errors.New("spec: schema version is newer than this server")

// ErrSchemaVersion is returned for a schema version below 1.
var ErrSchemaVersion = errors.New("spec: invalid schema version")

// FieldError is one problem: a JSON pointer into the spec and a message key the client
// translates.
type FieldError struct{ Pointer, MessageKey string }

// ValidationError lists the problems of a spec in document order, at most 50.
type ValidationError struct{ Fields []FieldError }

func (e *ValidationError) Error() string { return "invalid board" }

// maxFieldErrors bounds the field errors of one spec.
const maxFieldErrors = 50

// ParseBoard strictly decodes a spec of the current version and validates it: exact keys, every
// key present, no null, no duplicate key, integer grid values and no trailing data (shape.go),
// then the semantic rules (validate.go). Every problem is a *ValidationError. It never asks whether a
// clock's zone exists (a stored head is always readable); ParseNewBoard does.
func ParseBoard(raw []byte) (Board, error) {
	if fields := checkShape(raw); len(fields) > 0 {
		return Board{}, &ValidationError{Fields: fields}
	}
	var b Board
	if err := json.Unmarshal(raw, &b); err != nil {
		// The shape pass accepted raw, so this cannot happen; report it as invalid JSON anyway.
		return Board{}, &ValidationError{Fields: []FieldError{{Pointer: "", MessageKey: keyInvalid}}}
	}
	if err := b.Validate(); err != nil {
		return Board{}, err
	}
	return b, nil
}

// DecodeBoard decodes a stored spec of schemaVersion into the current version (the upcaster, T11
// §4.0): DecodeBoardUpTo with BoardSchemaVersion.
func DecodeBoard(raw []byte, schemaVersion int64) (Board, error) {
	return DecodeBoardUpTo(raw, schemaVersion, BoardSchemaVersion)
}

// DecodeBoardUpTo decodes a stored spec of schemaVersion when schemaMax is the newest version the
// caller reads. Versions 1 to 33 decode unchanged (each is a subset of the next: the identity upcast); a
// version above schemaMax returns ErrSchemaTooNew and a version below 1 ErrSchemaVersion. With
// schemaMax 1 it decodes as the previous release did (plan #64 Part B §4.7).
func DecodeBoardUpTo(raw []byte, schemaVersion, schemaMax int64) (Board, error) {
	switch {
	case schemaVersion < 1:
		return Board{}, fmt.Errorf("%w: %d", ErrSchemaVersion, schemaVersion)
	case schemaVersion > schemaMax:
		return Board{}, fmt.Errorf("%w: %d", ErrSchemaTooNew, schemaVersion)
	}
	b, err := ParseBoard(raw)
	if err != nil {
		return Board{}, fmt.Errorf("spec: stored board: %w", err)
	}
	return b, nil
}
