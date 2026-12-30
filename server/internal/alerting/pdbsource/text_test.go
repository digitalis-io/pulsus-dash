package pdbsource_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"regexp"
	"regexp/syntax"
	"strconv"
	"strings"
	"testing"

	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// textRow is one typed text of wire/fixtures/plan/text.json: what the client sends for it (nil: nothing, since the
// pattern would leave its group), and the queries that its planner mirror makes, or the SHA-256 of them.
type textRow struct {
	Text    string            `json:"text"`
	Pattern bool              `json:"pattern"`
	Sent    json.RawMessage   `json:"sent"`
	Planned []json.RawMessage `json:"planned"`
	SHA256  string            `json:"sha256"`
}

type textFixture struct {
	Queries []struct {
		Lang  string `json:"lang"`
		Query string `json:"query"`
	} `json:"queries"`
	Texts []textRow `json:"texts"`
}

func texts(t *testing.T) textFixture {
	t.Helper()
	b, err := os.ReadFile("../../../../wire/fixtures/plan/text.json")
	if err != nil {
		t.Fatal(err)
	}
	var f textFixture
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Queries) < 16 || len(f.Texts) < 500 {
		t.Fatalf("%d queries and %d texts", len(f.Queries), len(f.Texts))
	}
	return f
}

func (r textRow) sent(t *testing.T) (vars.Value, bool) {
	t.Helper()
	if string(r.Sent) == "null" {
		return vars.Value{}, false
	}
	var v vars.Value
	if err := json.Unmarshal(r.Sent, &v); err != nil {
		t.Fatalf("%q: %v", r.Text, err)
	}
	if _, ok := vars.Check(v); !ok {
		t.Fatalf("%q: sent %s is out of its bounds", r.Text, r.Sent)
	}
	return v, true
}

// planText is what the server's planners make of query with v, "refused: …" where v can't be written.
func planText(lang, query string, v vars.Value) string {
	vs := map[string]vars.Value{"q": v}
	if lang == "logql" {
		p, err := logplan.Plan(logplan.Inputs{Query: query, Vars: vs, Kind: logplan.KindInstant, StepMs: 15_000})
		if err != nil {
			return "refused: " + err.Message
		}
		return p.Query
	}
	p, err := promplan.Plan(promplan.Inputs{Query: query, Vars: vs, Kind: promplan.KindInstant, StepMs: 15_000, Rate: true}, promplan.MetricTypes{})
	if err != nil {
		return "refused: " + err.Message
	}
	return p.Query
}

// unit:text-variable-plan (Go; #888, SRF-017, T07-031): the server's planners make of every typed text, the hostile
// and the random ones, the query that the client's mirror makes, and no text leaves the place it is written in.
func TestTextPlans(t *testing.T) {
	f := texts(t)
	written, refused, unsent := 0, 0, 0
	for _, r := range f.Texts {
		v, ok := r.sent(t)
		if !ok {
			unsent++
			continue
		}
		var all []string
		for i, q := range f.Queries {
			got := planText(q.Lang, q.Query, v)
			all = append(all, got)
			if r.Planned != nil {
				if want := plannedText(t, r.Planned[i]); got != want {
					t.Errorf("%s with %q (pattern %v):\n got %s\nwant %s", q.Query, r.Text, r.Pattern, got, want)
				}
			}
			if strings.HasPrefix(got, "refused: ") {
				refused++
				continue
			}
			written++
			keepsItsPlace(t, q.Query, got, r)
		}
		if sum := sha256.Sum256([]byte(strings.Join(all, "\n"))); r.Planned == nil && hex.EncodeToString(sum[:]) != r.SHA256 {
			t.Errorf("%q (pattern %v): the client's queries differ from\n%s", r.Text, r.Pattern, strings.Join(all, "\n"))
		}
	}
	if written < 2000 || refused < 1000 || unsent < 100 {
		t.Errorf("%d written, %d refused, %d not sent: the fixture says little", written, refused, unsent)
	}
}

func plannedText(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var o struct {
		Refused string `json:"refused"`
	}
	if err := json.Unmarshal(raw, &o); err != nil || o.Refused == "" {
		t.Fatalf("planned %s: %v", raw, err)
	}
	return "refused: " + o.Refused
}

// unit:text-variable-plan (Go; ALR-098, T16-034): a rule that keeps a text plans the query that the panel's own route
// sends to PulsusDB, or is refused where the panel is.
func TestTextRulePlans(t *testing.T) {
	f := texts(t)
	u := planUpstream(t)
	h := panelGateway(u.URL, nil, counterTypes)
	src, _ := source(counterTypes)
	for _, r := range f.Texts {
		v, ok := r.sent(t)
		if !ok || r.Planned == nil {
			continue
		}
		var sent any
		if err := json.Unmarshal(r.Sent, &sent); err != nil {
			t.Fatal(err)
		}
		for i, q := range f.Queries {
			want := plannedText(t, r.Planned[i])
			s := spec(q.Lang, q.Query)
			s.Queries[0].PlanStepMs = ptr(int64(15_000))
			// As the client's ruleVarsOf stores them.
			s.Vars = map[string][]string{"q": append([]string{}, v.Values...)}
			if v.All != nil {
				s.VarAll = map[string]string{"q": *v.All}
			}
			got := ""
			if p, err := src.Plan(ctxWithin(t, 5e9), ruleOf(t, s, u.URL)); err == nil {
				got = p.Query
			}
			route := ""
			if q.Lang == "promql" {
				route = promInstant(t, h, q.Query, map[string]any{"q": sent}, nil).query
			} else {
				route = logRange(t, h, q.Query, map[string]any{"q": sent}).query
			}
			if strings.HasPrefix(want, "refused: ") {
				want = ""
			}
			if got != want || route != want {
				t.Errorf("%s with %q (pattern %v):\n rule  %s\n route %s\n want  %s", q.Query, r.Text, r.Pattern, got, route, want)
			}
		}
	}
}

// lexed splits a query into its strings, decoded, and what stands outside them, each string as one S. It is written
// apart from the planners' scanners, so that both would have to be wrong in the same way.
func lexed(t *testing.T, query string) (skeleton string, strs []string) {
	t.Helper()
	var b strings.Builder
	for i := 0; i < len(query); i++ {
		c := query[i]
		if c != '"' && c != '\'' && c != '`' {
			b.WriteByte(c)
			continue
		}
		j := i + 1
		for ; j < len(query) && query[j] != c; j++ {
			if query[j] == '\\' && c != '`' {
				j++
			}
		}
		if j >= len(query) {
			t.Fatalf("a string of %s has no end", query)
		}
		body, s := query[i+1:j], ""
		if c == '`' {
			s = body
		} else {
			for body != "" {
				r, _, tail, err := strconv.UnquoteChar(body, c)
				if err != nil {
					t.Fatalf("%s: %v in %q", query, err, body)
				}
				s, body = s+string(r), tail
			}
		}
		strs = append(strs, s)
		b.WriteByte('S')
		i = j
	}
	return b.String(), strs
}

const placeOfText = "$q"

// keepsItsPlace checks a planned query against the query it was made of: outside strings only a number or a duration is
// new, and the one string that holds the text has the string's own characters around exactly that text. In a regular
// expression the text is one node, and the rest of the expression is what it is with any other text.
func keepsItsPlace(t *testing.T, query, planned string, r textRow) {
	t.Helper()
	query = strings.ReplaceAll(query, "${q}", placeOfText)
	wantOut, own := lexed(t, query)
	out, strs := lexed(t, planned)
	if strings.Contains(wantOut, placeOfText) {
		if !vars.TopToken(r.Text) || r.Pattern {
			t.Errorf("%q was written outside a string: %s", r.Text, planned)
		}
		wantOut = strings.ReplaceAll(wantOut, placeOfText, r.Text)
	}
	if out != wantOut || len(strs) != len(own) {
		t.Errorf("%q changed the query:\n %s\n %s", r.Text, planned, query)
		return
	}
	for i, s := range own {
		if !strings.Contains(s, placeOfText) {
			if strs[i] != s {
				t.Errorf("%q changed another string: %q became %q", r.Text, s, strs[i])
			}
			continue
		}
		quoted := "(?-i:(?:" + regexp.QuoteMeta(r.Text) + "))"
		closed := "(?:" + r.Text + ")"
		switch strs[i] {
		case strings.Replace(s, placeOfText, r.Text, 1):
			if r.Pattern {
				t.Errorf("the pattern %q was written bare: %s", r.Text, planned)
			}
			if !comparesTexts(wantOut, i) {
				t.Errorf("%q was written bare into an expression: %s", r.Text, planned)
			}
		case strings.Replace(s, placeOfText, quoted, 1):
			if r.Pattern {
				t.Errorf("the pattern %q was quoted: %s", r.Text, planned)
			}
			re := regexp.MustCompile("^(?i)(?:" + quoted + ")$")
			if !re.MatchString(r.Text) || re.MatchString(r.Text+"x") || (strings.ToUpper(r.Text) != r.Text && re.MatchString(strings.ToUpper(r.Text))) {
				t.Errorf("%s isn't %q alone", quoted, r.Text)
			}
			staysOneNode(t, s, "(?-i:(?:", regexp.QuoteMeta(r.Text), "))")
		case strings.Replace(s, placeOfText, closed, 1):
			if !r.Pattern {
				t.Errorf("%q was taken for a pattern: %s", r.Text, planned)
			}
			staysOneNode(t, s, "(?:", r.Text, ")")
		default:
			t.Errorf("%q is written as %q in %q", r.Text, strs[i], s)
		}
	}
}

// comparesTexts reports whether the i-th S of a skeleton is after an operator that compares texts.
func comparesTexts(skeleton string, i int) bool {
	parts := strings.Split(skeleton, "S")
	before := strings.TrimRight(parts[i], " ")
	return strings.HasSuffix(before, "=")
}

// staysOneNode checks that text, between the brackets that it is written in, is a node of its own in the expression
// template, and that everything around it is parsed as it is around a z. PulsusDB refuses what is no expression, and that
// must be so whatever is around it.
func staysOneNode(t *testing.T, template, open, text, end string) {
	t.Helper()
	written := open + text + end
	if _, err := syntax.Parse(written, syntax.Perl); err != nil {
		if _, err := syntax.Parse(strings.Replace(template, placeOfText, written, 1), syntax.Perl); err == nil {
			t.Errorf("%s is no expression, and is one in %s", written, template)
		}
		return
	}
	around := func(in string) string {
		re, err := syntax.Parse(strings.Replace(template, placeOfText, open+"(?P<place>"+in+")"+end, 1), syntax.Perl)
		if err != nil {
			t.Fatalf("%s in %s: %v", in, template, err)
		}
		found := 0
		var walk func(x *syntax.Regexp)
		walk = func(x *syntax.Regexp) {
			if x.Op == syntax.OpCapture {
				x.Cap = 0
				if x.Name == "place" {
					found++
					z, _ := syntax.Parse("z", syntax.Perl)
					x.Sub = []*syntax.Regexp{z}
					return
				}
			}
			for _, y := range x.Sub {
				walk(y)
			}
		}
		walk(re)
		if found != 1 {
			t.Fatalf("%s in %s: %d places", in, template, found)
		}
		return re.String()
	}
	if got, want := around(text), around("z"); got != want {
		t.Errorf("%s changes %s: %s, not %s", written, template, got, want)
	}
}
