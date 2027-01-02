package spec

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strconv"
	"strings"
)

// Message keys of the shape pass (plan #61 §3.4.1).
const (
	keyInvalid      = "board.json.invalid"
	keyDuplicateKey = "board.json.duplicateKey"
	keyUnknownKey   = "board.json.unknownKey"
	keyRequired     = "board.json.required"
	keyNull         = "board.json.null"
	keyType         = "board.json.type"
)

type kind int

const (
	kString kind = iota
	kBool
	kInt    // a JSON number with no '.', 'e' or 'E' that fits int32
	kNumber // any JSON number that is a finite float64 (not 1e400)
	kArray
	kObject
	kAny // any JSON value, checked later (the spec inside a request envelope)
	// kRawObject is a JSON object kept raw and checked when the enclosing object closes, against
	// the shape its sibling "kind" names (vis.options, board spec v3: options may come before kind).
	kRawObject
)

// valueType is the expected type of a value: an object of a shape, or an array of elem; JSON null
// is accepted when nullable (board spec v7: the geomap's groupBy and view).
type valueType struct {
	kind     kind
	shape    []field
	elem     *valueType
	nullable bool
}

// field is one key of an object shape, in table order.
type field struct {
	name     string
	required bool
	t        valueType
}

var (
	tString = valueType{kind: kString}
	tBool   = valueType{kind: kBool}
	tInt    = valueType{kind: kInt}
	tNumber = valueType{kind: kNumber}

	gridShape  = []field{{"x", true, tInt}, {"y", true, tInt}, {"w", true, tInt}, {"h", true, tInt}}
	queryShape = []field{{"lang", true, tString}, {"text", true, tString}}
	// Board spec v28 (#543, SRF-079): a panel's query takes its stable top-k statistic; a
	// variable's query does not. Board spec v37 (ADR-0092): and its data interval.
	panelQueryShape = []field{{"lang", true, tString}, {"text", true, tString}, {"rankBy", false, tString},
		{"dataInterval", false, tString}}
	// Board spec v15 (#204): one query of a multi-query panel, with its own legend name template;
	// v28 (#543) its rankBy; v37 its data interval.
	queryRefShape = []field{{"ref", true, tString}, {"lang", true, tString}, {"text", true, tString},
		{"legendFormat", false, tString}, {"rankBy", false, tString}, {"dataInterval", false, tString}}
	// Board spec v2 (#64 Part B §3.1): thresholds and legend are optional members of vis.
	stepShape       = []field{{"value", true, tNumber}, {"state", true, tString}, {"label", true, tString}}
	thresholdsShape = []field{{"direction", true, tString},
		// Board spec v44 (#422, T28-003): absent for values. Which kinds take it is the rules pass's.
		{"mode", false, tString},
		{"steps", true, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: stepShape}}}}
	// Board spec v11 (#295): a list legend's placement and value; v41 (T22-019) the columns and the sort.
	legendSortShape = []field{{"by", true, tString}, {"order", true, tString}}
	legendShape     = []field{{"mode", true, tString}, {"placement", false, tString}, {"value", false, tString},
		{"columns", false, valueType{kind: kArray, elem: &tString}},
		{"sort", false, valueType{kind: kObject, shape: legendSortShape}}}
	// Board spec v8 (#290, T22 §6.2): the unit, an id and an optional suffix.
	unitShape = []field{{"id", true, tString}, {"suffix", false, tString}}
	// Board spec v3 (#173 Part 1, T22 §6.1): options, checked against the kind's shape.
	visShape = []field{{"kind", true, tString},
		{"thresholds", false, valueType{kind: kObject, shape: thresholdsShape}},
		{"legend", false, valueType{kind: kObject, shape: legendShape}},
		{"unit", false, valueType{kind: kObject, shape: unitShape}},
		// Board spec v10 (#204): the legend name template.
		{"legendFormat", false, tString},
		// Board spec v47 (VIZ-153): how many of its series a panel shows.
		{"shown", false, tString},
		{"options", false, valueType{kind: kRawObject}},
		// Board spec v24 (#408, T27 §6): the value axes, left and right.
		{"axes", false, valueType{kind: kObject, shape: axesShape}},
		// Board spec v31 (#421, T28 §6): the field defaults and overrides; which kinds take them
		// is the rules pass's (fieldConfig).
		{"fields", false, valueType{kind: kObject, shape: fieldsShape}}}
	// Board spec v31, the field-config version (#421, T28 §6; the client's visShape): every
	// member optional but an override's match and set and a matcher's by; which matcher member a
	// by takes is the rules pass's.
	fieldDefaultsShape = []field{{"decimals", false, tNumber}, {"min", false, tNumber},
		{"max", false, tNumber}, {"noValue", false, tString},
		{"colour", false, valueType{kind: kObject, shape: fieldColourShape}},
		{"mappings", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: fieldMappingShape}}}}
	// Board spec v43 (#423, T28-005): a value mapping; which members a match takes is the rules pass's.
	fieldMappingShape = []field{
		{"match", true, valueType{kind: kObject, shape: []field{{"kind", true, tString},
			{"value", false, tNumber}, {"gt", false, tNumber}, {"gte", false, tNumber}, {"lt", false, tNumber},
			{"lte", false, tNumber}, {"text", false, tString}, {"pattern", false, tString}}}},
		{"text", false, tString},
		{"colour", false, valueType{kind: kObject, shape: mappedColourShape}}}
	mappedColourShape = []field{{"role", true, tString}, {"state", false, tString}, {"index", false, tNumber}}
	// Board spec v42 (T28-004): a colour of its own.
	fieldColourShape = []field{{"mode", true, tString}, {"token", false, tString}}
	fieldMatchShape  = []field{{"by", true, tString}, {"name", false, tString},
		{"pattern", false, tString}, {"type", false, tString}, {"ref", false, tString}}
	fieldSetShape = []field{{"unit", false, valueType{kind: kObject, shape: unitShape}},
		{"decimals", false, tNumber}, {"min", false, tNumber}, {"max", false, tNumber},
		{"noValue", false, tString}, {"displayName", false, tString}, {"axisPlacement", false, tString},
		// Board spec v34 (#565, T28 §6): a line series' own style.
		{"style", false, valueType{kind: kObject, shape: lineStyleShape}},
		{"colour", false, valueType{kind: kObject, shape: fieldColourShape}},
		{"mappings", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: fieldMappingShape}}},
		// Board spec v44 (#422, T28-003): thresholds of its own.
		{"thresholds", false, valueType{kind: kObject, shape: thresholdsShape}}}
	// lineStyleShape is a line's options but colourBy and tooltip, the panel's own (the client's
	// LINE_STYLE_KEYS).
	lineStyleShape = slices.DeleteFunc(optionShape("line"), func(f field) bool {
		return f.name == "colourBy" || f.name == "tooltip"
	})
	fieldOverrideShape = []field{{"match", true, valueType{kind: kObject, shape: fieldMatchShape}},
		{"set", true, valueType{kind: kObject, shape: fieldSetShape}}}
	fieldsShape = []field{{"defaults", false, valueType{kind: kObject, shape: fieldDefaultsShape}},
		{"overrides", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: fieldOverrideShape}}}}
	// Board spec v24 (#408, T27 §6): one value axis and its scale (the client's axisShape).
	axisScaleShape = []field{{"kind", true, tString}, {"base", false, tNumber},
		{"linearThreshold", false, tNumber}}
	axisShape = []field{{"scale", false, valueType{kind: kObject, shape: axisScaleShape}},
		{"softMin", false, tNumber}, {"softMax", false, tNumber}, {"min", false, tNumber},
		{"max", false, tNumber}, {"label", false, tString}, {"decimals", false, tNumber},
		{"placement", false, tString}}
	axesShape = []field{{"left", false, valueType{kind: kObject, shape: axisShape}},
		{"right", false, valueType{kind: kObject, shape: axisShape}}}

	// optionFields are the keys of vis.options in OPTION_ORDER (client boards/options.ts), all
	// optional; optionKinds lists the keys each kind allows. Both equal
	// api/fixtures/board-spec/option-keys.json. Board spec v5 (#198 Part 1, T24 §5.1) adds the text
	// and clock keys: zones is an array of {tz, label}, countdown an object {to, label, after}, every
	// member a required string (OPTION_MEMBERS). Board spec v6 (#216 Part 1, T24 §5.5) adds the
	// board list's query, tag and limit (a number here; the rules pass requires an integer). Board
	// spec v7 (#234 Part 1, T24 §5.15) adds the geomap's keys; groupBy and view may be null.
	optionFields = []field{{"reducer", false, tString}, {"baselineOffset", false, tString},
		{"categoryBy", false, tString}, {"sort", false, tString}, {"orientation", false, tString},
		{"valueLabels", false, tBool}, {"min", false, tNumber}, {"max", false, tNumber},
		{"donut", false, tBool}, {"labels", false, tString}, {"parts", false, tBool},
		{"layout", false, tString}, {"colourMode", false, tString}, {"textMode", false, tString},
		{"graphMode", false, tString},
		{"mode", false, tString}, {"content", false, tString}, {"language", false, tString},
		{"zones", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: zoneShape}}},
		{"hourCycle", false, tString}, {"seconds", false, tBool}, {"date", false, tBool},
		{"countdown", false, valueType{kind: kObject, shape: countdownShape}},
		{"query", false, tString}, {"tag", false, tString}, {"limit", false, tNumber},
		{"location", false, valueType{kind: kObject, shape: locationShape}},
		{"size", false, valueType{kind: kObject, shape: sizeShape}},
		{"colour", false, tString}, {"groupBy", false, valueType{kind: kString, nullable: true}},
		{"symbol", false, tString}, {"cluster", false, tBool}, {"wheelZoom", false, tBool},
		{"view", false, valueType{kind: kObject, shape: viewShape, nullable: true}},
		// Board spec v12 (#298): a Logs panel's display; rowLabels is an array of label names.
		{"wrap", false, tBool}, {"order", false, tString},
		{"rowLabels", false, valueType{kind: kArray, elem: &tString}}, {"level", false, tString},
		// Board spec v14 (#292): a stat's query type.
		{"queryType", false, tString},
		// Board spec v16 (#370): a Logs panel's minimap and Prettify JSON.
		{"minimap", false, tBool}, {"prettify", false, tBool},
		// Board spec v17 (#372): a Logs panel's dedupe.
		{"dedupe", false, tString},
		// Board spec v33 (#376): a Logs panel's patterns baseline (its view is mode).
		{"patternBaseline", false, tString},
		// Board spec v18 (#170, T21 §5): a state timeline's mappings and display.
		{"mappings", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: mappingShape}}},
		{"showValues", false, tString}, {"rowHeight", false, tNumber}, {"perPage", false, tNumber},
		// The table version (#414, T22 §4.7.8): the table's rows, reducers, join labels, columns,
		// filters, footer scope and frozen columns, and the bar gauge's track. A table's sort is the
		// array tableSortShape (optionShape), every other kind's a string.
		{"rows", false, tString},
		{"reducers", false, valueType{kind: kArray, elem: &tString}},
		{"joinBy", false, valueType{kind: kArray, elem: &tString}},
		{"columns", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: columnShape}}},
		{"filters", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: filterShape}}},
		{"footerScope", false, tString}, {"frozen", false, tNumber}, {"track", false, tBool},
		// Board spec v20 (#405, T27 §6): a line's fill and stacking.
		{"fillOpacity", false, tNumber}, {"gradientMode", false, tString},
		{"stack", false, tString}, {"stackGroup", false, tString},
		// Board spec v21 (#208, T21 §5): a histogram's bins, axis, groups and cumulative curve.
		{"binMode", false, tString}, {"binCount", false, tNumber}, {"binWidth", false, tNumber},
		{"scale", false, tString}, {"groupMode", false, tString}, {"cumulative", false, tString},
		// Board spec v22 (#406, T27 §6): a line's draw style; dash is an array of numbers.
		{"drawStyle", false, tString}, {"lineWidth", false, tNumber}, {"lineStyle", false, tString},
		{"dash", false, valueType{kind: kArray, elem: &tNumber}}, {"showPoints", false, tString},
		{"pointSize", false, tNumber}, {"transform", false, tString}, {"barWidth", false, tNumber},
		{"barAlignment", false, tString},
		// Board spec v23 (#407, T27 §6): a line's interpolation and missing data.
		{"lineInterpolation", false, tString}, {"nulls", false, tString},
		{"connectBelowMs", false, tNumber}, {"gapAboveMs", false, tNumber},
		// Board spec v26 (#430, T22 §4.8.2): a bullet's target and a gauge's band ring.
		{"target", false, tNumber}, {"bands", false, tBool},
		// Board spec v27 (#484, T30 §6): what colours a line.
		{"colourBy", false, tString},
		// Board spec v32 (#583, T27-016): a line's tooltip, its mode and sort.
		{"tooltip", false, valueType{kind: kObject, shape: tooltipShape}},
		// Board spec v35, the pie-style version (T22 §6.5.3): how a pie is drawn.
		{"pieStyle", false, tString}}
	// The table's object keys (the table version, #414; the client's OPTION_OBJECT_MEMBERS): a
	// column's field, width, visibility, cell, alignment, wrap and footer; a cell's type and the
	// members its type takes (the rules pass); a filter's field, operator and the operands its
	// operator takes; a sort key's field and direction.
	cellShape = []field{{"type", true, tString}, {"mode", false, tString}, {"row", false, tBool},
		{"url", false, tString}, {"label", false, tString}, {"pivot", false, tString}}
	columnShape = []field{{"field", true, tString}, {"width", false, tNumber}, {"hidden", false, tBool},
		{"cell", false, valueType{kind: kObject, shape: cellShape}}, {"align", false, tString},
		{"wrap", false, tBool}, {"footer", false, tString}}
	filterShape = []field{{"field", true, tString}, {"op", true, tString}, {"text", false, tString},
		{"pattern", false, tString}, {"cmp", false, tString}, {"value", false, tNumber},
		{"from", false, tNumber}, {"to", false, tNumber}, {"expr", false, tString}}
	tableSortShape = []field{{"field", true, tString}, {"dir", true, tString}}
	tableSort      = field{"sort", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: tableSortShape}}}
	// A state timeline value mapping (board spec v18; the client's MAPPING_SHAPE): which match
	// members a kind takes and the colour's members per role are the rules pass's.
	mappingShape = []field{
		{"match", true, valueType{kind: kObject, shape: []field{{"kind", true, tString},
			{"value", false, tNumber}, {"from", false, tNumber}, {"to", false, tNumber}}}},
		{"text", true, tString},
		{"colour", true, valueType{kind: kObject, shape: mappedColourShape}}}
	// The geomap's object keys (board spec v7, T24 §5.15; the client's OPTION_OBJECT_MEMBERS):
	// typed members, required or optional; which members a location mode allows is the rules pass's.
	locationShape = []field{{"mode", true, tString}, {"lat", false, tString}, {"lon", false, tString},
		{"field", false, tString}, {"gazetteer", false, tString}, {"country", false, tString}}
	sizeShape      = []field{{"by", false, tString}, {"min", false, tNumber}, {"max", false, tNumber}}
	viewShape      = []field{{"lat", true, tNumber}, {"lon", true, tNumber}, {"zoom", true, tNumber}}
	zoneShape      = []field{{"tz", true, tString}, {"label", true, tString}}
	countdownShape = []field{{"to", true, tString}, {"label", true, tString}, {"after", true, tString}}
	// A line's tooltip (board spec v32, #583, T27-016; the client's OPTION_OBJECT_MEMBERS): both
	// members optional; at least one is the rules pass's.
	tooltipShape = []field{{"mode", false, tString}, {"sort", false, tString}}
	optionKinds  = map[string][]string{
		"auto": {"reducer", "parts", "target"},
		"line": {"fillOpacity", "gradientMode", "stack", "stackGroup", "drawStyle", "lineWidth", "lineStyle",
			"dash", "showPoints", "pointSize", "transform", "barWidth", "barAlignment",
			"lineInterpolation", "nulls", "connectBelowMs", "gapAboveMs", "colourBy", "tooltip"},
		"bars":          {},
		"heatmap":       {},
		"stat":          {"reducer", "baselineOffset", "sort", "orientation", "min", "max", "layout", "colourMode", "textMode", "graphMode", "queryType"},
		"logs":          {"wrap", "order", "rowLabels", "level", "minimap", "prettify", "dedupe", "mode", "patternBaseline"},
		"barchart":      {"reducer", "baselineOffset", "categoryBy", "sort", "orientation", "valueLabels", "min", "max", "groupBy", "queryType", "groupMode"},
		"pie":           {"reducer", "categoryBy", "sort", "donut", "labels", "parts", "queryType", "pieStyle"},
		"text":          {"mode", "content", "language"},
		"clock":         {"zones", "hourCycle", "seconds", "date", "countdown"},
		"boardList":     {"sort", "mode", "query", "tag", "limit"},
		"geomap":        {"reducer", "labels", "location", "size", "colour", "groupBy", "symbol", "cluster", "wheelZoom", "view"},
		"stateTimeline": {"mappings", "showValues", "rowHeight", "perPage"},
		"table":         {"sort", "labels", "groupBy", "queryType", "rows", "reducers", "joinBy", "columns", "filters", "footerScope", "frozen"},
		"bargauge":      {"reducer", "categoryBy", "sort", "orientation", "min", "max", "mode", "queryType", "track"},
		"histogram":     {"groupBy", "queryType", "binMode", "binCount", "binWidth", "scale", "groupMode", "cumulative"},
		"gauge":         {"reducer", "baselineOffset", "sort", "min", "max", "layout", "queryType", "bands"},
		"bullet":        {"reducer", "baselineOffset", "sort", "orientation", "min", "max", "layout", "queryType", "target"},
	}
	panelShape = []field{{"id", true, tString}, {"title", true, tString},
		// Board spec v40 (VIZ-152): what the panel shows, a data panel's and a widget's.
		{"description", false, tString},
		{"grid", true, valueType{kind: kObject, shape: gridShape}},
		// Optional from board spec v5 (#198 Part 1): the rules pass requires it on a data panel and
		// refuses it on a widget (validate.go).
		{"query", false, valueType{kind: kObject, shape: panelQueryShape}},
		// Board spec v15 (#204): the refs A to D of a multi-query panel; the rules pass requires
		// exactly one of query and queries on a data panel.
		{"queries", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: queryRefShape}}},
		// Board spec v37 (ADR-0092): a data panel's minimum step.
		{"minStep", false, tString},
		{"vis", true, valueType{kind: kObject, shape: visShape}}}
	tPanels      = valueType{kind: kArray, elem: &valueType{kind: kObject, shape: panelShape}}
	sectionShape = []field{{"id", true, tString}, {"title", true, tString}, {"collapsed", true, tBool}, {"panels", true, tPanels}}
	timeShape    = []field{{"from", true, tString}, {"to", true, tString}}
	boardShape   = []field{{"title", true, tString}, {"panels", true, tPanels},
		{"sections", true, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: sectionShape}}},
		{"time", false, valueType{kind: kObject, shape: timeShape}},
		// Board spec v13 (#294): the refresh and the time zone the board opens with.
		{"refresh", false, tString}, {"timeZone", false, tString},
		// Board spec v4 (#215, T24-029): tags.
		{"tags", false, valueType{kind: kArray, elem: &tString}},
		// Board spec v9 (#289): variables.
		{"variables", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: variableShape}}}}
	tBoard = valueType{kind: kObject, shape: boardShape}
	// variableShape is a board variable (board spec v9, #289 §3.1): typed keys; which optional keys a
	// kind takes is the rules pass's (validateVariables).
	variableShape = []field{{"name", true, tString}, {"label", true, tString}, {"kind", true, tString},
		{"query", false, valueType{kind: kObject, shape: queryShape}},
		{"values", false, valueType{kind: kArray, elem: &tString}},
		{"multi", false, tBool}, {"includeAll", false, tBool}, {"allValue", false, tString},
		// Board spec v38 (#888): All as the values the variable lists.
		{"allMode", false, tString},
		{"default", false, valueType{kind: kArray, elem: &tString}},
		{"sort", false, tString}, {"refresh", false, tString},
		// Board spec v46 (#888): a text variable whose text is a regular expression.
		{"pattern", false, tBool}}

	// The request envelopes of POST /boards (BoardCreate) and PUT /boards/{uid} (BoardUpdate).
	tCreate = valueType{kind: kObject, shape: []field{{"uid", false, tString}, {"spec", true, valueType{kind: kAny}}, {"folder", false, tString},
		{"import", false, valueType{kind: kObject, shape: append(slices.Clone(importShape), field{"again", false, tBool})}}}}
	tUpdate = valueType{kind: kObject, shape: []field{{"spec", true, valueType{kind: kAny}}, {"message", false, tString},
		{"import", false, valueType{kind: kObject, shape: importShape}}}}
	// The record of an import (#888); its report is any JSON here, and the gateway's to check.
	importShape = []field{{"key", true, tString}, {"hash", true, tString}, {"name", true, tString}, {"converter", true, tInt},
		{"report", true, valueType{kind: kAny}}}
)

// errSyntax aborts the shape pass: raw is not one JSON value.
var errSyntax = errors.New("not JSON")

// shapeChecker walks the tokens of a document against the shape table.
type shapeChecker struct {
	dec    *json.Decoder
	fields []FieldError
}

func (c *shapeChecker) add(pointer, key string) {
	if len(c.fields) < maxFieldErrors {
		c.fields = append(c.fields, FieldError{Pointer: pointer, MessageKey: key})
	}
}

// checkShape returns the shape problems of raw in document order (nil when the shape is clean).
// A document that is not exactly one JSON value reports only board.json.invalid.
func checkShape(raw []byte) []FieldError { return checkValue(raw, tBoard) }

// Envelope is the request body around a board spec.
type Envelope int

const (
	// CreateEnvelope is {"uid": "…", "spec": …, "folder": "…", "import": {…}} with uid, folder (#877) and import (#888) optional.
	CreateEnvelope Envelope = iota
	// UpdateEnvelope is {"spec": …, "message": "…", "import": {…}} with message and import optional.
	UpdateEnvelope
	// FolderCreateEnvelope is {"uid": "…", "title": "…", "parent": "…"} with uid optional, FolderUpdateEnvelope the last two, both
	// optional, and BoardMoveEnvelope {"folder": "…"} (#877); the last two take an optional "confirm" (#879) and "shares".
	FolderCreateEnvelope
	FolderUpdateEnvelope
	BoardMoveEnvelope
	// BoardRestoreEnvelope is {"message": "…", "showPrivate": true}, and BoardReturnEnvelope {"folder": "…", "showPrivate": true}, all optional (#990).
	BoardRestoreEnvelope
	BoardReturnEnvelope
	// ImportLookupEnvelope is {"keys": […]} (#888).
	ImportLookupEnvelope
	// SavedQueryCreateEnvelope is {"uid": "…", "title": "…", "area": "…", "spec": {…}} with uid optional, and SavedQueryUpdateEnvelope the
	// last three, each optional (SRF-083). Their spec's shape is checked too.
	SavedQueryCreateEnvelope
	SavedQueryUpdateEnvelope
)

// envelopes are the shapes of the request bodies.
var envelopes = map[Envelope]valueType{CreateEnvelope: tCreate, UpdateEnvelope: tUpdate,
	FolderCreateEnvelope:     {kind: kObject, shape: []field{{"uid", false, tString}, {"title", true, tString}, {"parent", true, tString}}},
	FolderUpdateEnvelope:     {kind: kObject, shape: []field{{"title", false, tString}, {"parent", false, tString}, {"confirm", false, tBool}, {"shares", false, tInt}}},
	BoardMoveEnvelope:        {kind: kObject, shape: []field{{"folder", true, tString}, {"confirm", false, tBool}, {"shares", false, tInt}}},
	BoardRestoreEnvelope:     {kind: kObject, shape: []field{{"message", false, tString}, {"showPrivate", false, tBool}}},
	BoardReturnEnvelope:      {kind: kObject, shape: []field{{"folder", false, tString}, {"showPrivate", false, tBool}}},
	ImportLookupEnvelope:     {kind: kObject, shape: []field{{"keys", true, valueType{kind: kArray, elem: &tString}}}},
	SavedQueryCreateEnvelope: {kind: kObject, shape: []field{{"uid", false, tString}, {"title", true, tString}, {"area", true, tString}, {"spec", true, savedQueryShape}}},
	SavedQueryUpdateEnvelope: {kind: kObject, shape: []field{{"title", false, tString}, {"area", false, tString}, {"spec", false, savedQueryShape}}}}

// CheckEnvelope checks a whole request body with the shape rules of the spec: exactly one JSON
// object, exact keys, no duplicate, the required ones, strings where they belong, no trailing data. The spec's
// own value is not inspected here; ParseBoard checks it, with pointers relative to the spec.
// Pointers of envelope problems are relative to the body (/spec, /message, /<unknown key>). Of a saved query only the first
// problem is told, as SavedQueryInvalid.
func CheckEnvelope(raw []byte, e Envelope) []FieldError {
	fields := checkValue(raw, envelopes[e])
	if len(fields) > 0 && (e == SavedQueryCreateEnvelope || e == SavedQueryUpdateEnvelope) {
		return []FieldError{{Pointer: fields[0].Pointer, MessageKey: SavedQueryInvalid}}
	}
	return fields
}

func checkValue(raw []byte, t valueType) []FieldError {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	c := &shapeChecker{dec: dec}
	if err := c.value("", t); err != nil {
		return []FieldError{{Pointer: "", MessageKey: keyInvalid}}
	}
	if _, err := dec.Token(); err != io.EOF {
		return []FieldError{{Pointer: "", MessageKey: keyInvalid}}
	}
	return c.fields
}

func (c *shapeChecker) token() (json.Token, error) {
	tok, err := c.dec.Token()
	if err != nil {
		return nil, errSyntax
	}
	return tok, nil
}

// optionShape is the shape of a kind's vis.options (§3.3 of plan #173 Part 1): the kind's keys,
// optional and typed, in OPTION_ORDER. A kind without options allows no key ({} is valid).
func optionShape(kind string) []field {
	allowed := optionKinds[kind]
	shape := make([]field, 0, len(allowed))
	for _, f := range optionFields {
		if !slices.Contains(allowed, f.name) {
			continue
		}
		if kind == "table" && f.name == "sort" {
			f = tableSort
		}
		shape = append(shape, f)
	}
	return shape
}

// value reads one value at pointer and checks it against t.
func (c *shapeChecker) value(pointer string, t valueType) error {
	if t.kind == kAny {
		return c.skip()
	}
	tok, err := c.token()
	if err != nil {
		return err
	}
	return c.check(pointer, tok, t)
}

// check checks one value whose first token tok was read.
func (c *shapeChecker) check(pointer string, tok json.Token, t valueType) error {
	if tok == nil {
		if !t.nullable {
			c.add(pointer, keyNull)
		}
		return nil
	}
	switch v := tok.(type) {
	case json.Delim:
		switch {
		case v == '{' && t.kind == kObject:
			return c.object(pointer, t.shape)
		case v == '[' && t.kind == kArray:
			for i := 0; c.dec.More(); i++ {
				if err := c.value(pointer+"/"+strconv.Itoa(i), *t.elem); err != nil {
					return err
				}
			}
			_, err := c.token() // ']'
			return err
		}
		c.add(pointer, keyType)
		return c.skipRest()
	case string:
		if t.kind != kString {
			c.add(pointer, keyType)
		}
	case bool:
		if t.kind != kBool {
			c.add(pointer, keyType)
		}
	case json.Number:
		switch t.kind {
		case kInt:
			if !isInt32(string(v)) {
				c.add(pointer, keyType)
			}
		case kNumber:
			// Float64 fails only out of range (1e400): not a finite number.
			if _, err := v.Float64(); err != nil {
				c.add(pointer, keyType)
			}
		default:
			c.add(pointer, keyType)
		}
	}
	return nil
}

func isInt32(s string) bool {
	if strings.ContainsAny(s, ".eE") {
		return false
	}
	_, err := strconv.ParseInt(s, 10, 32)
	return err == nil
}

// rawObject reads a kRawObject value: an object is returned raw; null and other types are
// reported in place, and nil is returned.
func (c *shapeChecker) rawObject(pointer string) (json.RawMessage, error) {
	var raw json.RawMessage
	if err := c.dec.Decode(&raw); err != nil {
		return nil, errSyntax
	}
	raw = bytes.TrimSpace(raw)
	switch {
	case bytes.Equal(raw, []byte("null")):
		c.add(pointer, keyNull)
	case len(raw) > 0 && raw[0] == '{':
		return raw, nil
	default:
		c.add(pointer, keyType)
	}
	return nil, nil
}

// checkRawAt checks a raw value (one JSON value, read by rawObject) against t, with pointers under
// pointer; its problems are appended to c's.
func (c *shapeChecker) checkRawAt(raw json.RawMessage, pointer string, t valueType) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	sub := &shapeChecker{dec: dec, fields: c.fields}
	err := sub.value(pointer, t)
	c.fields = sub.fields
	return err
}

// object reads the members of an object after its '{'. A kRawObject member (vis.options) is kept
// raw and checked after the object's own problems, against optionShape of the sibling "kind",
// only when that kind is a string in visKinds; any other kind is reported by the rules pass.
func (c *shapeChecker) object(pointer string, shape []field) error {
	seen := make(map[string]bool, len(shape))
	var (
		tag        string
		tagged     bool
		deferred   json.RawMessage
		deferredAt string
	)
	for c.dec.More() {
		tok, err := c.token()
		if err != nil {
			return err
		}
		key, _ := tok.(string)
		p := pointer + "/" + escapePointer(key)
		f, known := lookup(shape, key)
		switch {
		case seen[key]:
			c.add(p, keyDuplicateKey)
			err = c.skip()
		case !known:
			c.add(p, keyUnknownKey)
			err = c.skip()
		case f.t.kind == kRawObject:
			deferred, err = c.rawObject(p)
			deferredAt = p
		case key == "kind" && f.t.kind == kString:
			var tok json.Token
			if tok, err = c.token(); err == nil {
				tag, tagged = tok.(string)
				err = c.check(p, tok, f.t)
			}
		default:
			err = c.value(p, f.t)
		}
		if err != nil {
			return err
		}
		seen[key] = true
	}
	if _, err := c.token(); err != nil { // '}'
		return err
	}
	for _, f := range shape {
		if f.required && !seen[f.name] {
			c.add(pointer+"/"+escapePointer(f.name), keyRequired)
		}
	}
	if deferred != nil && tagged && slices.Contains(visKinds, tag) {
		return c.checkRawAt(deferred, deferredAt, valueType{kind: kObject, shape: optionShape(tag)})
	}
	return nil
}

func lookup(shape []field, key string) (field, bool) {
	for _, f := range shape {
		if f.name == key {
			return f, true
		}
	}
	return field{}, false
}

// skip reads one value of any type.
func (c *shapeChecker) skip() error {
	tok, err := c.token()
	if err != nil {
		return err
	}
	if d, ok := tok.(json.Delim); ok && (d == '{' || d == '[') {
		return c.skipRest()
	}
	return nil
}

// skipRest reads the rest of an object or array whose opening delimiter was read.
func (c *shapeChecker) skipRest() error {
	for depth := 1; depth > 0; {
		tok, err := c.token()
		if err != nil {
			return err
		}
		if d, ok := tok.(json.Delim); ok {
			if d == '{' || d == '[' {
				depth++
			} else {
				depth--
			}
		}
	}
	return nil
}

// escapePointer escapes a key for a JSON pointer (RFC 6901): ~ → ~0, / → ~1.
func escapePointer(key string) string {
	return strings.ReplaceAll(strings.ReplaceAll(key, "~", "~0"), "/", "~1")
}
