package policy

import (
	"encoding/json"
	"fmt"
	"regexp/syntax"
	"slices"
	"strings"
	"testing"
)

// check parses raw strictly and validates it against the live contact point cp-a.
func check(raw string) []FieldError {
	t, fe := ParseTree([]byte(raw))
	if fe != nil {
		return fe
	}
	return Validate(t, func(uid string) bool { return uid == "cp-a" })
}

// regexInst is a regex's instruction count as Validate counts it.
func regexInst(t *testing.T, re string) int {
	t.Helper()
	p, err := syntax.Parse(re, syntax.Perl)
	if err != nil {
		t.Fatal(err)
	}
	prog, err := syntax.Compile(p.Simplify())
	if err != nil {
		t.Fatal(err)
	}
	return len(prog.Inst)
}

// routes is n sibling routes, each matching team="tN".
func routes(n int) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = fmt.Sprintf(`{"matchers":[{"name":"team","op":"=","value":"t%d"}]}`, i)
	}
	return `{"routes":[` + strings.Join(parts, ",") + `]}`
}

// nested is a chain of depth single-child routes.
func nested(depth int) string {
	s := `{"matchers":[{"name":"a","op":"=","value":"x"}]}`
	for i := 1; i < depth; i++ {
		s = `{"matchers":[{"name":"a","op":"=","value":"x"}],"routes":[` + s + `]}`
	}
	return `{"routes":[` + s + `]}`
}

func matchers(n int) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = fmt.Sprintf(`{"name":"l%d","op":"=","value":"v"}`, i)
	}
	return `{"routes":[{"matchers":[` + strings.Join(parts, ",") + `]}]}`
}

func oneMatcher(name, op, value string) string {
	b, err := json.Marshal(map[string]any{"routes": []any{map[string]any{"matchers": []any{map[string]string{"name": name, "op": op, "value": value}}}}})
	if err != nil {
		panic(err)
	}
	return string(b)
}

// TestValidateTree (§3.1): one row per refusal code, and the limits' edges, which pass.
func TestValidateTree(t *testing.T) {
	inst2000 := `a{1000}b{998}`
	if n := regexInst(t, inst2000); n != MaxRegexInst {
		t.Fatalf("the 2 000-instruction regex has %d instructions", n)
	}
	inst2001 := `a{1000}b{999}`
	if n := regexInst(t, inst2001); n != MaxRegexInst+1 {
		t.Fatalf("the 2 001-instruction regex has %d instructions", n)
	}
	manyRegex := make([]string, 51)
	for i := range manyRegex {
		manyRegex[i] = fmt.Sprintf(`{"matchers":[{"name":"a","op":"=~","value":%q}]}`, inst2000)
	}
	gb33 := make([]string, 33)
	for i := range gb33 {
		gb33[i] = fmt.Sprintf("%q", fmt.Sprintf("l%d", i))
	}
	r13 := strings.Repeat("/routes/0", 13)
	cases := []struct {
		name string
		raw  string
		want []FieldError
	}{
		{"valid", `{"receiver":"cp-a","groupBy":["alertname"],"groupWait":"10s","routes":[{"name":"db","matchers":[{"name":"team","op":"=","value":"db"}],"continue":true}]}`, nil},
		{"500 routes", routes(500), nil},
		{"501 routes", routes(501), []FieldError{{"", CodeRoutes}}},
		{"depth 12", nested(12), nil},
		{"depth 13", nested(13), []FieldError{{r13, CodeDepth}}},
		{"33 matchers", matchers(33), []FieldError{{"/routes/0/matchers", CodeMatchers}}},
		{"matcher name", oneMatcher("1x", "=", "v"), []FieldError{{"/routes/0/matchers/0/name", CodeMatcherName}}},
		{"value 1025 B", oneMatcher("a", "=", strings.Repeat("v", 1025)), []FieldError{{"/routes/0/matchers/0/value", CodeMatcherValue}}},
		{"value NUL", oneMatcher("a", "!=", "a\x00b"), []FieldError{{"/routes/0/matchers/0/value", CodeMatcherValue}}},
		{"regex syntax", oneMatcher("a", "=~", "("), []FieldError{{"/routes/0/matchers/0/value", CodeRegex}}},
		{"regex 513 B", oneMatcher("a", "!~", strings.Repeat("a", 513)), []FieldError{{"/routes/0/matchers/0/value", CodeRegex}}},
		{"regex 2 000 instructions", oneMatcher("a", "=~", inst2000), nil},
		{"regex 2 001 instructions", oneMatcher("a", "=~", inst2001), []FieldError{{"/routes/0/matchers/0/value", CodeTooComplex}}},
		{"regex total", `{"routes":[` + strings.Join(manyRegex, ",") + `]}`, []FieldError{{"", CodeRegexTotal}}},
		{"groupBy mixed", `{"groupBy":["...","team"]}`, []FieldError{{"/groupBy", CodeGroupBy}}},
		{"groupBy 33", `{"groupBy":[` + strings.Join(gb33, ",") + `]}`, []FieldError{{"/groupBy", CodeGroupBy}}},
		{"duration syntax", `{"groupWait":"5 minutes"}`, []FieldError{{"/groupWait", CodeDuration}}},
		{"duration 366d", `{"repeatInterval":"366d"}`, []FieldError{{"/repeatInterval", CodeDurationRange}}},
		{"duration 365d", `{"repeatInterval":"365d"}`, nil},
		{"interval 500ms", `{"routes":[{"groupInterval":"500ms"}]}`, []FieldError{{"/routes/0/groupInterval", CodeDurationRange}}},
		{"repeat below interval", `{"groupInterval":"2h","repeatInterval":"1h"}`, []FieldError{{"/repeatInterval", CodeDurationRange}}},
		{"root matchers", `{"matchers":[{"name":"a","op":"=","value":"b"}]}`, []FieldError{{"/matchers", CodeRoot}}},
		{"receiver unknown", `{"routes":[{"receiver":"cp-gone"}]}`, []FieldError{{"/routes/0/receiver", CodeReceiver}}},
		{"wrong type", `{"routes":[{"continue":"yes"}]}`, []FieldError{{"/routes/0/continue", CodeSchema}}},
		{"case variant", `{"Receiver":"cp-a"}`, []FieldError{{"/Receiver", CodeSchema}}},
		{"null", `{"routes":[{"receiver":null}]}`, []FieldError{{"/routes/0/receiver", CodeSchema}}},
	}
	if len(cases) != 26 {
		t.Fatalf("%d rows, want 26", len(cases))
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := check(c.raw)
			if !slices.Equal(got, c.want) {
				t.Errorf("got %v, want %v", got, c.want)
			}
		})
	}
}

// TestParseRejectsNUL (review r4 #16): a NUL in a member stored as is (a route name, a receiver, a
// groupBy label, a duration) is policy.schema.invalid at its pointer: jsonb cannot hold it.
func TestParseRejectsNUL(t *testing.T) {
	for raw, ptr := range map[string]string{ //nolint:gosec // JSON trees and pointers, not credentials
		`{"routes":[{"name":"a\u0000b"}]}`:      "/routes/0/name",
		`{"routes":[{"receiver":"cp\u0000"}]}`:  "/routes/0/receiver",
		`{"receiver":"cp\u0000"}`:               "/receiver",
		`{"groupBy":["a\u0000"]}`:               "/groupBy/0",
		`{"routes":[{"groupWait":"1s\u0000"}]}`: "/routes/0/groupWait",
	} {
		_, fe := ParseTree([]byte(raw))
		if !slices.Equal(fe, []FieldError{{ptr, CodeSchema}}) {
			t.Errorf("%s: %v, want %s %s", raw, fe, ptr, CodeSchema)
		}
	}
}

// TestValidateIncidentGroupBy (#694, ALR-074): "@incident" is valid only as the sole groupBy element.
func TestValidateIncidentGroupBy(t *testing.T) {
	for _, c := range []struct {
		gb   string
		want []FieldError
	}{
		{`["@incident"]`, nil},
		{`["@incident","job"]`, []FieldError{{Pointer: "/routes/0/groupBy", Code: CodeGroupBy}}},
		{`["@incidents"]`, []FieldError{{Pointer: "/routes/0/groupBy", Code: CodeGroupBy}}},
	} {
		got := check(`{"routes":[{"matchers":[],"groupBy":` + c.gb + `}]}`)
		if !slices.Equal(got, c.want) {
			t.Errorf("groupBy %s: %v, want %v", c.gb, got, c.want)
		}
	}
	if got := check(`{"groupBy":["@incident"],"routes":[]}`); got != nil {
		t.Errorf("root groupBy [@incident]: %v, want valid", got)
	}
}

// TestValidateOwnerOfOrigin (#703 §3.2, ALR-073): an effective ownerOfOrigin needs the effective
// groupBy ["@incident"] (inherited both ways), else policy.owner_of_origin.needs_incident at the
// node's ownerOfOrigin; false is always valid; null and a wrong type are policy.schema.invalid.
func TestValidateOwnerOfOrigin(t *testing.T) {
	const o = `"receiver":"cp-a","groupBy":["@incident"],"ownerOfOrigin":true`
	for _, tc := range []struct {
		name, raw string
		want      []string
	}{
		{"no @incident", `{"ownerOfOrigin":true,"routes":[]}`, []string{"/ownerOfOrigin " + CodeOwnerNeedsIncident}},
		{"O", `{` + o + `,"routes":[]}`, nil},
		{"inheriting [job] child", `{` + o + `,"routes":[{"matchers":[{"name":"a","op":"=","value":"x"}],"groupBy":["job"]}]}`,
			[]string{"/routes/0/ownerOfOrigin " + CodeOwnerNeedsIncident}},
		{"child turns it on", `{"groupBy":["job"],"routes":[{"matchers":[],"ownerOfOrigin":true}]}`,
			[]string{"/routes/0/ownerOfOrigin " + CodeOwnerNeedsIncident}},
		{"false", `{` + o + `,"routes":[{"matchers":[],"groupBy":["job"],"ownerOfOrigin":false}]}`, nil},
		{"false at the root", `{"ownerOfOrigin":false,"routes":[]}`, nil},
		{"null", `{"groupBy":["@incident"],"ownerOfOrigin":null,"routes":[]}`, []string{"/ownerOfOrigin " + CodeSchema}},
		{"null on a route", `{"groupBy":["@incident"],"routes":[{"matchers":[],"ownerOfOrigin":null}]}`, []string{"/routes/0/ownerOfOrigin " + CodeSchema}},
		{"a string", `{"groupBy":["@incident"],"ownerOfOrigin":"true","routes":[]}`, []string{"/ownerOfOrigin " + CodeSchema}},
	} {
		var got []string
		for _, f := range check(tc.raw) {
			got = append(got, f.Pointer+" "+f.Code)
		}
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}

// inhibitTree is a tree with the inhibition rules rules (raw JSON objects).
func inhibitTree(rules ...string) string {
	return `{"routes":[],"inhibitRules":[` + strings.Join(rules, ",") + `]}`
}

// inhibitRule is one rule with n source matchers, the target severity="warning" and equal.
func inhibitRule(n int, equal ...string) string {
	ms := make([]string, n)
	for i := range ms {
		ms[i] = fmt.Sprintf(`{"name":"l%d","op":"=","value":"v"}`, i)
	}
	eq, _ := json.Marshal(equal)
	if equal == nil {
		eq = []byte("[]")
	}
	return `{"name":"r","sourceMatchers":[` + strings.Join(ms, ",") + `],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":` + string(eq) + `}`
}

// TestValidateInhibit (#635 §5.1 V1–V10): the inhibition rules' limits and values, each refused at
// its pointer with its code; the limits themselves pass.
func TestValidateInhibit(t *testing.T) {
	many := func(n int) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = inhibitRule(1)
		}
		return out
	}
	names := func(n int) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = fmt.Sprintf("n%d", i)
		}
		return out
	}
	cases := []struct {
		name, raw string
		want      []FieldError
	}{
		{"V1", inhibitTree(many(101)...), []FieldError{{"/inhibitRules", CodeInhibitLimit}}},
		{"V2", inhibitTree(inhibitRule(33)), []FieldError{{"/inhibitRules/0/sourceMatchers", CodeMatchers}}},
		{"V3", inhibitTree(inhibitRule(1, "bad-name")), []FieldError{{"/inhibitRules/0/equal/0", CodeInhibitEqual}}},
		{"V4", inhibitTree(inhibitRule(1, "a", "a")), []FieldError{{"/inhibitRules/0/equal/1", CodeInhibitEqual}}},
		{"V5", inhibitTree(inhibitRule(1, names(33)...)), []FieldError{{"/inhibitRules/0/equal", CodeInhibitEqual}}},
		{"V6", inhibitTree(`{"sourceMatchers":[{"name":"a","op":"=~","value":"("}],"targetMatchers":[],"equal":[]}`),
			[]FieldError{{"/inhibitRules/0/sourceMatchers/0/value", CodeRegex}}},
		{"V7", `{"routes":[],"inhibitRules":null}`, []FieldError{{"/inhibitRules", CodeSchema}}},
		{"V8", inhibitTree(`{"sourceMatchers":[],"targetMatchers":[],"equal":[],"foo":1}`), []FieldError{{"/inhibitRules/0/foo", CodeSchema}}},
		{"V9", inhibitTree(`{"name":"` + strings.Repeat("é", 65) + `","sourceMatchers":[],"targetMatchers":[],"equal":[]}`),
			[]FieldError{{"/inhibitRules/0/name", CodeInhibitName}}},
	}
	for _, c := range cases {
		if got := check(c.raw); !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	// V10: the limits themselves.
	at := make([]string, 100)
	for i := range at {
		at[i] = inhibitRule(32, names(32)...)
	}
	tr, fe := ParseTree([]byte(inhibitTree(at...)))
	if fe != nil || len(tr.InhibitRules) != 100 {
		t.Fatalf("V10: parse %v, %d rules", fe, len(tr.InhibitRules))
	}
	if got := Validate(tr, nil); got != nil {
		t.Errorf("V10: %v, want nil", got)
	}
}
