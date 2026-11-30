// Package spec is the board spec (plan #61 §3.4; v2 by plan #64 Part B §3.1, v3 by #173 Part 1, v4 by
// #215, v5 by #198 Part 1, v6 by #216 Part 1, v7 by #234 Part 1, v8 by #290, v9 by #289, v10 by #204, v11 by #295, v12 by #298, v13 by #294, v14 by #292,
// v15 by #204, v20 by #405, v22 by #406, v24 by #407, v25 by #408): strict,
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
// version, adds a data panel's queries A to D (#204, SRF-030, T22 §6.6); 20, the style version, adds a
// line's options fillOpacity, gradientMode, stack and stackGroup (#405, T27 §6; 16 to 19 are held by
// other work in flight, so this version stacks on them); 22, the draw-style version, adds a line's
// options drawStyle, lineWidth, lineStyle, dash, showPoints, pointSize, transform, barWidth and
// barAlignment (#406, T27 §6; 21 is held by other work in flight); 24, the interpolation version,
// adds a line's options lineInterpolation, nulls, connectBelowMs and gapAboveMs (#407, T27 §6; 23
// is held by other work in flight); 25, the axes version, adds a panel's vis.axes (#408, T27 §6).
// Each version is a subset of the next.
const BoardSchemaVersion int64 = 25 // adds a panel's value axes (#408)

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
// custom (Values) or constant (one value). Which optional keys a kind takes is validateVariables'.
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
	Default    []string `json:"default,omitempty"`
	Sort       *string  `json:"sort,omitempty"`
	Refresh    *string  `json:"refresh,omitempty"`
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
	Grid  Grid   `json:"grid"`
	Query *Query `json:"query,omitempty"`
	// Queries are a data panel's refs A to D (board spec v15, the multi-query version, #204).
	Queries []PanelQueryRef `json:"queries,omitempty"`
	Vis     Vis             `json:"vis"`
}

// PanelQueryRef is one query of a multi-query panel (board spec v15): Ref A to D, Lang promql,
// logql or expression, its Text and an optional LegendFormat for its series.
type PanelQueryRef struct {
	Ref          string  `json:"ref"`
	Lang         string  `json:"lang"`
	Text         string  `json:"text"`
	LegendFormat *string `json:"legendFormat,omitempty"`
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
	LegendFormat *string  `json:"legendFormat,omitempty"`
	Options      *Options `json:"options,omitempty"`
	// Axes are the value axes (board spec v25, the axes version, #408, T27 §6): line and bars
	// take both, a heatmap its left axis's scale only.
	Axes *Axes `json:"axes,omitempty"`
}

// Axes are a panel's value axes (board spec v25, T27 §6): the left and the right.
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
	Options      json.RawMessage `json:"options"`
	Axes         *Axes           `json:"axes"`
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
		Axes: r.Axes}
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
	Sort           *string  `json:"sort,omitempty"`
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
	// Stat (v14, the stat-instant version, #292): range (default) or instant.
	QueryType *string `json:"queryType,omitempty"`
	// Line (v20, the style version, #405, T27 §6): the fill opacity (an integer 0 to 100; absent =
	// auto), its gradient (only with an opacity), the stack mode and the stack group.
	FillOpacity  *float64 `json:"fillOpacity,omitempty"`
	GradientMode *string  `json:"gradientMode,omitempty"`
	Stack        *string  `json:"stack,omitempty"`
	StackGroup   *string  `json:"stackGroup,omitempty"`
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
	// Line (v24, the interpolation version, #407, T27 §6): how the line joins its samples, what it
	// draws at a missing value and the longest NaN run connect bridges (an integer ms >= 1, only
	// with connect), and the longest join before it breaks (an integer ms >= 1).
	LineInterpolation *string  `json:"lineInterpolation,omitempty"`
	Nulls             *string  `json:"nulls,omitempty"`
	ConnectBelowMs    *float64 `json:"connectBelowMs,omitempty"`
	GapAboveMs        *float64 `json:"gapAboveMs,omitempty"`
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

// Thresholds are a panel's absolute threshold steps (1 to 8, distinct values); Direction is above
// (worse when the value is at or above a step) or below.
type Thresholds struct {
	Direction string          `json:"direction"`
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
// (last or none; last when absent); the other modes have neither.
type Legend struct {
	Mode      string  `json:"mode"`
	Placement *string `json:"placement,omitempty"`
	Value     *string `json:"value,omitempty"`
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
// caller reads. Versions 1 to 25 decode unchanged (each is a subset of the next: the identity upcast); a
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
