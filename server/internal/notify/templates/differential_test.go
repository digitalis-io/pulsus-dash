package templates

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"text/template"
	"time"

	"github.com/google/uuid"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
)

// The differential corpus (golden:gotmpl-differential, ALR-064): in-house cases over every node,
// built-in, method and default template, each rendered once with Go's text/template (with the
// reference functions below, missingkey=zero) and stored. The in-house executor must give the
// same bytes, or fail at the same name:line:col.

var update = flag.Bool("update", false, "rewrite the stored outputs from text/template")

// identity is a policy that changes nothing.
type identity struct{}

func (identity) Apply(_, v string) (string, error) { return v, nil }

// fixture returns a named data value.
func fixture(t testing.TB, name string) any {
	t.Helper()
	switch name {
	case "sample", "rca":
		d, err := buildData(Sample(), "Payments on-call", SampleURL, false, identity{})
		if err != nil {
			t.Fatal(err)
		}
		if name == "rca" {
			d.RCA = RCA{Sentence: "Checkout errors rose after deploy 4512 of payments-api.", Impact: "2.1% of checkouts failing in eu-west",
				Origin: "payments-api pod checkout-7f9", Change: "deploy 4512 (config: retry budget 0)", Confidence: "high",
				Evidence: []string{"https://dash.example.test/e/1"}}
			d.Incident = Incident{ID: "inc-42", Title: "Checkout degraded"}
		}
		return d
	case "map":
		return map[string]any{"S": "héllo", "U": "Grüße ✓", "N": 42, "Z": 0, "L": []string{"a", "b", "c"}, "E": []string{},
			"M": map[string]any{"a": 1, "b": "two", "c": 3.5}, "Tags": `<a href='x'>&"y"</a>=`, "Ctl": "a\tb\x01ÿ\U0001F600\xff",
			"F": 1.25, "Nested": []any{[]string{"x"}, []string{"y", "z"}}}
	}
	t.Fatalf("no fixture %q", name)
	return nil
}

// refFuncs are the reference implementations of the template library for text/template,
// written independently of the in-house ones.
func refFuncs() template.FuncMap {
	num := func(v any) (float64, bool) {
		switch x := v.(type) {
		case int:
			return float64(x), true
		case int64:
			return float64(x), true
		case float64:
			return x, true
		}
		return 0, false
	}
	arith := func(a, b any, sign int64) (any, error) {
		_, fa := a.(float64)
		_, fb := b.(float64)
		if !fa && !fb {
			ia, ok1 := a.(int)
			ib, ok2 := b.(int)
			if !ok1 || !ok2 {
				return nil, errors.New("not numbers")
			}
			return int64(ia) + sign*int64(ib), nil
		}
		x, ok1 := num(a)
		y, ok2 := num(b)
		if !ok1 || !ok2 {
			return nil, errors.New("not numbers")
		}
		return x + float64(sign)*y, nil
	}
	return template.FuncMap{
		"toUpper": strings.ToUpper, "toLower": strings.ToLower,
		"title":     func(s string) string { return cases.Title(language.English).String(s) },
		"trimSpace": strings.TrimSpace,
		"contains":  func(sub, s string) bool { return strings.Contains(s, sub) },
		"hasPrefix": func(p, s string) bool { return strings.HasPrefix(s, p) },
		"hasSuffix": func(p, s string) bool { return strings.HasSuffix(s, p) },
		"join": func(sep string, v any) (string, error) {
			var parts []string
			switch l := v.(type) {
			case []string:
				parts = l
			case []any:
				for _, x := range l {
					parts = append(parts, fmt.Sprint(x))
				}
			default:
				return "", errors.New("not a list")
			}
			return strings.Join(parts, sep), nil
		},
		"stringSlice": func(s ...string) []string { return s },
		"list":        func(v ...any) []any { return v },
		"append": func(l any, v any) ([]any, error) {
			var out []any
			switch x := l.(type) {
			case []string:
				for _, s := range x {
					out = append(out, s)
				}
			case []any:
				out = append(out, x...)
			default:
				return nil, errors.New("not a list")
			}
			return append(out, v), nil
		},
		"dict": func(kv ...any) (map[string]any, error) {
			if len(kv)%2 != 0 {
				return nil, errors.New("odd")
			}
			m := map[string]any{}
			for i := 0; i < len(kv); i += 2 {
				k, ok := kv[i].(string)
				if !ok {
					return nil, errors.New("key")
				}
				m[k] = kv[i+1]
			}
			return m, nil
		},
		"toJson": func(v any) (string, error) {
			b, err := json.Marshal(v)
			return string(b), err
		},
		"safeUrl":     func(s string) string { return s },
		"urlUnescape": url.QueryUnescape,
		"humanizeDuration": func(v any) (string, error) {
			f, ok := num(v)
			if !ok {
				return "", errors.New("not a number")
			}
			sign := ""
			if f < 0 {
				sign, f = "-", -f
			}
			switch {
			case f == 0:
				return sign + "0s", nil
			case f >= 60:
				n := int64(f)
				var parts []string
				for _, u := range []struct {
					v    int64
					unit string
				}{{n / 86400, "d"}, {n / 3600 % 24, "h"}, {n / 60 % 60, "m"}, {n % 60, "s"}} {
					if len(parts) == 0 && u.v == 0 {
						continue
					}
					parts = append(parts, fmt.Sprintf("%d%s", u.v, u.unit))
				}
				return sign + strings.Join(parts, " "), nil
			case f >= 1:
				return sign + strconv.FormatFloat(f, 'g', 4, 64) + "s", nil
			}
			unit := "ms"
			f *= 1000
			if f < 1 {
				unit, f = "µs", f*1000
			}
			if f < 1 {
				unit, f = "ns", f*1000
			}
			return sign + strconv.FormatFloat(f, 'g', 4, 64) + unit, nil
		},
		"safeHtml": func(s string) gotmpl.HTML { return gotmpl.HTML(s) },
		"date":     func(layout string, t time.Time) string { return t.Format(layout) },
		"tz": func(name string, t time.Time) (time.Time, error) {
			loc, err := time.LoadLocation(name)
			if err != nil {
				return time.Time{}, err
			}
			return t.In(loc), nil
		},
		"add":   func(a, b any) (any, error) { return arith(a, b, 1) },
		"sub":   func(a, b any) (any, error) { return arith(a, b, -1) },
		"match": regexp.MatchString,
		"reReplaceAll": func(p, r, s string) (string, error) {
			re, err := regexp.Compile(p)
			if err != nil {
				return "", err
			}
			return re.ReplaceAllString(s, r), nil
		},
		"toDate": func(layout, s string) (time.Time, error) { return time.ParseInLocation(layout, s, time.UTC) },
		"lensLink": func(a Alert) string {
			if a.GeneratorURL == "" {
				return ""
			}
			to := "now"
			if !a.EndsAt.IsZero() {
				to = strconv.FormatInt(a.EndsAt.Add(15*time.Minute).UnixMilli(), 10)
			}
			return fmt.Sprintf("%s?fp=%s&from=%d&to=%s", a.GeneratorURL, a.Fingerprint, a.StartsAt.Add(-time.Hour).UnixMilli(), to)
		},
		"causalSentence": func(d *Data) string { return d.RCA.Sentence },
		"truncate": func(n int, s string) string {
			if n <= 0 {
				return ""
			}
			r := []rune(s)
			if len(r) <= n {
				return s
			}
			return string(r[:n-1]) + "…"
		},
		"chartImage": func(...any) string { return "" },
	}
}

// defaults are the embedded default sources.
func defaults(t testing.TB) map[string]string {
	t.Helper()
	out := map[string]string{}
	entries, err := defaultFS.ReadDir("defaults")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		b, err := defaultFS.ReadFile("defaults/" + e.Name())
		if err != nil {
			t.Fatal(err)
		}
		out["defaults/"+e.Name()] = string(b)
	}
	return out
}

// sections splits a txtar-style file into its named sections.
func sections(b []byte) map[string]string {
	out := map[string]string{}
	var name string
	var cur strings.Builder
	flush := func() {
		if name != "" {
			out[name] = strings.TrimSuffix(cur.String(), "\n")
		}
	}
	for _, line := range strings.SplitAfter(string(b), "\n") {
		if strings.HasPrefix(line, "-- ") && strings.HasSuffix(strings.TrimRight(line, "\n"), " --") {
			flush()
			name = strings.TrimSuffix(strings.TrimPrefix(strings.TrimRight(line, "\n"), "-- "), " --")
			cur.Reset()
			continue
		}
		cur.WriteString(line)
	}
	flush()
	return out
}

var stdLoc = regexp.MustCompile(`^template: (\S+?:\d+(?::\d+)?): `)

// librarySection starts a section that is one library entry (#628): "-- library NAME --".
const librarySection = "library "

// library is a case's library entries, by name (the sections "library NAME").
func library(sec map[string]string) []model.NamedTemplate {
	var out []model.NamedTemplate
	for k, v := range sec {
		if name, ok := strings.CutPrefix(k, librarySection); ok {
			out = append(out, model.NamedTemplate{Name: name, Body: v, ID: uuid.NewSHA1(uuid.Nil, []byte(name)), Version: 1})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// reference runs text/template: the output, or the error's location. The library entries are
// each one more source, as the library compiles them.
func reference(t *testing.T, defs map[string]string, lib []model.NamedTemplate, src string, data any) (string, string) {
	tm := template.New("t").Option("missingkey=zero").Funcs(refFuncs())
	names := make([]string, 0, len(defs))
	for n := range defs {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if _, err := tm.New(n).Parse(defs[n]); err != nil {
			t.Fatal(err)
		}
	}
	for _, l := range lib {
		if _, err := tm.New(l.Name).Parse(l.Body); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := tm.Parse(src); err != nil {
		m := stdLoc.FindStringSubmatch(err.Error())
		if m == nil {
			t.Fatalf("parse error without a location: %v", err)
		}
		return "", "parse " + m[1]
	}
	var b bytes.Buffer
	if err := tm.ExecuteTemplate(&b, "t", data); err != nil {
		m := stdLoc.FindStringSubmatch(err.Error())
		if m == nil {
			return "", "exec"
		}
		return "", "exec " + m[1]
	}
	return b.String(), ""
}

// inHouse runs the in-house executor: the output, or the error's location. With library entries
// the template runs over the engine's compiled library (#628).
func inHouse(defs map[string]string, lib []model.NamedTemplate, src string, data any) (string, string) {
	all := map[string]string{"t": src}
	for n, s := range defs {
		all[n] = s
	}
	set, err := gotmpl.Parse(all, funcs())
	if len(lib) > 0 {
		var l *Library
		if l, err = New().Compile(lib); err == nil {
			set, err = l.set.With("t", src)
		}
	}
	var te *gotmpl.Error
	if errors.As(err, &te) {
		return "", "parse " + te.Loc
	}
	if err != nil {
		return "", "parse"
	}
	out, err := set.Execute(context.Background(), "t", data, gotmpl.Options{})
	if errors.As(err, &te) {
		return "", "exec " + te.Loc
	}
	if err != nil {
		return "", "exec"
	}
	return out, ""
}

// TestDifferential (golden:gotmpl-differential): every case gives text/template's stored bytes
// or its error location.
func TestDifferential(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("testdata", "differential", "*.txtar"))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) < 60 {
		t.Fatalf("%d cases, want at least 60", len(files))
	}
	defs := defaults(t)
	for _, f := range files {
		t.Run(strings.TrimSuffix(filepath.Base(f), ".txtar"), func(t *testing.T) {
			raw, err := os.ReadFile(f) //nolint:gosec // the test's own corpus
			if err != nil {
				t.Fatal(err)
			}
			sec := sections(raw)
			data := fixture(t, sec["data"])
			lib := library(sec)
			want, wantErr := reference(t, defs, lib, sec["template"], data)
			if *update {
				var b strings.Builder
				fmt.Fprintf(&b, "-- data --\n%s\n", sec["data"])
				for _, l := range lib {
					fmt.Fprintf(&b, "-- %s%s --\n%s\n", librarySection, l.Name, l.Body)
				}
				fmt.Fprintf(&b, "-- template --\n%s\n", sec["template"])
				if wantErr != "" {
					fmt.Fprintf(&b, "-- error --\n%s\n", wantErr)
				} else {
					fmt.Fprintf(&b, "-- want --\n%s\n", want)
				}
				b.WriteString("-- end --\n")
				if err := os.WriteFile(f, []byte(b.String()), 0o600); err != nil {
					t.Fatal(err)
				}
				return
			}
			stored, storedErr := sec["want"], sec["error"]
			if want != stored || wantErr != storedErr {
				t.Fatalf("text/template no longer gives the stored result (run with -update after review):\n got %q %q\nwant %q %q",
					want, wantErr, stored, storedErr)
			}
			got, gotErr := inHouse(defs, lib, sec["template"], data)
			if gotErr != storedErr || got != stored {
				t.Errorf("in-house:\n got %q (error %q)\nwant %q (error %q)", got, gotErr, stored, storedErr)
			}
		})
	}
}
