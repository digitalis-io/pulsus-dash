package spec

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// fixtureCase is one row of invalid.json; ClientFields, when present, are what the client's suite
// expects instead of Fields (zone existence is the server's only).
type fixtureCase struct {
	Name   string          `json:"name"`
	Raw    *string         `json:"raw"`
	Spec   json.RawMessage `json:"spec"`
	Fields []struct {
		Pointer    string `json:"pointer"`
		MessageKey string `json:"message_key"`
	} `json:"fields"`
}

func fieldsOf(t *testing.T, err error) []FieldError {
	t.Helper()
	var ve *ValidationError
	if !errors.As(err, &ve) {
		t.Fatalf("error = %v, want *ValidationError", err)
	}
	if ve.Error() != "invalid board" {
		t.Errorf("Error() = %q, want %q", ve.Error(), "invalid board")
	}
	return ve.Fields
}

func TestValidateCases(t *testing.T) {
	var cases []fixtureCase
	if err := json.Unmarshal(fixture(t, "invalid.json"), &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) < 30 {
		t.Fatalf("%d cases, want at least 30", len(cases))
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			raw := []byte(tc.Spec)
			if tc.Raw != nil {
				raw = []byte(*tc.Raw)
			}
			_, err := ParseNewBoard(raw)
			got := fieldsOf(t, err)
			want := make([]FieldError, 0, len(tc.Fields))
			for _, f := range tc.Fields {
				want = append(want, FieldError{Pointer: f.Pointer, MessageKey: f.MessageKey})
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("fields = %v, want %v", got, want)
			}
		})
	}
}

func panelJSON(id string, y int, text string) string {
	q, _ := json.Marshal(text)
	return fmt.Sprintf(`{"id":%q,"title":"t","grid":{"x":0,"y":%d,"w":12,"h":1},"query":{"lang":"promql","text":%s},"vis":{"kind":"auto"}}`, id, y, q)
}

func boardJSON(title string, panels, sections []string) []byte {
	t, _ := json.Marshal(title)
	return []byte(fmt.Sprintf(`{"title":%s,"panels":[%s],"sections":[%s]}`, t, strings.Join(panels, ","), strings.Join(sections, ",")))
}

func TestValidateLimits(t *testing.T) {
	named := func(prefix string, n int) []string {
		var out []string
		for i := range n {
			out = append(out, panelJSON(fmt.Sprintf("%s-%d", prefix, i), i, "up"))
		}
		return out
	}
	panels := func(n int) []string { return named("p", n) }
	sections := func(n int) []string {
		var out []string
		for i := range n {
			out = append(out, fmt.Sprintf(`{"id":"s-%d","title":"s","collapsed":false,"panels":[]}`, i))
		}
		return out
	}
	cases := []struct {
		name string
		raw  []byte
		want string // "" = valid
	}{
		{"200 panels", boardJSON("b", panels(200), nil), ""},
		{"201 panels", boardJSON("b", panels(201), nil), "/panels board.panels.tooMany"},
		{"200 panels across sections", boardJSON("b", panels(100), []string{
			`{"id":"s-1","title":"s","collapsed":false,"panels":[` + strings.Join(named("q", 100), ",") + `]}`}), ""},
		{"201 panels across sections", boardJSON("b", panels(100), []string{
			`{"id":"s-1","title":"s","collapsed":false,"panels":[` + strings.Join(named("q", 101), ",") + `]}`}), "/panels board.panels.tooMany"},
		{"50 sections", boardJSON("b", nil, sections(50)), ""},
		{"51 sections", boardJSON("b", nil, sections(51)), "/sections board.sections.tooMany"},
		{"title 200 runes", boardJSON(strings.Repeat("é", 200), nil, nil), ""},
		{"title 201 runes", boardJSON(strings.Repeat("é", 201), nil, nil), "/title board.title.tooLong"},
		{"text 16384 bytes", boardJSON("b", []string{panelJSON("p-1", 0, strings.Repeat("a", 16384))}, nil), ""},
		{"text 16385 bytes", boardJSON("b", []string{panelJSON("p-1", 0, strings.Repeat("a", 16385))}, nil), "/panels/0/query/text board.query.text.tooLong"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseBoard(tc.raw)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("ParseBoard = %v, want ok", err)
				}
				return
			}
			got := fieldsOf(t, err)
			if len(got) != 1 || got[0].Pointer+" "+got[0].MessageKey != tc.want {
				t.Errorf("fields = %v, want [%s]", got, tc.want)
			}
		})
	}
}

func TestValidateTimeForms(t *testing.T) {
	for _, v := range []string{"now", "now/d", "now-5m", "now-99999w", "2026-11-20T10:00Z", "2026-11-20T10:00:05+09:00", "2026-11-20T10:00:05.123Z"} {
		raw := []byte(fmt.Sprintf(`{"title":"b","time":{"from":%q,"to":"now"},"panels":[],"sections":[]}`, v))
		if _, err := ParseBoard(raw); err != nil {
			t.Errorf("time.from %q: %v, want ok", v, err)
		}
	}
	for _, v := range []string{"now-0m", "now-100000s", "now-1y", "2026-11-20", "2026-11-20T10:00:05.12Z", "now+1h"} {
		raw := []byte(fmt.Sprintf(`{"title":"b","time":{"from":%q,"to":"now"},"panels":[],"sections":[]}`, v))
		_, err := ParseBoard(raw)
		if got := fieldsOf(t, err); len(got) != 1 || got[0] != (FieldError{"/time/from", "board.time.invalid"}) {
			t.Errorf("time.from %q: fields %v, want /time/from board.time.invalid", v, got)
		}
	}
}

func TestValidateStopsAt50(t *testing.T) {
	var panels []string
	for i := range 60 {
		panels = append(panels, panelJSON("BAD", i, "up"))
	}
	_, err := ParseBoard(boardJSON("b", panels, nil))
	if got := fieldsOf(t, err); len(got) != 50 {
		t.Errorf("%d fields, want 50", len(got))
	}
}

func TestCheckEnvelope(t *testing.T) {
	spec := `{"title":"b","panels":[],"sections":[]}`
	cases := []struct {
		name string
		e    Envelope
		raw  string
		want []FieldError
	}{
		{"create ok", CreateEnvelope, `{"spec":` + spec + `}`, nil},
		{"create ok with any spec value", CreateEnvelope, `{"spec":"not a board"}`, nil},
		{"update ok", UpdateEnvelope, `{"spec":` + spec + `,"message":"m"}`, nil},
		{"update without message", UpdateEnvelope, `{"spec":` + spec + `}`, nil},
		{"unknown key", CreateEnvelope, `{"spec":` + spec + `,"extra":1}`, []FieldError{{"/extra", keyUnknownKey}}},
		{"create in a folder", CreateEnvelope, `{"spec":` + spec + `,"folder":"f1"}`, nil},
		{"folder on update", UpdateEnvelope, `{"spec":` + spec + `,"folder":"f1"}`, []FieldError{{"/folder", keyUnknownKey}}},
		{"folder create", FolderCreateEnvelope, `{"title":"Kafka","parent":"root"}`, nil},
		{"folder create without a parent", FolderCreateEnvelope, `{"title":"Kafka"}`, []FieldError{{"/parent", keyRequired}}},
		{"folder update", FolderUpdateEnvelope, `{}`, nil},
		{"board move", BoardMoveEnvelope, `{"folder":null}`, []FieldError{{"/folder", keyNull}}},
		{"message on create", CreateEnvelope, `{"spec":` + spec + `,"message":"m"}`, []FieldError{{"/message", keyUnknownKey}}},
		{"wrong case", CreateEnvelope, `{"Spec":` + spec + `}`, []FieldError{{"/Spec", keyUnknownKey}, {"/spec", keyRequired}}},
		{"duplicate spec", CreateEnvelope, `{"spec":` + spec + `,"spec":` + spec + `}`, []FieldError{{"/spec", keyDuplicateKey}}},
		{"missing spec", UpdateEnvelope, `{"message":"m"}`, []FieldError{{"/spec", keyRequired}}},
		{"message not a string", UpdateEnvelope, `{"spec":` + spec + `,"message":1}`, []FieldError{{"/message", keyType}}},
		{"message null", UpdateEnvelope, `{"spec":` + spec + `,"message":null}`, []FieldError{{"/message", keyNull}}},
		{"trailing value", CreateEnvelope, `{"spec":` + spec + `} {"spec":{}}`, []FieldError{{"", keyInvalid}}},
		{"trailing garbage", CreateEnvelope, `{"spec":` + spec + `}x`, []FieldError{{"", keyInvalid}}},
		{"not an object", CreateEnvelope, `[]`, []FieldError{{"", keyType}}},
		{"empty", CreateEnvelope, ``, []FieldError{{"", keyInvalid}}},
		{"truncated", UpdateEnvelope, `{"spec":{"title":`, []FieldError{{"", keyInvalid}}},
	}
	for _, tc := range cases {
		got := CheckEnvelope([]byte(tc.raw), tc.e)
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}

// v2-full's p-1 holds a 1e15 step (steps[2]); each case replaces its text (plan #64 Part B §5).
func TestThresholdValueRange(t *testing.T) {
	raw := string(fixture(t, "v2-full.json"))
	const step = "1000000000000000"
	if strings.Count(raw, step) != 1 {
		t.Fatalf("v2-full.json holds %d copies of %s, want 1", strings.Count(raw, step), step)
	}
	want := []FieldError{{"/panels/0/vis/thresholds/steps/2/value", "board.thresholds.value.range"}}
	cases := []struct {
		value string
		valid bool
	}{
		{"1.7976931348623157e308", false},
		{"-1.7976931348623157e308", false},
		{"1.0000001e15", false},
		{"5e-324", false},
		{"-5e-324", false},
		{"1e-10", false},
		{"-1e-10", false},
		{"1000000000000000", true},
		{"1e-9", true},
		{"-1e-9", true},
		{"0", true},
	}
	for _, tc := range cases {
		t.Run(tc.value, func(t *testing.T) {
			_, err := ParseBoard([]byte(strings.Replace(raw, step, tc.value, 1)))
			if tc.valid {
				if err != nil {
					t.Fatalf("ParseBoard = %v, want ok", err)
				}
				return
			}
			if got := fieldsOf(t, err); !reflect.DeepEqual(got, want) {
				t.Errorf("fields = %v, want %v", got, want)
			}
		})
	}
}

func TestNumberShape(t *testing.T) {
	spec := func(value string) []byte {
		return []byte(`{"title":"B","panels":[{"id":"p-1","title":"A","grid":{"x":0,"y":0,"w":6,"h":8},` +
			`"query":{"lang":"promql","text":"up"},"vis":{"kind":"line","thresholds":{"direction":"above",` +
			`"steps":[{"value":` + value + `,"state":"watch","label":""}]}}}],"sections":[]}`)
	}
	for _, tc := range []struct {
		value string
		ok    bool
	}{{"1.5", true}, {"-0", true}, {"1e3", true}, {`"1"`, false}, {"true", false}, {"1e400", false}} {
		_, err := ParseBoard(spec(tc.value))
		if tc.ok {
			if err != nil {
				t.Errorf("value %s: %v, want ok", tc.value, err)
			}
			continue
		}
		want := []FieldError{{"/panels/0/vis/thresholds/steps/0/value", keyType}}
		if got := fieldsOf(t, err); !reflect.DeepEqual(got, want) {
			t.Errorf("value %s: fields %v, want %v", tc.value, got, want)
		}
	}
}

// widgetBoard is a board of one widget panel p-1 with vis (JSON).
func widgetBoard(vis string) []byte {
	return []byte(`{"title":"B","panels":[{"id":"p-1","title":"A","grid":{"x":0,"y":0,"w":6,"h":8},"vis":` + vis + `}],"sections":[]}`)
}

// clockVis is a clock's vis with the zones given as JSON items.
func clockVis(zones ...string) string {
	return `{"kind":"clock","options":{"zones":[` + strings.Join(zones, ",") + `]}}`
}

func zoneJSON(tz, label string) string {
	b, _ := json.Marshal(map[string]string{"tz": tz, "label": label})
	return string(b)
}

const opts = "/panels/0/vis/options"

// TestWidgetLimits: the bounds of content, zones, zone labels and countdown labels (T24-003).
func TestWidgetLimits(t *testing.T) {
	text := func(content string) []byte {
		c, _ := json.Marshal(content)
		return widgetBoard(`{"kind":"text","options":{"content":` + string(c) + `}}`)
	}
	zones := func(n int) []byte {
		items := make([]string, n)
		for i := range items {
			items[i] = zoneJSON(fmt.Sprintf("Etc/GMT+%d", i), "")
		}
		items[0] = zoneJSON("UTC", "")
		return widgetBoard(clockVis(items...))
	}
	countdown := func(label string) []byte {
		l, _ := json.Marshal(label)
		return widgetBoard(`{"kind":"clock","options":{"countdown":{"to":"2026-11-26T14:00:00Z","label":` + string(l) + `,"after":"hide"}}}`)
	}
	content := strings.Repeat("€", 21845) + "a"
	if len(content) != 65536 {
		t.Fatalf("content is %d bytes, want 65536", len(content))
	}
	cases := []struct {
		name string
		raw  []byte
		want string // "" = valid
	}{
		{"content 65536 bytes", text(content), ""},
		{"content 65537 bytes", text(content + "a"), opts + "/content board.options.content.tooLong"},
		{"12 zones", zones(12), ""},
		{"13 zones", zones(13), opts + "/zones board.options.zones.invalid"},
		{"zone label 64 runes", widgetBoard(clockVis(zoneJSON("UTC", strings.Repeat("é", 64)))), ""},
		{"zone label 65 runes", widgetBoard(clockVis(zoneJSON("UTC", strings.Repeat("é", 65)))), opts + "/zones/0/label board.options.zones.invalid"},
		{"countdown label empty", countdown(""), opts + "/countdown/label board.options.countdown.invalid"},
		{"countdown label 64 runes", countdown(strings.Repeat("é", 64)), ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseNewBoard(tc.raw)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("ParseNewBoard = %v, want ok", err)
				}
				return
			}
			got := fieldsOf(t, err)
			if len(got) != 1 || got[0].Pointer+" "+got[0].MessageKey != tc.want {
				t.Errorf("fields = %v, want [%s]", got, tc.want)
			}
		})
	}
}

// TestZoneNames: the tz format on every parse, and existence in the build's zone set on new specs.
func TestZoneNames(t *testing.T) {
	for _, tz := range []string{"", "UTC", "Europe/London", "America/Argentina/Buenos_Aires", "Etc/GMT+5", "EST5EDT"} {
		if _, err := ParseNewBoard(widgetBoard(clockVis(zoneJSON(tz, "")))); err != nil {
			t.Errorf("tz %q: %v, want ok", tz, err)
		}
	}
	want := []FieldError{{opts + "/zones/0/tz", "board.options.zones.invalid"}}
	for _, tz := range []string{"Local", "Mars/Base", "../etc/passwd", "/etc/localtime", "Europe/London ", strings.Repeat("a", 65)} {
		_, err := ParseNewBoard(widgetBoard(clockVis(zoneJSON(tz, ""))))
		if err == nil {
			t.Errorf("tz %q: ok, want zones.invalid", tz)
			continue
		}
		if got := fieldsOf(t, err); !reflect.DeepEqual(got, want) {
			t.Errorf("tz %q: fields %v, want %v", tz, got, want)
		}
	}
	// A stored zone is always readable: ParseBoard checks the format only.
	if _, err := ParseBoard(widgetBoard(clockVis(zoneJSON("Mars/Base", "")))); err != nil {
		t.Errorf("ParseBoard(Mars/Base) = %v, want ok", err)
	}
}

// TestCheckZones: existence is asked once per distinct name, never for ”, and a name in keep is
// not asked at all.
func TestCheckZones(t *testing.T) {
	calls := map[string]int{}
	saved := zoneExists
	t.Cleanup(func() { zoneExists = saved })
	zoneExists = func(tz string) bool {
		calls[tz]++
		return tz == "Fresh/Zone"
	}
	panel := func(i int, tz string) string {
		return fmt.Sprintf(`{"id":"p-%d","title":"A","grid":{"x":0,"y":%d,"w":6,"h":1},"vis":%s}`, i, i, clockVis(zoneJSON(tz, "")))
	}
	raw := []byte(`{"title":"B","panels":[` + strings.Join([]string{panel(0, "Fresh/Zone"), panel(1, "Fresh/Zone"), panel(2, "Gone/Zone"), panel(3, "")}, ",") + `],"sections":[]}`)
	b, err := ParseBoard(raw)
	if err != nil {
		t.Fatalf("ParseBoard: %v", err)
	}
	err = b.CheckZones(nil)
	if err == nil {
		t.Fatal("CheckZones(nil) = nil, want Gone/Zone refused")
	}
	if got, want := fieldsOf(t, err), []FieldError{{"/panels/2/vis/options/zones/0/tz", "board.options.zones.invalid"}}; !reflect.DeepEqual(got, want) {
		t.Errorf("CheckZones(nil) = %v, want %v", got, want)
	}
	if want := map[string]int{"Fresh/Zone": 1, "Gone/Zone": 1}; !reflect.DeepEqual(calls, want) {
		t.Errorf("zoneExists calls = %v, want %v", calls, want)
	}
	if err := b.CheckZones(map[string]bool{"Gone/Zone": true}); err != nil {
		t.Errorf("CheckZones({Gone/Zone}) = %v, want nil", err)
	}
}

// TestZonesIgnoreHost: ZONEINFO (the host's zone database) is never read.
func TestZonesIgnoreHost(t *testing.T) {
	path := filepath.Join(t.TempDir(), "zoneinfo.zip")
	f, err := os.Create(path) //nolint:gosec // the test's own temporary file
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	w, err := zw.CreateHeader(&zip.FileHeader{Name: "Host/Only", Method: zip.Store})
	if err != nil {
		t.Fatal(err)
	}
	// A minimal TZif file: UTC, no transitions.
	if _, err := w.Write(tzifUTC()); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ZONEINFO", path)
	if _, err := ParseNewBoard(widgetBoard(clockVis(zoneJSON("Host/Only", "")))); err == nil {
		t.Error("ParseNewBoard(Host/Only) = ok, want zones.invalid")
	}
	if _, err := ParseNewBoard(widgetBoard(clockVis(zoneJSON("Europe/London", "")))); err != nil {
		t.Errorf("ParseNewBoard(Europe/London) = %v, want ok", err)
	}
}

// tzifUTC is a version 1 TZif file with one type, UTC (RFC 8536).
func tzifUTC() []byte {
	b := []byte("TZif\x00")
	b = append(b, make([]byte, 15)...)
	// isutcnt, isstdcnt, leapcnt, timecnt, typecnt, charcnt
	for _, n := range []byte{0, 0, 0, 0, 1, 4} {
		b = append(b, 0, 0, 0, n)
	}
	b = append(b, 0, 0, 0, 0, 0, 0) // utoff 0, isdst 0, desigidx 0
	return append(b, 'U', 'T', 'C', 0)
}

// TestRFC3339Offset: countdown.to is RFC 3339 with an offset and a real date (T24-003).
func TestRFC3339Offset(t *testing.T) {
	for _, s := range []string{"2026-11-26T14:00:00Z", "2026-11-26T14:00:00+09:00", "2026-11-26T14:00:00.123456789-05:30", "2024-02-29T00:00:00Z"} {
		if !validRFC3339Offset(s) {
			t.Errorf("validRFC3339Offset(%q) = false, want true", s)
		}
	}
	for _, s := range []string{"2026-11-26 14:00", "2026-11-26T14:00:00", "2026-02-29T00:00:00Z", "2026-11-26T24:00:00Z", "2026-11-26T14:00:60Z", "2026-11-26T14:00:00+24:00", "2026-11-26T14:00:00z"} {
		if validRFC3339Offset(s) {
			t.Errorf("validRFC3339Offset(%q) = true, want false", s)
		}
	}
}

// TestBoardListBounds: the board list's query length (runes), its Cc rule and U+0000 first, and
// the limit bounds, written as an integer or with an exponent (T24-021, T24 §5.5).
func TestBoardListBounds(t *testing.T) {
	list := func(options string) []byte { return widgetBoard(`{"kind":"boardList","options":` + options + `}`) }
	search := func(q string) []byte {
		b, _ := json.Marshal(q)
		return list(`{"mode":"search","query":` + string(b) + `}`)
	}
	cases := []struct {
		name string
		raw  []byte
		want string // "" = valid
	}{
		{"query 100 runes", search(strings.Repeat("é", 100)), ""},
		{"limit 1", list(`{"limit":1}`), ""},
		{"limit 50", list(`{"limit":50}`), ""},
		{"limit 1e1", list(`{"limit":1e1}`), ""},
		{"query U+0085", search("a\u0085b"), opts + "/query board.options.query.invalid"},
		{"query U+0000", search("a\u0000"), opts + "/query board.string.nul"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseNewBoard(tc.raw)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("ParseNewBoard = %v, want ok", err)
				}
				return
			}
			got := fieldsOf(t, err)
			if len(got) != 1 || got[0].Pointer+" "+got[0].MessageKey != tc.want {
				t.Errorf("fields = %v, want [%s]", got, tc.want)
			}
		})
	}
}

// geomapBoard is a one-panel board whose geomap panel has options and, when given, thresholds.
func geomapBoard(options, thresholds string) []byte {
	vis := `{"kind":"geomap","options":` + options
	if thresholds != "" {
		vis += `,"thresholds":` + thresholds
	}
	return []byte(`{"title":"B","panels":[{"id":"p-1","title":"A","grid":{"x":0,"y":0,"w":6,"h":8},"query":{"lang":"promql","text":"up"},"vis":` + vis + `}}],"sections":[]}`)
}

// unit:board-spec-geomap (#234 Part 1 §3.3, T24 §5.15): the geomap option rules, as the client's
// boards/spec.test.ts.
func TestGeomapRules(t *testing.T) {
	const th = `{"direction":"above","steps":[{"value":1,"state":"watch","label":""}]}`
	bad := func(key string) string { return opts + "/" + key + " board.options." + key + ".invalid" }
	cases := []struct {
		name, options, thresholds string
		want                      string // "" = valid
	}{
		{"empty", `{}`, "", ""},
		{"nulls", `{"groupBy":null,"view":null}`, "", ""},
		{"symbol null", `{"symbol":null}`, "", opts + "/symbol board.json.null"},
		{"view member null", `{"view":{"lat":0,"lon":0,"zoom":null}}`, "", opts + "/view/zoom board.json.null"},
		{"colour state", `{"colour":"state"}`, th, ""},
		{"colour state, no thresholds", `{"colour":"state"}`, "", bad("colour")},
		{"colour pink", `{"colour":"pink"}`, th, bad("colour")},
		{"size min 2", `{"size":{"min":2}}`, "", ""},
		{"size 40 40", `{"size":{"min":40,"max":40}}`, "", ""},
		{"size fixed", `{"size":{"by":"fixed"}}`, "", ""},
		{"size max 4", `{"size":{"max":4}}`, "", ""},
		{"size empty", `{"size":{}}`, "", ""},
		{"size min 1", `{"size":{"min":1}}`, "", bad("size")},
		{"size 5 4", `{"size":{"min":5,"max":4}}`, "", bad("size")},
		{"size max 41", `{"size":{"max":41}}`, "", bad("size")},
		{"size min 30", `{"size":{"min":30}}`, "", bad("size")},
		{"size by area", `{"size":{"by":"area"}}`, "", bad("size")},
		{"view edges", `{"view":{"lat":85.0511,"lon":-180,"zoom":0}}`, "", ""},
		{"view far edges", `{"view":{"lat":-85.0511,"lon":179.999,"zoom":14}}`, "", ""},
		{"view lat", `{"view":{"lat":85.06,"lon":0,"zoom":1}}`, "", bad("view")},
		{"view lon 180", `{"view":{"lat":0,"lon":180,"zoom":1}}`, "", bad("view")},
		{"view lon -180.1", `{"view":{"lat":0,"lon":-180.1,"zoom":1}}`, "", bad("view")},
		{"view zoom -1", `{"view":{"lat":0,"lon":0,"zoom":-1}}`, "", bad("view")},
		{"view zoom 15", `{"view":{"lat":0,"lon":0,"zoom":15}}`, "", bad("view")},
		{"location auto", `{"location":{"mode":"auto"}}`, "", ""},
		{"location coords", `{"location":{"mode":"coords","lat":"lat","lon":"lon"}}`, "", ""},
		{"location geohash", `{"location":{"mode":"geohash","field":"gh"}}`, "", ""},
		{"location iata", `{"location":{"mode":"lookup","field":"iata","gazetteer":"iata"}}`, "", ""},
		{"location region", `{"location":{"mode":"lookup","field":"r","gazetteer":"region","country":"GB"}}`, "", ""},
		{"location auto field", `{"location":{"mode":"auto","field":"x"}}`, "", bad("location")},
		{"location coords lat", `{"location":{"mode":"coords","lat":"lat"}}`, "", bad("location")},
		{"location coords 1x", `{"location":{"mode":"coords","lat":"1x","lon":"lon"}}`, "", bad("location")},
		{"location geohash", `{"location":{"mode":"geohash"}}`, "", bad("location")},
		{"location lookup", `{"location":{"mode":"lookup","field":"x"}}`, "", bad("location")},
		{"location moon", `{"location":{"mode":"lookup","field":"x","gazetteer":"moon"}}`, "", bad("location")},
		{"location iata country", `{"location":{"mode":"lookup","field":"x","gazetteer":"iata","country":"GB"}}`, "", bad("location")},
		{"location gb", `{"location":{"mode":"lookup","field":"x","gazetteer":"region","country":"gb"}}`, "", bad("location")},
		{"location map", `{"location":{"mode":"map"}}`, "", bad("location")},
		{"location no mode", `{"location":{"lat":"x"}}`, "", opts + "/location/mode board.json.required"},
		{"groupBy env", `{"groupBy":"env"}`, "", ""},
		{"groupBy empty", `{"groupBy":""}`, "", bad("groupBy")},
		{"symbol star", `{"symbol":"star"}`, "", bad("symbol")},
		{"labels none", `{"labels":"none"}`, "", ""},
		{"labels percent", `{"labels":"percent"}`, "", bad("labels")},
		{"cluster string", `{"cluster":"yes"}`, "", opts + "/cluster board.json.type"},
		{"tilt", `{"tilt":1}`, "", opts + "/tilt board.json.unknownKey"},
		{"projection", `{"projection":1}`, "", opts + "/projection board.json.unknownKey"},
		{"perspective", `{"perspective":1}`, "", opts + "/perspective board.json.unknownKey"},
		{"shadow", `{"shadow":1}`, "", opts + "/shadow board.json.unknownKey"},
		{"3d", `{"3d":1}`, "", opts + "/3d board.json.unknownKey"},
		{"depth", `{"depth":1}`, "", opts + "/depth board.json.unknownKey"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseNewBoard(geomapBoard(tc.options, tc.thresholds))
			if tc.want == "" {
				if err != nil {
					t.Fatalf("ParseNewBoard = %v, want ok", err)
				}
				return
			}
			got := fieldsOf(t, err)
			if len(got) != 1 || got[0].Pointer+" "+got[0].MessageKey != tc.want {
				t.Errorf("fields = %v, want [%s]", got, tc.want)
			}
		})
	}
}

// unit:board-spec-units (#290 §3.1, S3): unitIDs equal api/fixtures/board-spec/unit-ids.json, the
// client's UNIT_IDS.
func TestUnitIDs(t *testing.T) {
	var want []string
	if err := json.Unmarshal(fixture(t, "unit-ids.json"), &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(unitIDs, want) {
		t.Errorf("unitIDs = %v, want %v", unitIDs, want)
	}
}

// The suffix bounds (#290 §3.1): 1 to 16 code points, none of them White_Space or Cc; a code point
// outside the BMP counts once (U10, U11).
func TestUnitSuffix(t *testing.T) {
	board := func(unit string) []byte {
		return []byte(`{"title":"B","panels":[{"id":"p-1","title":"A","grid":{"x":0,"y":0,"w":6,"h":8},` +
			`"query":{"lang":"promql","text":"up"},"vis":{"kind":"line","unit":` + unit + `}}],"sections":[]}`)
	}
	const sfx = "/panels/0/vis/unit/suffix board.unit.suffix.invalid"
	for _, tc := range []struct{ name, unit, want string }{
		{"16 astral", `{"id":"custom","suffix":"` + strings.Repeat("\\ud835\\udc65", 16) + `"}`, ""},
		{"17 astral", `{"id":"custom","suffix":"` + strings.Repeat("\\ud835\\udc65", 17) + `"}`, sfx},
		{"16 ascii", `{"id":"custom","suffix":"` + strings.Repeat("a", 16) + `"}`, ""},
		{"empty", `{"id":"custom","suffix":""}`, sfx},
		{"tab", `{"id":"custom","suffix":"a\tb"}`, sfx},
		{"rps", `{"id":"custom","suffix":"rps"}`, ""},
		{"micro", `{"id":"custom","suffix":"µs/op"}`, ""},
		{"seconds", `{"id":"seconds"}`, ""},
		{"no id", `{"suffix":"x"}`, "/panels/0/vis/unit/id board.json.required"},
		{"id number", `{"id":1}`, "/panels/0/vis/unit/id board.json.type"},
		{"extra", `{"id":"bytes","prefix":"si"}`, "/panels/0/vis/unit/prefix board.json.unknownKey"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseNewBoard(board(tc.unit))
			if tc.want == "" {
				if err != nil {
					t.Fatalf("ParseNewBoard = %v, want ok", err)
				}
				return
			}
			got := fieldsOf(t, err)
			if len(got) != 1 || got[0].Pointer+" "+got[0].MessageKey != tc.want {
				t.Errorf("fields = %v, want [%s]", got, tc.want)
			}
		})
	}
}

// unit:board-spec-legend-format (#204): a legend name template is 1 to 256 code points; a code
// point outside the BMP counts once; any text is allowed (braces that are no placeholder stay
// literal when rendered).
func TestLegendFormat(t *testing.T) {
	board := func(kind, format string) []byte {
		f, _ := json.Marshal(format)
		return []byte(`{"title":"B","panels":[{"id":"p-1","title":"A","grid":{"x":0,"y":0,"w":6,"h":8},` +
			`"query":{"lang":"promql","text":"up"},"vis":{"kind":"` + kind + `","legendFormat":` + string(f) + `}}],"sections":[]}`)
	}
	const bad = "/panels/0/vis/legendFormat board.legendFormat.invalid"
	for _, tc := range []struct{ name, kind, format, want string }{
		{"256 ascii", "line", strings.Repeat("a", 256), ""},
		{"257 ascii", "line", strings.Repeat("a", 257), bad},
		{"256 astral", "bars", strings.Repeat("\U0001D465", 256), ""},
		{"257 astral", "bars", strings.Repeat("\U0001D465", 257), bad},
		{"empty", "stat", "", bad},
		{"template", "barchart", "{{instance}} select", ""},
		{"literal braces", "heatmap", "{x} }}{{ {{}}", ""},
		{"tab and newline", "geomap", "a\tb\nc", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseNewBoard(board(tc.kind, tc.format))
			if tc.want == "" {
				if err != nil {
					t.Fatalf("ParseNewBoard = %v, want ok", err)
				}
				return
			}
			got := fieldsOf(t, err)
			if len(got) != 1 || got[0].Pointer+" "+got[0].MessageKey != tc.want {
				t.Errorf("fields = %v, want [%s]", got, tc.want)
			}
		})
	}
}

// v28CanonicalSHA256 is the SHA-256 of v28-rank.json's canonical form; boards/spec.test.ts holds
// the same value, so the two canonical forms are byte-equal.
const v28CanonicalSHA256 = "57eea3c195fd98730471c33d764834a644cbc5006526f1757f37086393a2b791"

// unit:board-spec-rank (#543; SRF-079 AC 4, T24 §5.0): board spec v28, the rank version. The
// fixture holds a query ranked by max, one per step, a multi-query ref by p95 beside an expression
// and a bottomk by last value in a section; its first panel's query carries rankBy, for
// itest:board-spec-old-binary. It is valid and readable by this version only, round-trips
// canonically, and v27 upcasts unchanged.
func TestV28RankFixture(t *testing.T) {
	raw := fixture(t, "v28-rank.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c, err := Canonical(b)
	if err != nil {
		t.Fatal(err)
	}
	want, err := Canonical(raw)
	if err != nil {
		t.Fatal(err)
	}
	if string(c) != string(want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v28CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v28CanonicalSHA256)
	}
	for i, wantBy := range []string{"max", "step"} {
		q := b.Panels[i].Query
		if q == nil || q.RankBy == nil || *q.RankBy != wantBy {
			t.Errorf("panel %d query %+v, want rankBy %s", i, q, wantBy)
		}
	}
	if r := b.Panels[2].Queries[0].RankBy; r == nil || *r != "p95" {
		t.Errorf("ref A rankBy %v, want p95", r)
	}
	v27 := fixture(t, "v27-colour-by.json")
	if _, err := DecodeBoardUpTo(v27, 27, 28); err != nil {
		t.Errorf("DecodeBoardUpTo(v27-colour-by, 27, 28): %v", err)
	}
	if _, err := DecodeBoardUpTo(raw, 28, 27); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v28, 28, 27) = %v, want ErrSchemaTooNew", err)
	}
	if _, err := DecodeBoard(raw, 34); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoard(v28, 34) = %v, want ErrSchemaTooNew", err)
	}
}

// v29CanonicalSHA256 is the SHA-256 of v29-instant-kinds.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v29CanonicalSHA256 = "fc96c86ccc6ff552e5d78a5ec0baf66332fccde21c0cbec8b52944e0c3b08ede"

// unit:board-spec-instant-kinds (#551; T22-020, T11-016): board spec v29, the instant-kinds
// version. The fixture holds an instant bar chart, pie, bar gauge and histogram and a range bar
// chart; its first panel's first option is queryType, for itest:board-spec-old-binary. It is valid
// and readable by this version only, round-trips canonically, and v28 upcasts unchanged.
func TestV29InstantKindsFixture(t *testing.T) {
	raw := fixture(t, "v29-instant-kinds.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c, err := Canonical(b)
	if err != nil {
		t.Fatal(err)
	}
	want, err := Canonical(raw)
	if err != nil {
		t.Fatal(err)
	}
	if string(c) != string(want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v29CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v29CanonicalSHA256)
	}
	for i, wantType := range []string{"instant", "instant", "instant", "instant", "range"} {
		o := b.Panels[i].Vis.Options
		if o == nil || o.QueryType == nil || *o.QueryType != wantType {
			t.Errorf("panel %d options %+v, want queryType %s", i, o, wantType)
		}
	}
	v28 := fixture(t, "v28-rank.json")
	up, err := DecodeBoardUpTo(v28, 28, 29)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v28-rank, 28, 29): %v", err)
	}
	parsed, err := ParseBoard(v28)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v28-rank, 28, 29) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 29, 28); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v29, 29, 28) = %v, want ErrSchemaTooNew", err)
	}
	if _, err := DecodeBoard(raw, 34); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoard(v29, 34) = %v, want ErrSchemaTooNew", err)
	}
}

// v30CanonicalSHA256 is the SHA-256 of v30-grouped-bars.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v30CanonicalSHA256 = "e65fb8140f07e7e671fb1ef22dd070a6659410618ab8b036f05e82f1dda09e23"

// unit:board-spec-grouped (#434; T22 §4.9.2, T11-016): board spec v30, the grouped-bars version.
// The fixture holds four bar charts: grouped by region, stacked, percent (instant) and a null
// groupBy; its first panel's first option is groupBy, for itest:board-spec-old-binary. It is valid
// and readable by this version only, its canonical form is the client's, and v29 upcasts unchanged.
func TestV30GroupedBarsFixture(t *testing.T) {
	raw := fixture(t, "v30-grouped-bars.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c, err := Canonical(raw)
	if err != nil {
		t.Fatal(err)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v30CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v30CanonicalSHA256)
	}
	str := func(s *string) string {
		if s == nil {
			return "<nil>"
		}
		return *s
	}
	for i, want := range []struct{ by, mode string }{
		{"region", "<nil>"}, {"region", "stacked"}, {"region", "percent"}, {"<nil>", "<nil>"},
	} {
		o := b.Panels[i].Vis.Options
		if o == nil || str(o.GroupBy) != want.by || str(o.GroupMode) != want.mode {
			t.Errorf("panel %d options %+v, want groupBy %s groupMode %s", i, o, want.by, want.mode)
		}
	}
	v29 := fixture(t, "v29-instant-kinds.json")
	up, err := DecodeBoardUpTo(v29, 29, 30)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v29-instant-kinds, 29, 30): %v", err)
	}
	parsed, err := ParseBoard(v29)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v29-instant-kinds, 29, 30) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 30, 29); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v30, 30, 29) = %v, want ErrSchemaTooNew", err)
	}
	if _, err := DecodeBoard(raw, 30); err != nil {
		t.Errorf("DecodeBoard(v30, 30) = %v, want nil", err)
	}
	if _, err := DecodeBoard(raw, 34); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoard(v30, 34) = %v, want ErrSchemaTooNew", err)
	}
}

// The grouped-bars rules (#434; T22 §4.9.2; the client's barchartRules): groupBy a label other
// than a non-empty categoryBy, or null; groupMode listed and only with groupBy. A histogram keeps
// stack and overlay.
func TestGroupedBarsRules(t *testing.T) {
	bad := func(key string) string { return opts + "/" + key + " board.options." + key + ".invalid" }
	for _, c := range []struct {
		name, kind, options, want string
	}{
		{"by", "barchart", `{"groupBy":"region"}`, ""},
		{"by null", "barchart", `{"groupBy":null}`, ""},
		{"stacked", "barchart", `{"groupBy":"region","groupMode":"stacked"}`, ""},
		{"percent", "barchart", `{"categoryBy":"version","groupBy":"region","groupMode":"percent"}`, ""},
		{"grouped", "barchart", `{"categoryBy":"","groupBy":"version","groupMode":"grouped"}`, ""},
		{"mode alone", "barchart", `{"groupMode":"grouped"}`, bad("groupMode")},
		{"mode null by", "barchart", `{"groupBy":null,"groupMode":"stacked"}`, bad("groupMode")},
		{"mode stack", "barchart", `{"groupBy":"region","groupMode":"stack"}`, bad("groupMode")},
		{"same label", "barchart", `{"categoryBy":"version","groupBy":"version"}`, bad("groupBy")},
		{"empty", "barchart", `{"groupBy":""}`, bad("groupBy")},
		{"pattern", "barchart", `{"groupBy":"1x"}`, bad("groupBy")},
		{"hist stack", "histogram", `{"groupBy":"region","groupMode":"stack"}`, ""},
		{"hist overlay alone", "histogram", `{"groupMode":"overlay"}`, ""},
		{"hist stacked", "histogram", `{"groupMode":"stacked"}`, bad("groupMode")},
		{"pie", "pie", `{"groupBy":"region"}`, opts + "/groupBy board.json.unknownKey"},
	} {
		t.Run(c.name, func(t *testing.T) {
			raw := `{"title":"B","panels":[{"id":"p-1","title":"A","grid":{"x":0,"y":0,"w":6,"h":8},` +
				`"query":{"lang":"promql","text":"up"},"vis":{"kind":"` + c.kind + `","options":` + c.options + `}}],"sections":[]}`
			got := ""
			if _, err := ParseNewBoard([]byte(raw)); err != nil {
				fs := fieldsOf(t, err)
				for _, f := range fs {
					got += f.Pointer + " " + f.MessageKey
				}
			}
			if got != c.want {
				t.Errorf("%s = %q, want %q", c.options, got, c.want)
			}
		})
	}
}
