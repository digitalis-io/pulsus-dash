package spec

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "api", "fixtures", "board-spec", name)) //nolint:gosec // fixture names are constants of the tests
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func canon(t *testing.T, v any) []byte {
	t.Helper()
	b, err := Canonical(v)
	if err != nil {
		t.Fatalf("Canonical: %v", err)
	}
	return b
}

func TestV1FixturesRoundTrip(t *testing.T) {
	for _, name := range []string{"v1-minimal.json", "v1-full.json"} {
		t.Run(name, func(t *testing.T) {
			raw := fixture(t, name)
			b, err := ParseBoard(raw)
			if err != nil {
				t.Fatalf("ParseBoard: %v", err)
			}
			if got, want := canon(t, b), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", got, want)
			}
			again, err := ParseBoard(canon(t, b))
			if err != nil {
				t.Fatalf("ParseBoard(canonical): %v", err)
			}
			if !reflect.DeepEqual(again, b) {
				t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
			}
		})
	}
}

func TestUpcasterAcceptsV1Unchanged(t *testing.T) {
	for _, name := range []string{"v1-minimal.json", "v1-full.json"} {
		t.Run(name, func(t *testing.T) {
			raw := fixture(t, name)
			b, err := DecodeBoard(raw, 1)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 1): %v", err)
			}
			if got, want := canon(t, b), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 1) = %s, want %s", got, want)
			}
			// Version 2 adds members only: a v1 spec is the identity upcast (T11-016).
			b2, err := DecodeBoard(raw, 2)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 2): %v", err)
			}
			if got, want := canon(t, b2), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 2) = %s, want %s", got, want)
			}
			// Version 3 adds members only (#173): the identity upcast again.
			b3, err := DecodeBoard(raw, 3)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 3): %v", err)
			}
			if got, want := canon(t, b3), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 3) = %s, want %s", got, want)
			}
			// Version 4 adds tags (#215): the identity upcast again.
			b4, err := DecodeBoard(raw, 4)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 4): %v", err)
			}
			if got, want := canon(t, b4), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 4) = %s, want %s", got, want)
			}
			// Version 5 adds widgets (#198 Part 1): query optional, text and clock; the identity again.
			b5, err := DecodeBoard(raw, 5)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 5): %v", err)
			}
			if got, want := canon(t, b5), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 5) = %s, want %s", got, want)
			}
			// Version 6 adds the board list (#216 Part 1): the identity again.
			b6, err := DecodeBoard(raw, 6)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 6): %v", err)
			}
			if got, want := canon(t, b6), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 6) = %s, want %s", got, want)
			}
			// Version 7 adds the geomap (#234 Part 1): the identity again.
			b7, err := DecodeBoard(raw, 7)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 7): %v", err)
			}
			if got, want := canon(t, b7), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 7) = %s, want %s", got, want)
			}
			// Version 8 adds vis.unit, the units version (#290): the identity again.
			b8, err := DecodeBoard(raw, 8)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 8): %v", err)
			}
			if got, want := canon(t, b8), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 8) = %s, want %s", got, want)
			}
			// Version 9 adds variables, the variables version (#289): the identity again.
			b9, err := DecodeBoard(raw, 9)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 9): %v", err)
			}
			if got, want := canon(t, b9), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 9) = %s, want %s", got, want)
			}
			// Version 10 adds vis.legendFormat, the legend-name version (#204): the identity again.
			b10, err := DecodeBoard(raw, 10)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 10): %v", err)
			}
			if got, want := canon(t, b10), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 10) = %s, want %s", got, want)
			}
			// Version 11 adds list legends, the legend-list version (#295): the identity again.
			b11, err := DecodeBoard(raw, 11)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 11): %v", err)
			}
			if got, want := canon(t, b11), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 11) = %s, want %s", got, want)
			}
			// Version 12 adds the log display options, the log-display version (#298): the identity again.
			b12, err := DecodeBoard(raw, 12)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 12): %v", err)
			}
			if got, want := canon(t, b12), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 12) = %s, want %s", got, want)
			}
			// Version 13 adds the board refresh and time zone, the refresh-zone version (#294).
			b13, err := DecodeBoard(raw, 13)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 13): %v", err)
			}
			if got, want := canon(t, b13), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 13) = %s, want %s", got, want)
			}
			// Version 14 adds a stat's queryType, the stat-instant version (#292): the identity again.
			b14, err := DecodeBoard(raw, 14)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 14): %v", err)
			}
			if got, want := canon(t, b14), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 14) = %s, want %s", got, want)
			}
			// Version 15 adds queries, the multi-query version (#204): the identity again.
			b15, err := DecodeBoard(raw, 15)
			if err != nil {
				t.Fatalf("DecodeBoard(raw, 15): %v", err)
			}
			if got, want := canon(t, b15), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("DecodeBoard(raw, 15) = %s, want %s", got, want)
			}
			// Versions 16 to 20 (#370, #372, #170, #414, #405) and 21, the histogram version
			// (#208): the identity again.
			for _, v := range []int64{16, 17, 18, 19, 20, 21} {
				bv, err := DecodeBoard(raw, v)
				if err != nil {
					t.Fatalf("DecodeBoard(raw, %d): %v", v, err)
				}
				if got, want := canon(t, bv), canon(t, raw); !bytes.Equal(got, want) {
					t.Errorf("DecodeBoard(raw, %d) = %s, want %s", v, got, want)
				}
			}
			// Version 22 adds a line's draw style (#406), and 23 its interpolation and missing data
			// (#407): the identity again.
			for _, v := range []int64{22, 23} {
				bv, err := DecodeBoard(raw, v)
				if err != nil {
					t.Fatalf("DecodeBoard(raw, %d): %v", v, err)
				}
				if got, want := canon(t, bv), canon(t, raw); !bytes.Equal(got, want) {
					t.Errorf("DecodeBoard(raw, %d) = %s, want %s", v, got, want)
				}
			}
			// Versions 24 to 26 (#408, the table-instant fix, #430), 27, the colour-by version
			// (#484), 28, the rank version (#543), 29, the instant-kinds version (#551), 30, the
			// grouped-bars version (#434), 31, the field-config version (#421), 32, the tooltip
			// version (#583), 33, the log-patterns version (#376), 34, the field-style version
			// (#565), 35, the pie-style version (T22 §6.5.3), 36, the table-fields version, 37, the min-step version, 38, the
			// all-listed version (#888), 39, the tile-fields version (#565), 40,
			// the description version, 41, the legend-table version, 42, the field-colour version (#888), 43, the field-mappings version (#423), 44, the field-thresholds version, 45, the colour-by-value version (#422), 46, the text version (#888), and 47, the shown version: the identity again.
			for _, v := range []int64{24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47} {
				bv, err := DecodeBoard(raw, v)
				if err != nil {
					t.Fatalf("DecodeBoard(raw, %d): %v", v, err)
				}
				if got, want := canon(t, bv), canon(t, raw); !bytes.Equal(got, want) {
					t.Errorf("DecodeBoard(raw, %d) = %s, want %s", v, got, want)
				}
			}
			if _, err := DecodeBoard(raw, 48); !errors.Is(err, ErrSchemaTooNew) {
				t.Errorf("DecodeBoard(raw, 48) = %v, want ErrSchemaTooNew", err)
			}
			if _, err := DecodeBoard(raw, 0); !errors.Is(err, ErrSchemaVersion) {
				t.Errorf("DecodeBoard(raw, 0) = %v, want ErrSchemaVersion", err)
			}
		})
	}
}

func TestMinimalContentHash(t *testing.T) {
	c := canon(t, fixture(t, "v1-minimal.json"))
	if want := `{"panels":[],"sections":[],"title":"New board"}`; string(c) != want {
		t.Errorf("Canonical = %s, want %s", c, want)
	}
	h := ContentHash(c)
	if got, want := hex.EncodeToString(h[:]), "f40543b019d375e2e7aa7965bfb4a7fe190d742bcc402550e821a5523725bb37"; got != want {
		t.Errorf("ContentHash = %s, want %s", got, want)
	}
}

func TestV2FixtureRoundTrip(t *testing.T) {
	for _, name := range []string{"v2-full.json", "v2-threshold-bounds.json"} {
		t.Run(name, func(t *testing.T) {
			raw := fixture(t, name)
			b, err := ParseBoard(raw)
			if err != nil {
				t.Fatalf("ParseBoard: %v", err)
			}
			if got, want := canon(t, b), canon(t, raw); !bytes.Equal(got, want) {
				t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", got, want)
			}
		})
	}
}

func TestDecodeBoardUpTo(t *testing.T) {
	raw := fixture(t, "v2-full.json")
	if _, err := DecodeBoardUpTo(raw, 2, 1); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(raw, 2, 1) = %v, want ErrSchemaTooNew", err)
	}
	b, err := DecodeBoardUpTo(raw, 2, 2)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(raw, 2, 2): %v", err)
	}
	if got, want := canon(t, b), canon(t, raw); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(raw, 2, 2) = %s, want %s", got, want)
	}
	if BoardSchemaVersion != 47 {
		t.Errorf("BoardSchemaVersion = %d, want 47", BoardSchemaVersion)
	}
}

// v3CanonicalSHA256 is the SHA-256 of v3-full.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v3CanonicalSHA256 = "293e4cd4027bf9803c3ce2e467f36d8c41fb0f5b102804b496700df48c22d193"

// unit:board-spec v3 (#173 Part 1): v3-full holds every option key of each kind, categoryBy ”
// and absent and "version", min 0 with max 500, line with {} and a section.
func TestV3FixtureRoundTrip(t *testing.T) {
	raw := fixture(t, "v3-full.json")
	b, err := ParseBoard(raw)
	if err != nil {
		t.Fatalf("ParseBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v3CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v3CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if _, err := DecodeBoardUpTo(raw, 3, 2); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(raw, 3, 2) = %v, want ErrSchemaTooNew", err)
	}
	b3, err := DecodeBoardUpTo(raw, 3, 3)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(raw, 3, 3): %v", err)
	}
	if got := canon(t, b3); !bytes.Equal(got, c) {
		t.Errorf("DecodeBoardUpTo(raw, 3, 3) = %s, want %s", got, c)
	}
	for _, name := range []string{"v2-full.json", "v2-threshold-bounds.json"} {
		v2 := fixture(t, name)
		up, err := DecodeBoard(v2, 2)
		if err != nil {
			t.Fatalf("DecodeBoard(%s, 2): %v", name, err)
		}
		if got, want := canon(t, up), canon(t, v2); !bytes.Equal(got, want) {
			t.Errorf("DecodeBoard(%s, 2) = %s, want %s", name, got, want)
		}
	}
}

// v4CanonicalSHA256 is the SHA-256 of v4-board-tags.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v4CanonicalSHA256 = "1ee8fecd5dbd9f6d70f5b8552f8a5aeb312f9499c5e969ff7d2a231d753e3a3f"

// unit:board-spec v4 (#215, T24-029): tags are kept in order, an empty list canonicalises to no
// key, and the previous release (schema 3) refuses a v4 row.
func TestV4FixtureRoundTrip(t *testing.T) {
	raw := fixture(t, "v4-board-tags.json")
	b, err := ParseBoard(raw)
	if err != nil {
		t.Fatalf("ParseBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	if !bytes.Contains(c, []byte(`"tags":["team:payments","prod"]`)) {
		t.Errorf("Canonical = %s, want the tags in their order", c)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v4CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v4CanonicalSHA256)
	}
	empty, err := ParseBoard([]byte(`{"title":"T","panels":[],"sections":[],"tags":[]}`))
	if err != nil {
		t.Fatalf("ParseBoard(tags []): %v", err)
	}
	if got, want := string(canon(t, empty)), `{"panels":[],"sections":[],"title":"T"}`; got != want {
		t.Errorf("Canonical(tags []) = %s, want %s", got, want)
	}
	v3 := fixture(t, "v3-full.json")
	up, err := DecodeBoardUpTo(v3, 3, 4)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v3-full, 3, 4): %v", err)
	}
	if got, want := canon(t, up), canon(t, v3); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v3-full, 3, 4) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 4, 3); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v4, 4, 3) = %v, want ErrSchemaTooNew", err)
	}
}

// The option tables (shape.go) equal api/fixtures/board-spec/option-keys.json, which the client's
// suite compares with boards/options.ts: each key's type, the members of the object keys (zones'
// items and countdown: required strings; the geomap's location, size and view: typed, required or
// optional, by v7), the nullable keys (v7) and the keys of each kind.
func TestOptionKeys(t *testing.T) {
	var want struct {
		Types         map[string]string                         `json:"types"`
		Members       map[string][]string                       `json:"members"`
		Kinds         map[string][]string                       `json:"kinds"`
		Nullable      []string                                  `json:"nullable"`
		ObjectMembers map[string]map[string][]string            `json:"objectMembers"`
		NestedMembers map[string]map[string][]string            `json:"nestedMembers"`
		Cell          map[string][]string                       `json:"cell"`
		KindTypes     map[string]map[string]map[string][]string `json:"kindTypes"`
	}
	if err := json.Unmarshal(fixture(t, "option-keys.json"), &want); err != nil {
		t.Fatal(err)
	}
	names := map[kind]string{kString: "string", kBool: "bool", kNumber: "number", kArray: "array", kObject: "object"}
	presence := map[bool]string{true: "required", false: "optional"}
	types := map[string]string{}
	members := map[string][]string{}
	objectMembers := map[string]map[string][]string{}
	nullable := []string{}
	for _, f := range optionFields {
		types[f.name] = names[f.t.kind]
		if f.t.nullable {
			nullable = append(nullable, f.name)
		}
		shape := f.t.shape
		if f.t.kind == kArray && f.t.elem != nil {
			shape = f.t.elem.shape
		}
		if len(shape) == 0 {
			continue
		}
		if _, nested := want.NestedMembers[f.name]; nested {
			// Board spec v18 (#170): the mappings' members and their members, flattened by dots.
			got := map[string][]string{}
			for _, m := range shape {
				got[m.name] = []string{names[m.t.kind], presence[m.required]}
				for _, n := range m.t.shape {
					got[m.name+"."+n.name] = []string{names[n.t.kind], presence[n.required]}
				}
			}
			if !reflect.DeepEqual(got, want.NestedMembers[f.name]) {
				t.Errorf("%s members = %v, want %v", f.name, got, want.NestedMembers[f.name])
			}
			continue
		}
		if _, typed := want.ObjectMembers[f.name]; typed {
			objectMembers[f.name] = map[string][]string{}
			for _, m := range shape {
				objectMembers[f.name][m.name] = []string{names[m.t.kind], presence[m.required]}
			}
			continue
		}
		for _, m := range shape {
			if !m.required || m.t.kind != kString {
				t.Errorf("%s.%s: required %v kind %v, want a required string", f.name, m.name, m.required, m.t.kind)
			}
			members[f.name] = append(members[f.name], m.name)
		}
	}
	if !reflect.DeepEqual(types, want.Types) {
		t.Errorf("option types = %v, want %v", types, want.Types)
	}
	if !reflect.DeepEqual(members, want.Members) {
		t.Errorf("option members = %v, want %v", members, want.Members)
	}
	if !reflect.DeepEqual(objectMembers, want.ObjectMembers) {
		t.Errorf("option object members = %v, want %v", objectMembers, want.ObjectMembers)
	}
	if !reflect.DeepEqual(nullable, want.Nullable) {
		t.Errorf("nullable options = %v, want %v", nullable, want.Nullable)
	}
	kinds := map[string][]string{}
	for _, k := range visKinds {
		names := []string{}
		for _, f := range optionShape(k) {
			names = append(names, f.name)
		}
		kinds[k] = names
	}
	if !reflect.DeepEqual(kinds, want.Kinds) {
		t.Errorf("option kinds = %v, want %v", kinds, want.Kinds)
	}
	typed := func(shape []field) map[string][]string {
		out := map[string][]string{}
		for _, m := range shape {
			out[m.name] = []string{names[m.t.kind], presence[m.required]}
		}
		return out
	}
	if got := typed(cellShape); !reflect.DeepEqual(got, want.Cell) {
		t.Errorf("cell members = %v, want %v", got, want.Cell)
	}
	kindTypes := map[string]map[string]map[string][]string{}
	for _, k := range visKinds {
		for _, f := range optionShape(k) {
			base, _ := lookup(optionFields, f.name)
			if f.t.kind == base.t.kind {
				continue
			}
			if kindTypes[k] == nil {
				kindTypes[k] = map[string]map[string][]string{}
			}
			kindTypes[k][f.name] = typed(f.t.elem.shape)
		}
	}
	if !reflect.DeepEqual(kindTypes, want.KindTypes) {
		t.Errorf("per-kind option types = %v, want %v", kindTypes, want.KindTypes)
	}
}

// v5CanonicalSHA256 is the SHA-256 of v5-widgets.json's canonical form; boards/spec.test.ts holds
// the same value, so the two canonical forms are byte-equal.
const v5CanonicalSHA256 = "a42813fc4b36e478ec6dac2a4b5707bd1c50377def15a749ea2d34a8b6bd134f"

// unit:board-spec-widgets (#198 Part 1, T24-003, T11-016): the widgets version. Only p-5 has a
// query; the fixture is valid, canonical and readable by this version only; v4 upcasts unchanged.
func TestV5WidgetsFixture(t *testing.T) {
	raw := fixture(t, "v5-widgets.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v5CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v5CanonicalSHA256)
	}
	var withQuery []string
	for _, p := range b.Panels {
		if p.Query != nil {
			withQuery = append(withQuery, p.ID)
		}
	}
	for _, s := range b.Sections {
		for _, p := range s.Panels {
			if p.Query != nil {
				withQuery = append(withQuery, p.ID)
			}
		}
	}
	if !reflect.DeepEqual(withQuery, []string{"p-5"}) {
		t.Errorf("panels with a query = %v, want [p-5]", withQuery)
	}
	if n := bytes.Count(c, []byte(`"query"`)); n != 1 {
		t.Errorf("canonical form holds %d query keys, want 1 (p-5)", n)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	v4 := fixture(t, "v4-board-tags.json")
	up, err := DecodeBoardUpTo(v4, 4, 5)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v4-board-tags, 4, 5): %v", err)
	}
	if got, want := canon(t, up), canon(t, v4); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v4-board-tags, 4, 5) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 5, 4); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v5, 5, 4) = %v, want ErrSchemaTooNew", err)
	}
	if z := b.Zones(); !reflect.DeepEqual(z, map[string]bool{"": true, "Asia/Tokyo": true, "America/New_York": true}) {
		t.Errorf("Zones() = %v", z)
	}
}

// v6CanonicalSHA256 is the SHA-256 of v6-board-list.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v6CanonicalSHA256 = "f34068a04a37a48064fc82720a092473249c985e3cfd9e0f30f8103fbb7b5e87"

// unit:board-spec-board-list (#216 Part 1, T24-003, T11-016, VIZ-031): the board-list version.
// Only p-5 has a query; the fixture is valid, canonical and readable by this version only; v5
// upcasts unchanged.
func TestV6BoardListFixture(t *testing.T) {
	raw := fixture(t, "v6-board-list.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v6CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v6CanonicalSHA256)
	}
	var withQuery []string
	for _, p := range b.Panels {
		if p.Query != nil {
			withQuery = append(withQuery, p.ID)
		}
	}
	for _, s := range b.Sections {
		for _, p := range s.Panels {
			if p.Query != nil {
				withQuery = append(withQuery, p.ID)
			}
		}
	}
	if !reflect.DeepEqual(withQuery, []string{"p-5"}) {
		t.Errorf("panels with a query = %v, want [p-5]", withQuery)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	v5 := fixture(t, "v5-widgets.json")
	up, err := DecodeBoardUpTo(v5, 5, 6)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v5-widgets, 5, 6): %v", err)
	}
	if got, want := canon(t, up), canon(t, v5); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v5-widgets, 5, 6) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 6, 5); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v6, 6, 5) = %v, want ErrSchemaTooNew", err)
	}
}

// unit:board-spec-geomap (#234 Part 1 §3.4, §3.5, T24 §5.15, T11-016): the geomap version. The
// fixture is valid and readable by this version only; parse, marshal and parse again give equal
// values, with every member key in lower case and present once; a null groupBy or view is stored
// absent; v6 upcasts unchanged.
func TestV7GeomapFixture(t *testing.T) {
	raw := fixture(t, "v7-geomap.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	if k := b.Panels[0].Vis.Kind; k != "geomap" {
		t.Errorf("panel 0 kind = %q, want geomap (itest:board-spec-old-binary)", k)
	}
	out, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	again, err := ParseBoard(out)
	if err != nil {
		t.Fatalf("ParseBoard(marshal): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Marshal(board)) = %+v, want %+v", again, b)
	}
	var m struct {
		Panels []struct {
			Vis struct {
				Options map[string]json.RawMessage `json:"options"`
			} `json:"vis"`
		} `json:"panels"`
	}
	if err := json.Unmarshal(out, &m); err != nil {
		t.Fatal(err)
	}
	keysOf := func(i int, key string) []string {
		var o map[string]json.RawMessage
		if err := json.Unmarshal(m.Panels[i].Vis.Options[key], &o); err != nil {
			t.Fatalf("panel %d %s: %v", i, key, err)
		}
		ks := make([]string, 0, len(o))
		for k := range o {
			ks = append(ks, k)
		}
		slices.Sort(ks)
		return ks
	}
	for _, c := range []struct {
		panel int
		key   string
		want  []string
	}{
		{1, "location", []string{"lat", "lon", "mode"}},
		{1, "size", []string{"by", "max", "min"}},
		{1, "view", []string{"lat", "lon", "zoom"}},
		{3, "location", []string{"field", "mode"}},
		{4, "location", []string{"field", "gazetteer", "mode"}},
		{5, "location", []string{"country", "field", "gazetteer", "mode"}},
	} {
		if got := keysOf(c.panel, c.key); !reflect.DeepEqual(got, c.want) {
			t.Errorf("panel %d %s keys = %v, want %v", c.panel, c.key, got, c.want)
		}
	}
	if n := len(m.Panels[2].Vis.Options); n != 0 {
		t.Errorf("panel 2 options = %v, want none (null is stored absent)", m.Panels[2].Vis.Options)
	}
	o := b.Panels[1].Vis.Options
	if o == nil || o.View == nil || *o.View != (GeoView{Lat: 50, Lon: 5, Zoom: 4}) {
		t.Errorf("panel 1 view = %+v", o)
	} else if o.Size == nil || *o.Size.By != "fixed" || *o.Size.Min != 6 || *o.Size.Max != 30 ||
		*o.Colour != "state" || *o.GroupBy != "env" || *o.Symbol != "diamond" || *o.Cluster || *o.WheelZoom ||
		o.Location == nil || o.Location.Mode != "coords" || *o.Location.Lat != "lat" || *o.Location.Lon != "lon" {
		t.Errorf("panel 1 options = %+v", *o)
	}
	if l := b.Panels[5].Vis.Options.Location; l == nil || *l.Country != "GB" || *l.Gazetteer != "region" || *l.Field != "r" {
		t.Errorf("panel 5 location = %+v", l)
	}
	v6 := fixture(t, "v6-board-list.json")
	up, err := DecodeBoardUpTo(v6, 6, 7)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v6-board-list, 6, 7): %v", err)
	}
	if got, want := canon(t, up), canon(t, v6); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v6-board-list, 6, 7) = %s, want %s", got, want)
	}
	if _, err := DecodeBoard(v6, 6); err != nil {
		t.Errorf("DecodeBoard(v6, 6) = %v", err)
	}
	if _, err := DecodeBoardUpTo(raw, 7, 6); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v7, 7, 6) = %v, want ErrSchemaTooNew", err)
	}
}

// v8CanonicalSHA256 is the SHA-256 of v8-units.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v8CanonicalSHA256 = "0dc7aaa6d4ab4a6d652ea4c75e083402ad220143b036f79b565f083920c77dd7"

// unit:board-spec-units (#290 §3.1, T22 §6.2, T11-016): the units version. The fixture holds every
// unit id on line panels (custom with a suffix) and a unit on stat, barchart, heatmap, geomap and
// logs; it is valid and readable by this version only, round-trips canonically, and v7 upcasts
// unchanged.
func TestV8UnitsFixture(t *testing.T) {
	raw := fixture(t, "v8-units.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v8CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v8CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	var m struct {
		Panels []struct {
			Vis struct {
				Kind string          `json:"kind"`
				Unit json.RawMessage `json:"unit"`
			} `json:"vis"`
		} `json:"panels"`
	}
	if err := json.Unmarshal(c, &m); err != nil {
		t.Fatal(err)
	}
	if len(m.Panels) == 0 || len(m.Panels[0].Vis.Unit) == 0 {
		t.Fatalf("panel 0 has no vis.unit (itest:board-spec-old-binary)")
	}
	var kinds []string
	for _, p := range m.Panels {
		if len(p.Vis.Unit) > 0 && !slices.Contains(kinds, p.Vis.Kind) {
			kinds = append(kinds, p.Vis.Kind)
		}
	}
	if want := []string{"line", "stat", "barchart", "heatmap", "geomap", "logs"}; !reflect.DeepEqual(kinds, want) {
		t.Errorf("kinds with a unit = %v, want %v", kinds, want)
	}
	v7 := fixture(t, "v7-geomap.json")
	up, err := DecodeBoardUpTo(v7, 7, 8)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v7-geomap, 7, 8): %v", err)
	}
	parsed7, err := ParseBoard(v7)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed7); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v7-geomap, 7, 8) = %s, want %s", got, want)
	}
	if _, err := DecodeBoard(v7, 7); err != nil {
		t.Errorf("DecodeBoard(v7, 7) = %v", err)
	}
	if _, err := DecodeBoardUpTo(raw, 8, 7); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v8, 8, 7) = %v, want ErrSchemaTooNew", err)
	}
}

// v9CanonicalSHA256 is the SHA-256 of v9-variables.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v9CanonicalSHA256 = "919f35ba2b06d948158101380f3ca19da64864b8d3dc99ee46b42ffa5ba01676"

// largeDefault is 200 distinct entries of 4-byte runes whose JSON array is total bytes (the
// rows of invalid.json build the same at 65 537).
func largeDefault(total int) []string {
	es := make([]string, 200)
	n := 2 + 199
	for i := range es {
		es[i] = strings.Repeat("\U0001F600", 80) + fmt.Sprintf("%03d", i)
		n += 2 + len(es[i])
	}
	for i := 0; n < total; i++ {
		es[i%200] += "z"
		n++
	}
	return es
}

// unit:board-spec (plan #289 §3.1, §3.2; IA-006, T11-016): board spec v9, the variables version.
// The fixture holds a query, a custom and a constant variable; it is valid and readable by this
// version only, round-trips canonically, and v8 upcasts unchanged.
func TestV9VariablesFixture(t *testing.T) {
	raw := fixture(t, "v9-variables.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v9CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v9CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	v8 := fixture(t, "v8-units.json")
	up, err := DecodeBoardUpTo(v8, 8, 9)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v8-units, 8, 9): %v", err)
	}
	parsed8, err := ParseBoard(v8)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed8); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v8-units, 8, 9) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 9, 8); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v9, 9, 8) = %v, want ErrSchemaTooNew", err)
	}

	// A multi default whose JSON array is exactly 65 536 bytes is valid (65 537 is a row of
	// invalid.json).
	big, _ := json.Marshal(map[string]any{"title": "B", "panels": []any{}, "sections": []any{}, "variables": []any{
		map[string]any{"name": "n", "label": "N", "kind": "query", "query": map[string]any{"lang": "promql", "text": "label_values(up, instance)"},
			"multi": true, "includeAll": true, "sort": "none", "refresh": "load", "default": largeDefault(65_536)}}})
	if _, err := ParseNewBoard(big); err != nil {
		t.Errorf("a 65 536-byte default: %v", err)
	}
}

// unit:board-spec (#289 §3.2, review r1): a variable query may reference earlier definitions and
// names the board does not define (legacy strings, from the URL); its own name or a later
// definition is board.variable.query.order.
func TestVariableQueryReferences(t *testing.T) {
	spec := func(text string) []byte {
		b, _ := json.Marshal(map[string]any{"title": "B", "panels": []any{}, "sections": []any{}, "variables": []any{
			map[string]any{"name": "a", "label": "", "kind": "custom", "values": []string{"x"}, "multi": false, "includeAll": false, "sort": "none"},
			map[string]any{"name": "n", "label": "", "kind": "query", "query": map[string]any{"lang": "promql", "text": text},
				"multi": false, "includeAll": false, "sort": "none", "refresh": "load"},
			map[string]any{"name": "z", "label": "", "kind": "custom", "values": []string{"x"}, "multi": false, "includeAll": false, "sort": "none"}}})
		return b
	}
	for _, text := range []string{`label_values(up{a="$a"}, b)`, `label_values(up{job="$job"}, b)`, `label_values(up{a="$a",j="${job}"}, b)`, `label_values(x[$__interval], b)`} {
		if _, err := ParseNewBoard(spec(text)); err != nil {
			t.Errorf("%s: %v", text, err)
		}
	}
	for _, text := range []string{`label_values(up{a="$n"}, b)`, `label_values(up{a="$z"}, b)`} {
		_, err := ParseNewBoard(spec(text))
		var ve *ValidationError
		if !errors.As(err, &ve) || len(ve.Fields) != 1 || ve.Fields[0] != (FieldError{Pointer: "/variables/1/query", MessageKey: "board.variable.query.order"}) {
			t.Errorf("%s: %v, want query.order", text, err)
		}
	}
}

// v10CanonicalSHA256 is the SHA-256 of v10-legend-format.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v10CanonicalSHA256 = "6c460f4a528ebd8c55ad9b9753a07f9ecac943f729ff4642a04d3dc268c895d0"

// unit:board-spec-legend-format (#204; T22-001, T11-016): board spec v10, the legend-name version.
// The fixture holds vis.legendFormat on line, bars, stat, barchart, heatmap and a section's line
// (its first panel has one, for itest:board-spec-old-binary); it is valid and readable by this
// version only, round-trips canonically, and v9 upcasts unchanged.
func TestV10LegendFormatFixture(t *testing.T) {
	raw := fixture(t, "v10-legend-format.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v10CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v10CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) == 0 || b.Panels[0].Vis.LegendFormat == nil {
		t.Fatalf("panel 0 has no vis.legendFormat (itest:board-spec-old-binary)")
	}
	v9 := fixture(t, "v9-variables.json")
	up, err := DecodeBoardUpTo(v9, 9, 10)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v9-variables, 9, 10): %v", err)
	}
	parsed9, err := ParseBoard(v9)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed9); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v9-variables, 9, 10) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 10, 9); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v10, 10, 9) = %v, want ErrSchemaTooNew", err)
	}
}

// v11CanonicalSHA256 is the SHA-256 of v11-legend-list.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v11CanonicalSHA256 = "132a8de4bd28d3682b550372a03a758da54a39aa9f1e598ff0516d46623215a1"

// unit:board-spec-legend-list (#295; VIZ-057, T11-016): board spec v11, the legend-list version.
// The fixture holds list legends (default, right without values, bottom with the last value, and
// a section's right list) beside table and hidden ones; its first panel has the list mode (for
// itest:board-spec-old-binary). It is valid and readable by this version only, round-trips
// canonically, and v10 upcasts unchanged.
func TestV11LegendListFixture(t *testing.T) {
	raw := fixture(t, "v11-legend-list.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v11CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v11CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) == 0 || b.Panels[0].Vis.Legend == nil || b.Panels[0].Vis.Legend.Mode != "list" {
		t.Fatalf("panel 0 has no list legend (itest:board-spec-old-binary)")
	}
	v10 := fixture(t, "v10-legend-format.json")
	up, err := DecodeBoardUpTo(v10, 10, 11)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v10-legend-format, 10, 11): %v", err)
	}
	parsed10, err := ParseBoard(v10)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed10); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v10-legend-format, 10, 11) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 11, 10); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v11, 11, 10) = %v, want ErrSchemaTooNew", err)
	}
}

// v12CanonicalSHA256 is the SHA-256 of v12-log-display.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v12CanonicalSHA256 = "ba260b4a0406160c5673ab1714d7c8006843fee21607c31ff297f6325f103839"

// unit:board-spec-log-display (#298; T11-016): board spec v12, the log-display version. The fixture
// holds log panels with wrap, order, row labels (one to eight) and level display, and one without
// options; its first panel has the four keys, wrap first (for itest:board-spec-old-binary). It is
// valid and readable by this version only, round-trips canonically, and v11 upcasts unchanged.
func TestV12LogDisplayFixture(t *testing.T) {
	raw := fixture(t, "v12-log-display.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v12CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v12CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) == 0 || b.Panels[0].Vis.Options == nil || b.Panels[0].Vis.Options.Wrap == nil {
		t.Fatalf("panel 0 has no options.wrap (itest:board-spec-old-binary)")
	}
	v11 := fixture(t, "v11-legend-list.json")
	up, err := DecodeBoardUpTo(v11, 11, 12)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v11-legend-list, 11, 12): %v", err)
	}
	parsed11, err := ParseBoard(v11)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed11); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v11-legend-list, 11, 12) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 12, 11); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v12, 12, 11) = %v, want ErrSchemaTooNew", err)
	}
}

// v13CanonicalSHA256 is the SHA-256 of v13-refresh-zone.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v13CanonicalSHA256 = "61327451d5721af41f86b46aa633b013689bef35f8714376467424bf501c6191"

// unit:board-spec-refresh-zone (#294; T11-016): board spec v13, the refresh-zone version. The
// fixture saves refresh 1m and zone UTC beside a time; it is valid and readable by this version
// only, round-trips canonically, and v12 upcasts unchanged.
func TestV13RefreshZoneFixture(t *testing.T) {
	raw := fixture(t, "v13-refresh-zone.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v13CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v13CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	v12 := fixture(t, "v12-log-display.json")
	up, err := DecodeBoardUpTo(v12, 12, 13)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v12-log-display, 12, 13): %v", err)
	}
	parsed12, err := ParseBoard(v12)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed12); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v12-log-display, 12, 13) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 13, 12); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v13, 13, 12) = %v, want ErrSchemaTooNew", err)
	}
	// "browser" is the viewer's zone, never looked up; a stored zone stays valid on a save.
	browser := []byte(`{"title":"B","timeZone":"browser","panels":[],"sections":[]}`)
	if _, err := ParseNewBoard(browser); err != nil {
		t.Errorf("ParseNewBoard(timeZone browser): %v", err)
	}
	mars := []byte(`{"title":"B","timeZone":"Mars/Base","panels":[],"sections":[]}`)
	mb, err := ParseBoard(mars)
	if err != nil {
		t.Fatalf("ParseBoard(Mars/Base): %v", err)
	}
	if err := mb.CheckZones(map[string]bool{"Mars/Base": true}); err != nil {
		t.Errorf("CheckZones(kept Mars/Base) = %v, want nil", err)
	}
	if !mb.Zones()["Mars/Base"] {
		t.Errorf("Zones() lacks the board zone")
	}
}

// v14CanonicalSHA256 is the SHA-256 of v14-stat-instant.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v14CanonicalSHA256 = "c6a79ca90974628c1ac8893dc90d68e93891ef7ea215615047cf7a8d6b4bb843"

// unit:board-spec-stat-instant (#292; T22-020, T11-016): board spec v14, the stat-instant version.
// The fixture holds stats with queryType instant, range and none; its first panel is instant (for
// itest:board-spec-old-binary). It is valid and readable by this version only, round-trips
// canonically, and v13 upcasts unchanged.
func TestV14StatInstantFixture(t *testing.T) {
	raw := fixture(t, "v14-stat-instant.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v14CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v14CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if o := b.Panels[0].Vis.Options; o == nil || o.QueryType == nil || *o.QueryType != "instant" {
		t.Fatalf("panel 0 is not an instant stat (itest:board-spec-old-binary)")
	}
	v13 := fixture(t, "v13-refresh-zone.json")
	up, err := DecodeBoardUpTo(v13, 13, 14)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v13-refresh-zone, 13, 14): %v", err)
	}
	parsed13, err := ParseBoard(v13)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed13); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v13-refresh-zone, 13, 14) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 14, 13); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v14, 14, 13) = %v, want ErrSchemaTooNew", err)
	}
}

// v15CanonicalSHA256 is the SHA-256 of v15-queries.json's canonical form; boards/spec.test.ts holds
// the same value, so the two canonical forms are byte-equal.
const v15CanonicalSHA256 = "97e95359ed379325b5ae16680c51e9e711edfaf8d0653f2b65ff3a6b94a366c9"

// unit:board-spec-queries (#204; SRF-030, T11-016): board spec v15, the multi-query version. The fixture holds panels with 2, 3 and 4 refs (an expression, per-ref legend names, a reorder, a
// LogQL panel in a section) beside a one-query panel; its first panel has queries, for
// itest:board-spec-old-binary. It is valid and readable by this version only, round-trips
// canonically, and v14 upcasts unchanged.
func TestV15QueriesFixture(t *testing.T) {
	raw := fixture(t, "v15-queries.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v15CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v15CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) == 0 || len(b.Panels[0].Queries) != 2 || b.Panels[0].Query != nil {
		t.Fatalf("panel 0 has no queries (itest:board-spec-old-binary)")
	}
	v14 := fixture(t, "v14-stat-instant.json")
	up, err := DecodeBoardUpTo(v14, 14, 15)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v14-stat-instant, 14, 15): %v", err)
	}
	parsed14, err := ParseBoard(v14)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed14); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v14-stat-instant, 14, 15) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 15, 14); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v15, 15, 14) = %v, want ErrSchemaTooNew", err)
	}
}

// v16CanonicalSHA256 is the SHA-256 of v16-log-view.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v16CanonicalSHA256 = "ffd18e07ad99992d3c63618a53b5fbaa8e43b038a0438712cab757755f71680f"

// unit:board-spec-log-view (#370; T26 §5.3, T11-016): board spec v16, the log-view version. The
// fixture holds Logs panels with minimap and prettify set, written at their defaults beside wrap,
// absent, and prettify in a section; its first panel has the newest keys, for
// itest:board-spec-old-binary. It is valid and readable by this version only, round-trips
// canonically, and v15 upcasts unchanged.
func TestV16LogViewFixture(t *testing.T) {
	raw := fixture(t, "v16-log-view.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v16CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v16CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if o := b.Panels[0].Vis.Options; o == nil || o.Minimap == nil || *o.Minimap || o.Prettify == nil || !*o.Prettify {
		t.Fatalf("panel 0 does not save minimap false and prettify true (itest:board-spec-old-binary)")
	}
	v15 := fixture(t, "v15-queries.json")
	up, err := DecodeBoardUpTo(v15, 15, 16)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v15-queries, 15, 16): %v", err)
	}
	parsed15, err := ParseBoard(v15)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed15); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v15-queries, 15, 16) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 16, 15); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v16, 16, 15) = %v, want ErrSchemaTooNew", err)
	}
}

// v17CanonicalSHA256 is the SHA-256 of v17-log-dedupe.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v17CanonicalSHA256 = "cc4970688de62f44a9df61e37cb0df978628b25a8ef43a413ca7a37bab791a14"

// unit:board-spec-log-dedupe (#372; T26 §5.3, T11-016): board spec v17, the log-dedupe version.
// The fixture holds Logs panels with dedupe numbers, exact beside wrap and prettify, off written,
// absent, and signature in a section; its first panel has the newest key, for
// itest:board-spec-old-binary. It is valid and readable by this version only, round-trips
// canonically, and v16 upcasts unchanged.
func TestV17LogDedupeFixture(t *testing.T) {
	raw := fixture(t, "v17-log-dedupe.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v17CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v17CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if o := b.Panels[0].Vis.Options; o == nil || o.Dedupe == nil || *o.Dedupe != "numbers" {
		t.Fatalf("panel 0 does not save dedupe numbers (itest:board-spec-old-binary)")
	}
	v16 := fixture(t, "v16-log-view.json")
	up, err := DecodeBoardUpTo(v16, 16, 17)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v16-log-view, 16, 17): %v", err)
	}
	parsed16, err := ParseBoard(v16)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed16); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v16-log-view, 16, 17) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 17, 16); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v17, 17, 16) = %v, want ErrSchemaTooNew", err)
	}
}

// v18CanonicalSHA256 is the SHA-256 of v18-stateTimeline.json's canonical form;
// boards/spec.test.ts holds the same value, so the two canonical forms are byte-equal.
const v18CanonicalSHA256 = "275173aa4af48b4e487b6e6372e503da5f82faf366d4c6da64204a6a5650a051"

// unit:board-spec "state panel spec validation" (#170; T21 §5, T21-011, T11-016): board spec v18,
// the state-timeline version, after v16 and v17 (#370, #372). The fixture holds a state timeline
// with value, range, series-coloured and nan mappings and every option, beside one with the
// defaults; its first panel has options.mappings, for itest:board-spec-old-binary. It is valid and
// readable by this version only, round-trips canonically, and v17 upcasts unchanged.
func TestV18StateTimelineFixture(t *testing.T) {
	raw := fixture(t, "v18-stateTimeline.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v18CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v18CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) == 0 || b.Panels[0].Vis.Options == nil || len(b.Panels[0].Vis.Options.Mappings) == 0 {
		t.Fatalf("panel 0 has no options.mappings (itest:board-spec-old-binary)")
	}
	v17 := fixture(t, "v17-log-dedupe.json")
	up, err := DecodeBoardUpTo(v17, 17, 18)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v17-log-dedupe, 17, 18): %v", err)
	}
	parsed17, err := ParseBoard(v17)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed17); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v17-log-dedupe, 17, 18) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 18, 17); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v18, 18, 17) = %v, want ErrSchemaTooNew", err)
	}
}

// v19CanonicalSHA256 is the SHA-256 of v19-table.json's canonical form; boards/spec.test.ts holds
// the same value, so the two canonical forms are byte-equal.
const v19CanonicalSHA256 = "f68fa9cfb5e287449ebe67af87f9ae2079e49fb2e4e08e3ce4c23b640be38411"

// unit:board-spec-table (#414; T22 §4.7.8, T11-016): board spec v19, the table version, after v16
// to v18 (#370, #372, #170). The fixture holds
// a joined two-query table with every option key, a time table, a LogQL table with no options and
// two bar gauges (one in a section); its first panel is a table, for itest:board-spec-old-binary.
// It holds no <, > or &: the API escapes them in a response, and that gate compares the bytes.
// It is valid and readable by this version only, round-trips canonically, and v18 upcasts
// unchanged.
func TestV19TableFixture(t *testing.T) {
	raw := fixture(t, "v19-table.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v19CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v19CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) == 0 || b.Panels[0].Vis.Kind != "table" {
		t.Fatalf("panel 0 is not a table (itest:board-spec-old-binary)")
	}
	o := b.Panels[0].Vis.Options
	if o == nil || o.Sort == nil || len(o.Sort.Keys) != 2 || o.Sort.Name != nil || len(o.Columns) != 8 || len(o.Filters) != 5 {
		t.Fatalf("panel 0's options = %+v, want two sort keys, 8 columns and 5 filters", o)
	}
	if g := b.Panels[3].Vis.Options; g == nil || g.Sort == nil || g.Sort.Name == nil || *g.Sort.Name != "worst" {
		t.Errorf("the bar gauge's sort = %+v, want worst", g)
	}
	v18 := fixture(t, "v18-stateTimeline.json")
	up, err := DecodeBoardUpTo(v18, 18, 19)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v18-stateTimeline, 18, 19): %v", err)
	}
	parsed18, err := ParseBoard(v18)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed18); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v18-stateTimeline, 18, 19) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 19, 18); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v19, 19, 18) = %v, want ErrSchemaTooNew", err)
	}
}

// v20CanonicalSHA256 is the SHA-256 of v20-style.json's canonical form; boards/spec.test.ts holds
// the same value, so the two canonical forms are byte-equal.
const v20CanonicalSHA256 = "dfff754ad756f4fb437a12c6cf9334df0ae7e57fe278038d47b674b053bc241c"

// unit:board-spec-style (#405; T27 §6, T11-016): board spec v20, the style version, after v16 to
// v19 (#370, #372, #170, #414). The fixture holds a stacked line with an opacity gradient, a percent
// stack in a named group, a hue fill and a scheme fill with thresholds; its first panel's first
// option is fillOpacity, for itest:board-spec-old-binary. It is valid and readable by this version
// only, round-trips canonically, and v19 upcasts unchanged.
func TestV20StyleFixture(t *testing.T) {
	raw := fixture(t, "v20-style.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v20CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v20CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	o := b.Panels[0].Vis.Options
	if o == nil || o.FillOpacity == nil || *o.FillOpacity != 40 || o.Stack == nil || *o.Stack != "normal" {
		t.Fatalf("panel 0 options = %+v, want fillOpacity 40 and stack normal", o)
	}
	v19 := fixture(t, "v19-table.json")
	up, err := DecodeBoardUpTo(v19, 19, 20)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v19-table, 19, 20): %v", err)
	}
	parsed19, err := ParseBoard(v19)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed19); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v19-table, 19, 20) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 20, 19); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v20, 20, 19) = %v, want ErrSchemaTooNew", err)
	}
}

// v21CanonicalSHA256 is the SHA-256 of v21-histogram.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v21CanonicalSHA256 = "f34b6e525b2052993539344c15312d8923d316fc572a5a333eb25afca9387e0d"

// unit:board-spec H19 (#208 Part 2; T21 §5, T21 §10 H19, T11-016): board spec v21, the histogram
// version, after v16 to v20 (#370, #372, #170, #414, #405). The fixture holds a grouped
// log overlay ECDF with a count, a width CDF and a histogram with the defaults; its first panel
// has options.binMode, for itest:board-spec-old-binary. It is valid and readable by this version
// only, round-trips canonically, and v20 upcasts unchanged.
func TestV21HistogramFixture(t *testing.T) {
	raw := fixture(t, "v21-histogram.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v21CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v21CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) == 0 || b.Panels[0].Vis.Options == nil || b.Panels[0].Vis.Options.BinMode == nil {
		t.Fatalf("panel 0 has no options.binMode (itest:board-spec-old-binary)")
	}
	v20 := fixture(t, "v20-style.json")
	up, err := DecodeBoardUpTo(v20, 20, 21)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v20-style, 20, 21): %v", err)
	}
	parsed20, err := ParseBoard(v20)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed20); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v20-style, 20, 21) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 21, 20); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v21, 21, 20) = %v, want ErrSchemaTooNew", err)
	}
}

// v22CanonicalSHA256 is the SHA-256 of v22-draw-style.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v22CanonicalSHA256 = "abb14195d74c1e78e586813cc4818d9c6224276380e99af69d47b5ec1b84bc78"

// unit:board-spec-style (#406; T27 §6, T11-016): board spec v22, the draw-style version, after v21
// (#208). The fixture holds a dashed line with its points, a dotted line, stacked bars
// after their samples and negated points; its first panel's first option is drawStyle, for
// itest:board-spec-old-binary. It is valid and readable by this version only, round-trips
// canonically, and v21 upcasts unchanged.
func TestV22DrawStyleFixture(t *testing.T) {
	raw := fixture(t, "v22-draw-style.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v22CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v22CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	o := b.Panels[0].Vis.Options
	if o == nil || o.LineStyle == nil || *o.LineStyle != "dash" || !reflect.DeepEqual(o.Dash, []float64{6, 3}) {
		t.Fatalf("panel 0 options = %+v, want lineStyle dash and dash [6, 3]", o)
	}
	if o4 := b.Panels[3].Vis.Options; o4 == nil || o4.Transform == nil || *o4.Transform != "negativeY" {
		t.Fatalf("panel 3 options = %+v, want transform negativeY", o4)
	}
	v21 := fixture(t, "v21-histogram.json")
	up, err := DecodeBoardUpTo(v21, 21, 22)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v21-histogram, 21, 22): %v", err)
	}
	parsed21, err := ParseBoard(v21)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed21); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v21-histogram, 21, 22) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 22, 21); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v22, 22, 21) = %v, want ErrSchemaTooNew", err)
	}
}

// v23CanonicalSHA256 is the SHA-256 of v23-interpolation.json's canonical form;
// boards/spec.test.ts holds the same value, so the two canonical forms are byte-equal.
const v23CanonicalSHA256 = "4c2b2fa535d30f6e70f3a59698abe590b77c87135ff7d0f039bbf5c27c70611a"

// unit:board-spec-style (#407; T27 §6, T11-016): board spec v23, the interpolation version, after v22
// (#406). The fixture holds a stepped line broken over 5 min, a smooth line with
// short gaps bridged, a stepBefore line with missing values as zero and a stacked fill with every
// gap bridged; its first panel's first option is lineInterpolation, for
// itest:board-spec-old-binary. It is valid and readable by this version only, round-trips
// canonically, and v22 upcasts unchanged.
func TestV23InterpolationFixture(t *testing.T) {
	raw := fixture(t, "v23-interpolation.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v23CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v23CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	o := b.Panels[1].Vis.Options
	if o == nil || o.Nulls == nil || *o.Nulls != "connect" || o.ConnectBelowMs == nil || *o.ConnectBelowMs != 120000 {
		t.Fatalf("panel 1 options = %+v, want nulls connect below 120000", o)
	}
	if o0 := b.Panels[0].Vis.Options; o0 == nil || o0.LineInterpolation == nil || *o0.LineInterpolation != "stepAfter" ||
		o0.GapAboveMs == nil || *o0.GapAboveMs != 300000 {
		t.Fatalf("panel 0 options = %+v, want stepAfter, gapAboveMs 300000", o0)
	}
	v22 := fixture(t, "v22-draw-style.json")
	up, err := DecodeBoardUpTo(v22, 22, 23)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v22-draw-style, 22, 23): %v", err)
	}
	parsed22, err := ParseBoard(v22)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed22); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v22-draw-style, 22, 23) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 23, 22); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v23, 23, 22) = %v, want ErrSchemaTooNew", err)
	}
}

// v24CanonicalSHA256 is the SHA-256 of v24-axes.json's canonical form; boards/spec.test.ts holds
// the same value, so the two canonical forms are byte-equal.
const v24CanonicalSHA256 = "bb6d4e5415c14481fc0698442ad4f6cee5fc41eee2303f4200d615ff3dc92964"

// unit:board-spec-style (#408; T27 §6, T11-016): board spec v24, the axes version. The fixture
// holds a log 10 line with a soft maximum, label and decimals, a line with fixed left limits and a
// symlog right axis, log 2 bars with fixed limits, a log heatmap and a line whose axis has no tick
// band; its first panel's vis holds axes, for itest:board-spec-old-binary. It is valid and
// readable by this version only, round-trips canonically, and v23 upcasts unchanged.
func TestV24AxesFixture(t *testing.T) {
	raw := fixture(t, "v24-axes.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v24CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v24CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	a := b.Panels[1].Vis.Axes
	if a == nil || a.Right == nil || a.Right.Scale == nil || a.Right.Scale.Kind != "symlog" ||
		a.Right.Scale.LinearThreshold == nil || *a.Right.Scale.LinearThreshold != 10 {
		t.Fatalf("panel 1 axes = %+v, want a symlog right axis with threshold 10", a)
	}
	if l := b.Panels[0].Vis.Axes; l == nil || l.Left == nil || l.Left.Scale == nil || l.Left.Scale.Base == nil ||
		*l.Left.Scale.Base != 10 || l.Left.Decimals == nil || *l.Left.Decimals != 0 {
		t.Fatalf("panel 0 axes = %+v, want log 10 with decimals 0", l)
	}
	v23 := fixture(t, "v23-interpolation.json")
	up, err := DecodeBoardUpTo(v23, 23, 24)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v23-interpolation, 23, 24): %v", err)
	}
	parsed23, err := ParseBoard(v23)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed23); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v23-interpolation, 23, 24) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 24, 23); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v24, 24, 23) = %v, want ErrSchemaTooNew", err)
	}
}

// v25CanonicalSHA256 is the SHA-256 of v25-table-instant.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v25CanonicalSHA256 = "1beb1529a82e0e4bd50c6d75f4b1818a6e045c5dc159702a31128f1ba051175c"

// unit:board-spec-table-instant (T22-020, T11-016): board spec v25, the table-instant version, after
// v22 (#406) and v23 to v24 (#407, #408). The fixture holds an instant table and a range one; its first
// panel's first option is options.queryType on a table, for itest:board-spec-old-binary. It is
// valid and readable by this version only, round-trips canonically, and v24 upcasts unchanged.
func TestV25TableInstantFixture(t *testing.T) {
	raw := fixture(t, "v25-table-instant.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v25CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v25CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) == 0 || b.Panels[0].Vis.Kind != "table" || b.Panels[0].Vis.Options == nil ||
		b.Panels[0].Vis.Options.QueryType == nil || *b.Panels[0].Vis.Options.QueryType != "instant" {
		t.Fatalf("panel 0 is no instant table (itest:board-spec-old-binary)")
	}
	v24 := fixture(t, "v24-axes.json")
	up, err := DecodeBoardUpTo(v24, 24, 25)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v24-axes, 24, 25): %v", err)
	}
	parsed24, err := ParseBoard(v24)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed24); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v24-axes, 24, 25) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 25, 24); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v25, 25, 24) = %v, want ErrSchemaTooNew", err)
	}
}

// v26CanonicalSHA256 is the SHA-256 of v26-gauge.json's canonical form; boards/spec.test.ts holds
// the same value, so the two canonical forms are byte-equal.
const v26CanonicalSHA256 = "3cb7e4dc1ba3f5f5729697ea5f91fe347868a04e3853ab8c690223bd38e6e53e"

// unit:board-spec-gauge (#430; T22 §4.8.2, T11-016): board spec v26, the gauge version, after v20
// to v25 (#405, #208, #406, #407, #408 and the table-instant version). The fixture holds a gauge with every key of its kind, a
// vertical bullet with a target inside its bounds, a bullet with only a target, an auto panel with
// a target and a gauge in a section; its first panel is a gauge, for itest:board-spec-old-binary.
// It is valid and readable by this version only, round-trips canonically, and v25 upcasts
// unchanged.
func TestV26GaugeFixture(t *testing.T) {
	raw := fixture(t, "v26-gauge.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v26CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v26CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	if len(b.Panels) < 4 || b.Panels[0].Vis.Kind != "gauge" {
		t.Fatalf("panel 0 is not a gauge (itest:board-spec-old-binary)")
	}
	if o := b.Panels[0].Vis.Options; o == nil || o.Bands == nil || *o.Bands {
		t.Errorf("the gauge's bands = %+v, want false", o)
	}
	if o := b.Panels[1].Vis.Options; o == nil || o.Target == nil || *o.Target != 150 {
		t.Errorf("the bullet's target = %+v, want 150", o)
	}
	if o := b.Panels[3].Vis.Options; b.Panels[3].Vis.Kind != "auto" || o == nil || o.Target == nil || *o.Target != 0.25 {
		t.Errorf("the auto panel's target = %+v, want 0.25", o)
	}
	v25 := fixture(t, "v25-table-instant.json")
	up, err := DecodeBoardUpTo(v25, 25, 26)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v25-table-instant, 25, 26): %v", err)
	}
	parsed25, err := ParseBoard(v25)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed25); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v25-table-instant, 25, 26) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 26, 25); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v26, 26, 25) = %v, want ErrSchemaTooNew", err)
	}
}

// v27CanonicalSHA256 is the SHA-256 of v27-colour-by.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v27CanonicalSHA256 = "18a10e781075e1c61d6f519a8d4284d3c966a51efa85fd5b13b4f931cff121b4"

// unit:board-spec-style (#484; T30 §6, T30 §10 C2, T11-016): board spec v27, the colour-by version,
// after v26 (#430). The fixture holds a line coloured by value, one by its threshold bands, one in
// series colours and an auto one in a section; its first panel's first option is colourBy, for
// itest:board-spec-old-binary. It is valid and readable by this version only, round-trips
// canonically, and v26 upcasts unchanged.
func TestV27ColourByFixture(t *testing.T) {
	raw := fixture(t, "v27-colour-by.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v27CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v27CanonicalSHA256)
	}
	again, err := ParseBoard(c)
	if err != nil {
		t.Fatalf("ParseBoard(canonical): %v", err)
	}
	if !reflect.DeepEqual(again, b) {
		t.Errorf("ParseBoard(Canonical(board)) = %+v, want %+v", again, b)
	}
	for i, want := range []string{"value", "thresholds", "series"} {
		o := b.Panels[i].Vis.Options
		if o == nil || o.ColourBy == nil || *o.ColourBy != want {
			t.Fatalf("panel %d options = %+v, want colourBy %s", i, o, want)
		}
	}
	v26 := fixture(t, "v26-gauge.json")
	up, err := DecodeBoardUpTo(v26, 26, 27)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v26-gauge, 26, 27): %v", err)
	}
	parsed26, err := ParseBoard(v26)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed26); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v26-gauge, 26, 27) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 27, 26); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v27, 27, 26) = %v, want ErrSchemaTooNew", err)
	}
}

// v33CanonicalSHA256 is the SHA-256 of v33-log-patterns.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v33CanonicalSHA256 = "5ab4dafbb108e1d77965b92dd420b0fbfd951252017e0da0c35ba0c44617ed56"

// unit:board-spec-log-patterns (#376; T26 §5.3, T26-051, T11-016): board spec v33, the
// log-patterns version. The fixture holds a Logs panel in Patterns with the 1 day baseline and one
// with the previous window; its first panel has the newest keys, for itest:board-spec-old-binary.
// It is valid and readable by this version only, round-trips canonically, and v32 upcasts
// unchanged.
func TestV33LogPatterns(t *testing.T) {
	raw := fixture(t, "v33-log-patterns.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v33CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v33CanonicalSHA256)
	}
	str := func(p *string) string {
		if p == nil {
			return "-"
		}
		return *p
	}
	for i, w := range [][2]string{{"patterns", "1d"}, {"-", "prev"}} {
		o := b.Panels[i].Vis.Options
		if o == nil {
			t.Fatalf("panel %d has no options", i)
		}
		if got := [2]string{str(o.Mode), str(o.PatternBaseline)}; got != w {
			t.Errorf("panel %d mode, patternBaseline = %v, want %v", i, got, w)
		}
	}
	v32 := fixture(t, "v32-tooltip.json")
	up, err := DecodeBoardUpTo(v32, 32, 33)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v32-tooltip, 32, 33): %v", err)
	}
	parsed32, err := ParseBoard(v32)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed32); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v32-tooltip, 32, 33) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 33, 32); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v33, 33, 32) = %v, want ErrSchemaTooNew", err)
	}
}
