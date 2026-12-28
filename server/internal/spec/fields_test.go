package spec

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// v31CanonicalSHA256 is the SHA-256 of v31-fields.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v31CanonicalSHA256 = "5c3060558ca8557a2c1c1127ae588e2144f5962acce92d0f7d81fe7f6ede2fcc"

// unit:board-spec-fields (#421; T28-008, T28 §6, T11-016): board spec v31, the field-config
// version. The fixture holds a line with regex, name and type overrides, a stat with defaults and
// a two-query line with query overrides; its first panel's vis has fields first after its kind,
// for itest:board-spec-old-binary. It is valid and readable by this version only, its canonical
// form is the client's, and #434's v30 fixture upcasts unchanged.
func TestV31FieldsFixture(t *testing.T) {
	raw := fixture(t, "v31-fields.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c, err := Canonical(raw)
	if err != nil {
		t.Fatal(err)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v31CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v31CanonicalSHA256)
	}
	var counts []int
	for _, p := range b.Panels {
		if p.Vis.Fields == nil {
			t.Fatalf("panel %s: no fields", p.ID)
		}
		counts = append(counts, len(p.Vis.Fields.Overrides))
	}
	if fmt.Sprint(counts) != "[3 1 2]" {
		t.Errorf("overrides per panel = %v, want [3 1 2]", counts)
	}
	if f := b.Panels[0].Vis.Fields; f.Defaults == nil || f.Defaults.Decimals == nil || *f.Defaults.Decimals != 1 ||
		f.Overrides[0].Match.By != "regex" || f.Overrides[0].Match.Pattern == nil || *f.Overrides[0].Match.Pattern != "^rx.*" ||
		f.Overrides[0].Set.Unit == nil || f.Overrides[0].Set.Unit.ID != "bits" {
		t.Errorf("panel 0 fields = %+v", f)
	}
	v30 := fixture(t, "v30-grouped-bars.json")
	up, err := DecodeBoardUpTo(v30, 30, 31)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v30-grouped-bars, 30, 31): %v", err)
	}
	parsed, err := ParseBoard(v30)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v30-grouped-bars, 30, 31) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 31, 30); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v31, 31, 30) = %v, want ErrSchemaTooNew", err)
	}
	if _, err := DecodeBoard(raw, 31); err != nil {
		t.Errorf("DecodeBoard(v31, 31) = %v, want nil", err)
	}
	if _, err := DecodeBoard(raw, 42); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoard(v31, 42) = %v, want ErrSchemaTooNew", err)
	}
}

// v34CanonicalSHA256 is the SHA-256 of v34-field-style.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v34CanonicalSHA256 = "e6c6717a0ef60c0e3272b832499886f69baadb51b09f38e4cca6c48e5ea4b0a6"

// unit:board-spec-field-style (#565; T28-001, T28-008, T11-016): board spec v34, the field-style
// version. The fixture holds a stacked line with a right-axis dashed override and a bars one, and
// a line with a negated, dotted one; its first override's set has style first, for
// itest:board-spec-old-binary. It is valid and readable by this version only, its canonical form is
// the client's, and v33's fixture upcasts unchanged.
func TestV34FieldStyle(t *testing.T) {
	raw := fixture(t, "v34-field-style.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v34CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v34CanonicalSHA256)
	}
	first := b.Panels[0].Vis.Fields.Overrides[0].Set
	if first.Style == nil || first.Style.LineWidth == nil || *first.Style.LineWidth != 2.5 || fmt.Sprint(first.Style.Dash) != "[6 3]" {
		t.Errorf("panel 0 override 0 style = %+v", first.Style)
	}
	v33 := fixture(t, "v33-log-patterns.json")
	up, err := DecodeBoardUpTo(v33, 33, 34)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v33-log-patterns, 33, 34): %v", err)
	}
	parsed, err := ParseBoard(v33)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v33-log-patterns, 33, 34) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 34, 33); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v34, 34, 33) = %v, want ErrSchemaTooNew", err)
	}
}

// unit:board-spec-field-style (#565, T27-003): each option of a line but colourBy and tooltip is a
// style key, so a key added to a line's options is decided on here.
func TestLineStyleKeys(t *testing.T) {
	var names []string
	for _, f := range lineStyleShape {
		names = append(names, f.name)
	}
	want := slices.DeleteFunc(slices.Clone(optionKinds["line"]), func(k string) bool {
		return k == "colourBy" || k == "tooltip"
	})
	slices.Sort(names)
	slices.Sort(want)
	if !slices.Equal(names, want) {
		t.Errorf("style keys = %v, want %v", names, want)
	}
}

// regexRow is one row of api/fixtures/field-config/regex.json.
type regexRow struct {
	Pattern string `json:"pattern"`
	Valid   bool   `json:"valid"`
}

// unit:board-spec-fields (#421, T28-002): the portable regex rules R1 to R7 give each pattern of
// the shared corpus the validity the client's checkFields gives it.
func TestRegexCorpus(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "api", "fixtures", "field-config", "regex.json"))
	if err != nil {
		t.Fatal(err)
	}
	var rows []regexRow
	if err := json.Unmarshal(b, &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) < 33 {
		t.Fatalf("%d rows, want at least 33", len(rows))
	}
	for _, r := range rows {
		if got := portableRegexIssue(r.Pattern); got != !r.Valid {
			t.Errorf("portableRegexIssue(%q) = %v, want %v", r.Pattern, got, !r.Valid)
		}
	}
}

// The field rules (#421, T28 §6): fields only on line and stat; a stat refuses axisPlacement and
// defaults.min and max (their home is options.min and max, T28-003).
func TestFieldsRules(t *testing.T) {
	for _, c := range []struct {
		name, kind, fields, want string
	}{
		{"line", "line", `{"defaults":{"decimals":2,"min":0,"max":1},"overrides":[{"match":{"by":"name","name":"a"},"set":{"axisPlacement":"right"}}]}`, ""},
		{"stat", "stat", `{"defaults":{"decimals":2,"noValue":"n/a"},"overrides":[{"match":{"by":"query","ref":"B"},"set":{"min":0,"max":5}}]}`, ""},
		{"empty", "line", `{}`, ""},
		{"none", "line", `{"overrides":[]}`, ""},
		{"heatmap", "heatmap", `{}`, "/panels/0/vis/fields board.json.unknownKey"},
		{"stat axis", "stat", `{"overrides":[{"match":{"by":"name","name":"a"},"set":{"axisPlacement":"left"}}]}`,
			"/panels/0/vis/fields/overrides/0/set/axisPlacement board.json.unknownKey"},
		{"regex", "line", `{"overrides":[{"match":{"by":"regex","pattern":"\\b"},"set":{"decimals":1}}]}`,
			"/panels/0/vis/fields/overrides/0/match/pattern board.fields.regex.invalid"},
	} {
		t.Run(c.name, func(t *testing.T) {
			raw := `{"title":"B","panels":[{"id":"p-1","title":"A","grid":{"x":0,"y":0,"w":6,"h":8},` +
				`"query":{"lang":"promql","text":"up"},"vis":{"kind":"` + c.kind + `","fields":` + c.fields + `}}],"sections":[]}`
			got := ""
			if _, err := ParseNewBoard([]byte(raw)); err != nil {
				for _, f := range fieldsOf(t, err) {
					got += f.Pointer + " " + f.MessageKey
				}
			}
			if got != c.want {
				t.Errorf("%s = %q, want %q", c.fields, got, c.want)
			}
		})
	}
}

// unit:field-format-parity (#421 review r1, T28-002): the stored patterns of resolve.json's
// "invalid-*" cases that match no field in the browser and the engine are refused here too, and
// every other regex override of the corpus is valid.
func TestResolveCorpusPatterns(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "api", "fixtures", "field-config", "resolve.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name string `json:"name"`
		Vis  struct {
			Fields struct {
				Overrides []struct {
					Match FieldMatcher `json:"match"`
				} `json:"overrides"`
			} `json:"fields"`
		} `json:"vis"`
		Want []struct {
			MatchedBy []int `json:"matchedBy"`
		} `json:"want"`
	}
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	refused := 0
	for _, c := range cases {
		invalid := strings.HasPrefix(c.Name, "invalid-")
		matched := map[int]bool{}
		for _, w := range c.Want {
			for _, i := range w.MatchedBy {
				matched[i] = true
			}
		}
		for i, o := range c.Vis.Fields.Overrides {
			if o.Match.By != "regex" || o.Match.Pattern == nil {
				continue
			}
			p := *o.Match.Pattern
			want := invalid && !matched[i]
			if got := portableRegexIssue(p); got != want {
				t.Errorf("%s: portableRegexIssue(%q) = %v, want %v", c.Name, p, got, want)
			}
			if want {
				refused++
			}
		}
	}
	if refused < 6 {
		t.Errorf("%d refused stored patterns, want at least 6", refused)
	}
}
