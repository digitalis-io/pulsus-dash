package spec

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	boardspec "github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// fixtureDir is wire/fixtures/alert-rule-spec/, shared with client/src/alerts/spec.test.ts.
const fixtureDir = "../../../../wire/fixtures/alert-rule-spec"

type fixtureField struct {
	Pointer    string `json:"pointer"`
	MessageKey string `json:"message_key"`
}

type fixtureCase struct {
	Name   string          `json:"name"`
	Spec   json.RawMessage `json:"spec"`
	Raw    *string         `json:"raw"`
	RawB64 *string         `json:"raw_b64"`
	Fields []fixtureField  `json:"fields"`
}

func (c fixtureCase) bytes(t *testing.T) []byte {
	t.Helper()
	switch {
	case c.Raw != nil:
		return []byte(*c.Raw)
	case c.RawB64 != nil:
		b, err := base64.StdEncoding.DecodeString(*c.RawB64)
		if err != nil {
			t.Fatalf("%s: raw_b64: %v", c.Name, err)
		}
		return b
	}
	return c.Spec
}

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(fixtureDir, name)) //nolint:gosec // fixture names are constants of the tests
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func invalidCases(t *testing.T) []fixtureCase {
	t.Helper()
	var cases []fixtureCase
	if err := json.Unmarshal(readFixture(t, "invalid.json"), &cases); err != nil {
		t.Fatal(err)
	}
	return cases
}

// fieldsOf returns the fields of a Parse error, nil for none, or fails on any other error.
func fieldsOf(t *testing.T, name string, err error) []fixtureField {
	t.Helper()
	if err == nil {
		return nil
	}
	var ve *ValidationError
	if !errors.As(err, &ve) {
		t.Fatalf("%s: error %v, want *ValidationError", name, err)
	}
	out := make([]fixtureField, 0, len(ve.Fields))
	for _, f := range ve.Fields {
		out = append(out, fixtureField(f))
	}
	return out
}

// allKeys are the message keys of plan #524 §3.2 that the fixtures must each exercise.
var allKeys = []string{
	"rule.text.malformed", "rule.text.nul",
	"rule.json.invalid", "rule.json.duplicateKey", "rule.json.unknownKey", "rule.json.required", "rule.json.null", "rule.json.type",
	"rule.queries.planStepMs.notInteger", "rule.queries.scrapeMs.notInteger", "rule.queries.scrapeMs.outOfRange", "rule.links.source.boardVersion.notInteger",
	"rule.queries.planStepMs.outOfRange", "rule.links.source.boardVersion.outOfRange", "rule.fanout.tooMany",
	"rule.title.invalid", "rule.ownerTeam.invalid", "rule.tenant.invalid", "rule.kind.invalid", "rule.kind.unsupported",
	"rule.queries.count", "rule.queries.data.none", "rule.queries.ref.invalid", "rule.queries.ref.duplicate",
	"rule.queries.lang.invalid", "rule.queries.lang.mixed", "rule.queries.text.empty", "rule.queries.text.tooLong",
	"rule.queries.expression.none", "rule.queries.expression.ref.unknown", "rule.queries.expression.chained", "rule.queries.rate.invalid",
	"rule.condition.type.invalid", "rule.condition.type.unsupported", "rule.condition.kind.mismatch", "rule.condition.ref.required",
	"rule.condition.ref.unknown", "rule.condition.op.invalid", "rule.condition.value.required", "rule.condition.low.unexpected",
	"rule.condition.high.required", "rule.condition.over.required", "rule.condition.minScore.unexpected",
	"rule.condition.range.order", "rule.condition.by.invalid", "rule.condition.byMode.invalid", "rule.condition.over.invalid",
	"rule.interval.invalid", "rule.interval.min", "rule.for.invalid", "rule.keepFiringFor.invalid",
	"rule.severity.invalid", "rule.noData.invalid", "rule.error.invalid",
	"rule.labels.count", "rule.labels.key.invalid", "rule.labels.value.tooLong",
	"rule.annotations.count", "rule.annotations.key.invalid", "rule.annotations.value.tooLong",
	"rule.vars.count", "rule.vars.name.invalid", "rule.vars.values.count", "rule.vars.value.tooLong", "rule.vars.values.tooLong",
	"rule.filters.count", "rule.filters.label.invalid",
	"rule.varAll.unknown", "rule.varAll.invalid", "rule.varAll.values",
	"rule.fanout.variable.invalid", "rule.fanout.variable.unknown", "rule.fanout.label.invalid", "rule.fanout.values.count",
	"rule.fanout.allValue.invalid", "rule.fanout.partialUse",
	"rule.sloRef.unsupported",
	"rule.links.tooMany", "rule.links.board.invalid", "rule.links.panel.invalid", "rule.links.refs.count", "rule.links.refs.duplicate",
	"rule.links.ref.unknown", "rule.links.duplicate", "rule.links.origin.multiple", "rule.links.source.queryHash.invalid",
}

// unit:rule-spec-links (Go) and unit:rule-spec-raw (Go): every case of invalid.json gives exactly
// its fields, in order; every key of §3.2 has a case.
func TestRuleSpecFixtures(t *testing.T) {
	seen := map[string]bool{}
	for _, c := range invalidCases(t) {
		_, err := Parse(c.bytes(t))
		got := fieldsOf(t, c.Name, err)
		want := c.Fields
		if len(want) == 0 {
			want = nil
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: fields %v, want %v", c.Name, got, want)
		}
		for _, f := range c.Fields {
			seen[f.MessageKey] = true
		}
	}
	for _, k := range allKeys {
		if !seen[k] {
			t.Errorf("no fixture case gives %s", k)
		}
	}
}

// unit:rule-spec-links: the plan's named cases.
func TestRuleSpecLinks(t *testing.T) {
	want := map[string]fixtureField{
		"links-nine":            {"/links", "rule.links.tooMany"},
		"links-duplicate":       {"/links/1", "rule.links.duplicate"},
		"link-ref-unknown":      {"/links/0/refs/0", "rule.links.ref.unknown"},
		"mixed-langs":           {"/queries/1/lang", "rule.queries.lang.mixed"},
		"condition-ref-unknown": {"/condition/ref", "rule.condition.ref.unknown"},
		"two-fanouts":           {"/fanOut", "rule.fanout.tooMany"},
	}
	for _, c := range invalidCases(t) {
		w, ok := want[c.Name]
		if !ok {
			continue
		}
		delete(want, c.Name)
		_, err := Parse(c.bytes(t))
		if got := fieldsOf(t, c.Name, err); !reflect.DeepEqual(got, []fixtureField{w}) {
			t.Errorf("%s: fields %v, want [%v]", c.Name, got, w)
		}
	}
	for name := range want {
		t.Errorf("case %s missing from invalid.json", name)
	}
}

// The valid fixtures parse, round-trip through Canonical, and keep every member.
func TestRuleSpecValid(t *testing.T) {
	for _, name := range []string{"valid-standalone.json", "valid-linked.json"} {
		raw := readFixture(t, name)
		r, err := Parse(raw)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		canon, err := Canonical(r)
		if err != nil {
			t.Fatalf("%s: canonical: %v", name, err)
		}
		want, err := boardspec.Canonical(raw)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(canon, want) {
			t.Errorf("%s: Canonical\n%s\nwant (the fixture, canonical)\n%s", name, canon, want)
		}
		again, err := Parse(canon)
		if err != nil {
			t.Fatalf("%s: parse canonical: %v", name, err)
		}
		if !reflect.DeepEqual(again, r) {
			t.Errorf("%s: Parse(Canonical(r)) = %+v, want %+v", name, again, r)
		}
		if ContentHash(canon) == [32]byte{} {
			t.Errorf("%s: zero content hash", name)
		}
		hasLinks := bytes.Contains(canon, []byte(`"links"`))
		if hasLinks != (name == "valid-linked.json") {
			t.Errorf("%s: links in canonical = %v", name, hasLinks)
		}
	}
	// [] is standalone too, and is not stored.
	raw := readFixture(t, "valid-standalone.json")
	withEmpty := append(bytes.TrimSuffix(bytes.TrimSpace(raw), []byte("}")), []byte(`,"links":[]}`)...)
	r, err := Parse(withEmpty)
	if err != nil {
		t.Fatal(err)
	}
	canon, _ := Canonical(r)
	if bytes.Contains(canon, []byte(`"links"`)) {
		t.Errorf("links [] kept in canonical: %s", canon)
	}
}

// unit:rule-spec-raw: valid-int-max reads back exactly 2^53−1.
func TestRuleSpecIntMax(t *testing.T) {
	for _, c := range invalidCases(t) {
		if c.Name != "valid-int-max" {
			continue
		}
		r, err := Parse(c.bytes(t))
		if err != nil {
			t.Fatal(err)
		}
		const maxSafe = int64(9007199254740991)
		if r.Queries[0].PlanStepMs == nil || *r.Queries[0].PlanStepMs != maxSafe || len(r.Links) != 1 || r.Links[0].Source.BoardVersion != maxSafe {
			t.Fatalf("read back %+v, %+v; want both %d", r.Queries[0].PlanStepMs, r.Links, maxSafe)
		}
		return
	}
	t.Fatal("valid-int-max missing")
}

// unit:rule-text-roundtrip (Go): escaped and literal texts decode, and survive Canonical, byte-exact.
func TestRuleTextRoundtrip(t *testing.T) {
	var fx struct {
		Raw             string   `json:"raw"`
		Refs            []string `json:"refs"`
		ExpectedUTF8B64 string   `json:"expected_utf8_b64"`
		QueryHash       string   `json:"query_hash"`
	}
	if err := json.Unmarshal(readFixture(t, "valid-text.json"), &fx); err != nil {
		t.Fatal(err)
	}
	want, err := base64.StdEncoding.DecodeString(fx.ExpectedUTF8B64)
	if err != nil {
		t.Fatal(err)
	}
	r, err := Parse([]byte(fx.Raw))
	if err != nil {
		t.Fatal(err)
	}
	canon, err := Canonical(r)
	if err != nil {
		t.Fatal(err)
	}
	back, err := Decode(canon, SchemaVersion)
	if err != nil {
		t.Fatal(err)
	}
	var qs []alertlinks.Query
	for _, q := range back.Queries {
		qs = append(qs, alertlinks.Query{Ref: q.Ref, Lang: q.Lang, Text: q.Text})
	}
	if h, err := alertlinks.QueryHash(qs, fx.Refs); err != nil || h != fx.QueryHash {
		t.Errorf("QueryHash = %q, %v; want %s", h, err, fx.QueryHash)
	}
	for _, ref := range fx.Refs {
		found := false
		for _, q := range back.Queries {
			if q.Ref != ref {
				continue
			}
			found = true
			if !bytes.Equal([]byte(q.Text), want) {
				t.Errorf("ref %s: text %q, want %q", ref, q.Text, want)
			}
		}
		if !found {
			t.Errorf("ref %s missing after the round trip", ref)
		}
	}
}

func TestCheckEnvelope(t *testing.T) {
	spec := string(readFixture(t, "valid-standalone.json"))
	cases := []struct {
		body string
		want []FieldError
	}{
		{`{"spec":` + spec + `}`, nil},
		{`{"spec":{},"x":1}`, []FieldError{{"/x", "rule.json.unknownKey"}}},
		{`{}`, []FieldError{{"/spec", "rule.json.required"}}},
		{`{"spec":1,"spec":2}`, []FieldError{{"/spec", "rule.json.duplicateKey"}}},
		{`{"spec":{}} x`, []FieldError{{"", "rule.json.invalid"}}},
		{`[]`, []FieldError{{"", "rule.json.type"}}},
		{`{"spec":"up\ud800"}`, []FieldError{{"", "rule.text.malformed"}}},
		{"\xef\xbb\xbf{\"spec\":{}}", []FieldError{{"", "rule.text.malformed"}}},
	}
	for _, c := range cases {
		if got := CheckEnvelope([]byte(c.body)); !reflect.DeepEqual(got, c.want) {
			t.Errorf("CheckEnvelope(%q) = %v, want %v", c.body, got, c.want)
		}
	}
}

func TestDecodeSchemaTooNew(t *testing.T) {
	raw := readFixture(t, "valid-standalone.json")
	if _, err := Decode(raw, SchemaVersion+1); !errors.Is(err, ErrSchemaTooNew) {
		t.Fatalf("Decode at %d: %v, want ErrSchemaTooNew", SchemaVersion+1, err)
	}
	r, err := Decode(raw, SchemaVersion)
	if err != nil || r.Title == "" || !strings.HasPrefix(r.Queries[0].Text, "sum(") {
		t.Fatalf("Decode at %d = %+v, %v", SchemaVersion, r, err)
	}
}

// namedCases checks the named cases of invalid.json: each gives exactly its fields.
func namedCases(t *testing.T, want map[string][]fixtureField) {
	t.Helper()
	for _, c := range invalidCases(t) {
		w, ok := want[c.Name]
		if !ok {
			continue
		}
		delete(want, c.Name)
		_, err := Parse(c.bytes(t))
		if got := fieldsOf(t, c.Name, err); !reflect.DeepEqual(got, w) {
			t.Errorf("%s: fields %v, want %v", c.Name, got, w)
		}
	}
	for name := range want {
		t.Errorf("case %s missing from invalid.json", name)
	}
}

// unit:rule-spec-links TestVarAllSpec (T16 §5.3): All is only its marker, lists are literal.
func TestVarAllSpec(t *testing.T) {
	f := func(p, k string) []fixtureField { return []fixtureField{{p, k}} }
	namedCases(t, map[string][]fixtureField{
		"varAll-valid":                nil,
		"varAll-values":               f("/varAll/service", "rule.varAll.values"),
		"varAll-unknown":              f("/varAll/env", "rule.varAll.unknown"),
		"varAll-empty":                f("/varAll/service", "rule.varAll.invalid"),
		"varAll-tooLong":              f("/varAll/service", "rule.varAll.invalid"),
		"varAll-nul":                  f("/varAll/service", "rule.text.nul"),
		"fanout-allValue-valid":       nil,
		"fanout-allValue-empty":       f("/fanOut/allValue", "rule.fanout.allValue.invalid"),
		"fanout-allValue-tooLong":     f("/fanOut/allValue", "rule.fanout.allValue.invalid"),
		"fanout-allValue-with-values": f("/fanOut/values", "rule.fanout.values.count"),
		"fanout-values-count":         f("/fanOut/values", "rule.fanout.values.count"),
		"vars-literal-all":            nil,
		"fanout-literal-all":          nil,
	})
	// The markers round-trip; a spec without either keeps its canonical JSON and content hash.
	for _, c := range invalidCases(t) {
		if c.Name != "varAll-valid" && c.Name != "fanout-allValue-valid" {
			continue
		}
		r, err := Parse(c.bytes(t))
		if err != nil {
			t.Fatal(err)
		}
		canon, _ := Canonical(r)
		back, err := Parse(canon)
		if err != nil || !reflect.DeepEqual(back, r) {
			t.Errorf("%s: Parse(Canonical) = %+v, %v; want %+v", c.Name, back, err, r)
		}
		if !bytes.Contains(canon, []byte(`"varAll"`)) && !bytes.Contains(canon, []byte(`"allValue"`)) {
			t.Errorf("%s: canonical lost the marker: %s", c.Name, canon)
		}
	}
	r, err := Parse(readFixture(t, "valid-linked.json"))
	if err != nil {
		t.Fatal(err)
	}
	canon, _ := Canonical(r)
	if h := ContentHash(canon); hex.EncodeToString(h[:]) != "c3845af7aedfe67b15e8c5f7bb4617aa9f418d3177ac2751894003e21a6a82e9" ||
		bytes.Contains(canon, []byte("varAll")) || bytes.Contains(canon, []byte("allValue")) {
		t.Errorf("valid-linked: content hash %x, canonical %s; want the hash before #570", h, canon)
	}
}

// unit:rule-spec-links TestFanOutPartialUse (T16-034): the fan-out variable must be the whole
// value of a positive selector matcher in every data query (Go = TS, the shared fixture).
func TestFanOutPartialUse(t *testing.T) {
	partial := []fixtureField{{"/queries/0/text", "rule.fanout.partialUse"}}
	namedCases(t, map[string][]fixtureField{
		"fanout-whole-eq":             nil,
		"fanout-whole-re":             nil,
		"fanout-logql-whole":          nil,
		"fanout-partial-prefix":       partial,
		"fanout-partial-regex-prefix": partial,
		"fanout-partial-neq":          partial,
		"fanout-logql-line-filter":    partial,
		"fanout-logql-label-filter":   partial,
	})
}

// burnFixture is wire/fixtures/alert-rule-spec/slo-burn.json (#684 §3.1), shared with
// client/src/alerts/spec.test.ts.
type burnFixture struct {
	Valid []struct {
		Name string          `json:"name"`
		Spec json.RawMessage `json:"spec"`
	} `json:"valid"`
	Invalid []fixtureCase `json:"invalid"`
}

// burnKeys are the message keys of the §3.1 validation table that the fixture must each exercise.
var burnKeys = []string{
	"rule.condition.kind.mismatch", "rule.condition.ref.required", "rule.condition.ref.unknown",
	"rule.condition.objective.required", "rule.condition.objective.unexpected", "rule.condition.windows.required",
	"rule.condition.windows.unexpected", "rule.condition.objective.range", "rule.condition.windows.count",
	"rule.condition.windows.duplicate", "rule.condition.windows.long.invalid", "rule.condition.windows.short.invalid",
	"rule.condition.windows.order", "rule.condition.windows.grid", "rule.condition.windows.points",
	"rule.condition.windows.factor.range", "rule.condition.windows.factor.unreachable",
}

// TestSloBurnValidation: every valid burn spec parses; every row of §3.1 gives its pointer and
// key, exactly as the TS validator does.
func TestSloBurnValidation(t *testing.T) {
	var fx burnFixture
	if err := json.Unmarshal(readFixture(t, "slo-burn.json"), &fx); err != nil {
		t.Fatal(err)
	}
	if len(fx.Valid) < 3 || len(fx.Invalid) < 20 {
		t.Fatalf("fixture has %d valid and %d invalid cases", len(fx.Valid), len(fx.Invalid))
	}
	for _, v := range fx.Valid {
		r, err := Parse(v.Spec)
		if got := fieldsOf(t, v.Name, err); got != nil {
			t.Errorf("valid %s: fields %v", v.Name, got)
			continue
		}
		if r.Condition.Objective == nil || len(r.Condition.Windows) == 0 {
			t.Errorf("valid %s: objective or windows not read: %+v", v.Name, r.Condition)
		}
	}
	seen := map[string]bool{}
	for _, c := range fx.Invalid {
		_, err := Parse(c.bytes(t))
		got := fieldsOf(t, c.Name, err)
		if !reflect.DeepEqual(got, c.Fields) {
			t.Errorf("%s: fields %v, want %v", c.Name, got, c.Fields)
		}
		for _, f := range c.Fields {
			seen[f.MessageKey] = true
		}
	}
	for _, k := range burnKeys {
		if !seen[k] {
			t.Errorf("no burn case gives %s", k)
		}
	}
}

// TestSchemaVersionOf (#888 A3d, T11-015): a rule is stored at version 2 only when a query has a data
// interval; without one its version, canonical bytes and hash are those of version 1.
func TestSchemaVersionOf(t *testing.T) {
	if SchemaVersion != 2 {
		t.Errorf("SchemaVersion %d, want 2", SchemaVersion)
	}
	for name, hash := range map[string]string{
		"valid-standalone.json": "f6cdea6de5ef0798bb842f0a87b37b7dfeedde9f05eb7118bf175776aa0875b4",
		"valid-linked.json":     "c3845af7aedfe67b15e8c5f7bb4617aa9f418d3177ac2751894003e21a6a82e9",
	} {
		r, err := Parse(readFixture(t, name))
		if err != nil {
			t.Fatal(err)
		}
		canon, err := Canonical(r)
		if err != nil {
			t.Fatal(err)
		}
		if h := ContentHash(canon); hex.EncodeToString(h[:]) != hash || SchemaVersionOf(r) != 1 {
			t.Errorf("%s: hash %x at version %d, want %s at 1", name, h, SchemaVersionOf(r), hash)
		}
		// On any query, an expression's included.
		for i := range r.Queries {
			with := r
			with.Queries = slices.Clone(r.Queries)
			ms := int64(60_000)
			with.Queries[i].ScrapeMs = &ms
			canon, err := Canonical(with)
			if err != nil {
				t.Fatal(err)
			}
			back, err := Parse(canon)
			if err != nil || !reflect.DeepEqual(back, with) {
				t.Errorf("%s: query %d with a data interval reads back %+v, %v", name, i, back, err)
			}
			if v := SchemaVersionOf(with); v != 2 {
				t.Errorf("%s: query %d has a data interval: version %d, want 2", name, i, v)
			}
		}
	}
}

// TestNoDataValues: a rule says ignore or alert about missing data, and a stored one of before that was given another policy reads as one
// that says nothing (T16-003).
func TestNoDataValues(t *testing.T) {
	spec := func(v string) []byte {
		return []byte(`{"title":"t","ownerTeam":"o","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],` +
			`"condition":{"type":"threshold","ref":"A","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV2","noData":"` + v + `"}`)
	}
	for _, v := range []string{"ignore", "alert"} {
		if r, err := Parse(spec(v)); err != nil || r.NoData == nil || *r.NoData != v {
			t.Errorf("%s: %+v, %v", v, r.NoData, err)
		}
	}
	for _, v := range []string{"keepLast", "ok", "off", ""} {
		if _, err := Parse(spec(v)); err == nil {
			t.Errorf("%q was accepted", v)
		}
	}
	for v, want := range map[string]bool{"alert": true, "ignore": true, "keepLast": false, "ok": false} {
		if r, err := Decode(spec(v), 1); err != nil || (r.NoData != nil) != want {
			t.Errorf("stored %s: %v, %v", v, r.NoData, err)
		}
	}
}
