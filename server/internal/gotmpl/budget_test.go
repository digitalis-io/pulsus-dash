package gotmpl_test

import (
	"context"
	"errors"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
)

// run parses src as template "t" and executes it over data.
func run(t *testing.T, src string, data any, o gotmpl.Options) (string, error) {
	t.Helper()
	s, err := gotmpl.Parse(map[string]string{"t": src}, nil)
	if err != nil {
		t.Fatalf("parse %q: %v", src, err)
	}
	return s.Execute(context.Background(), "t", data, o)
}

// wantCode asserts a *gotmpl.Error of code and an empty output.
func wantCode(t *testing.T, name string, out string, err error, code gotmpl.Code) {
	t.Helper()
	var te *gotmpl.Error
	if !errors.As(err, &te) || te.Code != code {
		t.Errorf("%s: error %v, want code %s", name, err, code)
	}
	if out != "" {
		t.Errorf("%s: output %d bytes, want none", name, len(out))
	}
}

// TestBudgets (T16-020): each budget fails its own code, with no output.
func TestBudgets(t *testing.T) {
	cases := []struct {
		name, src string
		code      gotmpl.Code
	}{
		{"steps", `{{range 1000000000}}x{{end}}`, gotmpl.CodeSteps},
		{"depth", `{{define "r"}}{{template "r" .}}{{end}}{{template "r" .}}`, gotmpl.CodeDepth},
		{"output", `{{range 300}}{{printf "%1000s" ""}}{{end}}`, gotmpl.CodeOutput},
		{"memory", `{{$s := "x"}}{{range 40}}{{$s = printf "%s%s" $s $s}}{{end}}{{$s}}`, gotmpl.CodeMemory},
	}
	for _, tc := range cases {
		out, err := run(t, tc.src, nil, gotmpl.Options{})
		wantCode(t, tc.name, out, err, tc.code)
	}
}

// TestWalkDepth: a value nested past Walk levels fails depth when walked.
func TestWalkDepth(t *testing.T) {
	out, err := run(t, `{{$v := "x"}}{{range 40}}{{$v = list $v}}{{end}}{{toJson $v}}`, nil, gotmpl.Options{})
	wantCode(t, "walk", out, err, gotmpl.CodeDepth)
}

// TestSharedNestedList: a list sharing itself 24 times over is 2^25 leaves; every walk and
// builder is charged per visit, so it fails steps, or memory with steps out of the way, fast.
func TestSharedNestedList(t *testing.T) {
	build := `{{$v := list "x" "x"}}{{range 24}}{{$v = list $v $v}}{{end}}`
	for _, use := range []string{`{{toJson $v}}`, `{{join "," $v}}`, `{{printf "%v" $v}}`, `{{$v}}`} {
		for _, lim := range []struct {
			l    gotmpl.Limits
			code gotmpl.Code
		}{
			{gotmpl.Limits{Steps: 1000, Items: 1e9, Memory: 1 << 40}, gotmpl.CodeSteps},
			{gotmpl.Limits{Steps: 1e12, Items: 1e9, Memory: 1 << 20, Output: 1 << 30, Value: 1 << 30}, gotmpl.CodeMemory},
		} {
			start := time.Now()
			out, err := run(t, build+use, nil, gotmpl.Options{Limits: lim.l})
			wantCode(t, use, out, err, lim.code)
			if d := time.Since(start); d > 200*time.Millisecond {
				t.Errorf("%s: %v, want < 200 ms", use, d)
			}
		}
	}
}

// TestScalarExpansion: expanding a 256 KiB value is charged before it is built.
func TestScalarExpansion(t *testing.T) {
	big := strings.Repeat("<", 256<<10)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	out, err := run(t, `{{printf "%x" .S}}`, map[string]any{"S": big}, gotmpl.Options{})
	wantCode(t, "%x", out, err, gotmpl.CodeMemory)
	out, err = run(t, `{{printf "%q" .S}}`, map[string]any{"S": big}, gotmpl.Options{})
	wantCode(t, "%q", out, err, gotmpl.CodeMemory)
	out, err = run(t, `{{.S}}`, map[string]any{"S": big}, gotmpl.Options{Mode: gotmpl.ModeHTML})
	wantCode(t, "html", out, err, gotmpl.CodeOutput)
	runtime.ReadMemStats(&after)
	if d := after.TotalAlloc - before.TotalAlloc; d >= 1<<20 {
		t.Errorf("TotalAlloc grew %d bytes, want < 1 MiB", d)
	}
}

// TestChargeBoundaries: the exact charge succeeds and one byte less fails memory. printf's
// first use charges its 9,216-byte scratch, and its argument list 16 bytes per argument (#573
// review r1 #1).
func TestChargeBoundaries(t *testing.T) {
	alert := templates.Alert{Status: "firing", Labels: templates.KV{"a": "1", "bb": "22"}, Annotations: templates.KV{},
		StartsAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), GeneratorURL: "https://dash.example.test/x", Fingerprint: "00000000000000a1"}
	alertSize := 112 + len("firing") + len(alert.GeneratorURL) + len(alert.Fingerprint) + (16 + 1 + 1) + (16 + 2 + 2)
	cases := []struct {
		name, src string
		data      any
		exact     int
	}{
		{"a", `{{$x := printf "%1024s" .S}}`, map[string]any{"S": strings.Repeat("€", 256)}, 9216 + 1536 + 2*16},
		{"b", `{{$x := printf "%q" .E}}`, map[string]any{"E": "€"}, 9216 + 5 + 2*16},
		{"c", `{{$f := .Alerts.Firing}}`, &templates.Data{Alerts: templates.Alerts{alert}}, alertSize},
	}
	for _, tc := range cases {
		s, err := gotmpl.Parse(map[string]string{"t": tc.src}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Execute(context.Background(), "t", tc.data, gotmpl.Options{Limits: gotmpl.Limits{Memory: tc.exact}}); err != nil {
			t.Errorf("%s: at %d bytes: %v", tc.name, tc.exact, err)
		}
		out, err := s.Execute(context.Background(), "t", tc.data, gotmpl.Options{Limits: gotmpl.Limits{Memory: tc.exact - 1}})
		wantCode(t, tc.name+" at exact−1", out, err, gotmpl.CodeMemory)
	}
}

// TestRepeatedCollectionMethods: copies made over and over are charged every time.
func TestRepeatedCollectionMethods(t *testing.T) {
	labels := templates.KV{}
	for i := range 500 {
		labels["l"+strconv.Itoa(i)] = "v"
	}
	alerts := make(templates.Alerts, 500)
	for i := range alerts {
		alerts[i] = templates.Alert{Status: "firing", Labels: templates.KV{"i": strconv.Itoa(i)}}
	}
	d := &templates.Data{CommonLabels: labels, Alerts: alerts}
	for _, src := range []string{`{{range 5000}}{{$p := $.CommonLabels.SortedPairs}}{{end}}`, `{{range 5000}}{{$f := $.Alerts.Firing}}{{end}}`} {
		s, err := gotmpl.Parse(map[string]string{"t": src}, nil)
		if err != nil {
			t.Fatal(err)
		}
		out, err := s.Execute(context.Background(), "t", d, gotmpl.Options{Limits: gotmpl.Limits{Steps: 1e12}})
		wantCode(t, src, out, err, gotmpl.CodeMemory)
	}
}

// TestCommandBudget (#573 review r1 #1): commands, arguments and field chains are charged as
// steps, and every argument list as memory, before they are evaluated, even with no output.
func TestCommandBudget(t *testing.T) {
	args := strings.Repeat(" 1", 300)
	out, err := run(t, `{{ $x := and`+args+` }}`, nil, gotmpl.Options{Limits: gotmpl.Limits{Steps: 200}})
	wantCode(t, "steps", out, err, gotmpl.CodeSteps)
	out, err = run(t, `{{ $x := eq 1`+strings.Repeat(" 2", 100)+` }}`, nil, gotmpl.Options{Limits: gotmpl.Limits{Memory: 1000}})
	wantCode(t, "memory", out, err, gotmpl.CodeMemory)
	out, err = run(t, `{{ range 100 }}{{ $x := $.A.B.C.D.E.F.G.H }}{{ end }}`, map[string]any{}, gotmpl.Options{Limits: gotmpl.Limits{Steps: 500}})
	wantCode(t, "chain", out, err, gotmpl.CodeSteps)
}

// TestRegexBudget (#573 review r1 #2): a pattern's expanded size is checked before it is
// compiled, and matching is charged by input size × pattern size.
func TestRegexBudget(t *testing.T) {
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	out, err := run(t, `{{ match "a{1000}b{1000}c{1000}" "x" }}`, nil, gotmpl.Options{})
	runtime.ReadMemStats(&after)
	wantCode(t, "expanded", out, err, gotmpl.CodeMemory)
	if d := after.TotalAlloc - before.TotalAlloc; d > 256<<10 {
		t.Errorf("the refused pattern allocated %d bytes: it was compiled", d)
	}
	// A repeated multi-rune literal compiles to one instruction per rune: refused, uncompiled.
	runtime.ReadMemStats(&before)
	out, err = run(t, `{{ match "(?:abcdefghij){300}" "x" }}`, nil, gotmpl.Options{})
	runtime.ReadMemStats(&after)
	wantCode(t, "multi-rune literal", out, err, gotmpl.CodeMemory)
	if d := after.TotalAlloc - before.TotalAlloc; d > 256<<10 {
		t.Errorf("the refused multi-rune pattern allocated %d bytes: it was compiled", d)
	}
	// Captures and optional copies are counted exactly: Go compiles these to 2 102 and 2 003
	// instructions, over the cap.
	for _, p := range []string{"(a){700}", "ab{0,1000}"} {
		out, err = run(t, `{{ match "`+p+`" "x" }}`, nil, gotmpl.Options{})
		wantCode(t, p, out, err, gotmpl.CodeMemory)
	}
	if out, err := run(t, `{{ match "a{999}b{990}" "x" }}`, nil, gotmpl.Options{}); err != nil || out != "false" {
		t.Errorf("a pattern just under the cap: %q %v", out, err)
	}
	if out, err := run(t, `{{ match "a{600}b{600}" "x" }}`, nil, gotmpl.Options{}); err != nil || out != "false" {
		t.Errorf("a pattern under the cap: %q %v", out, err)
	}
	out, err = run(t, `{{ match "a{1000}" .S }}`, map[string]any{"S": strings.Repeat("b", 256<<10)}, gotmpl.Options{})
	wantCode(t, "match work", out, err, gotmpl.CodeSteps)
}

// TestCancelledContext (#573 review r1 #3): a short render on a done context fails deadline.
func TestCancelledContext(t *testing.T) {
	s, err := gotmpl.Parse(map[string]string{"t": "hi"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	out, err := s.Execute(ctx, "t", nil, gotmpl.Options{})
	wantCode(t, "cancelled", out, err, gotmpl.CodeDeadline)
	if s, err = gotmpl.Parse(map[string]string{"t": `{{ "hi" }}`}, nil); err != nil {
		t.Fatal(err)
	}
	out, err = s.Execute(context.Background(), "t", nil, gotmpl.Options{Hook: func(v string) (string, error) {
		time.Sleep(20 * time.Millisecond)
		return v, nil
	}, Limits: gotmpl.Limits{Deadline: time.Millisecond}})
	if err == nil || out != "" {
		t.Errorf("past the deadline: %q %v", out, err)
	}
}

// TestDictGrowsByCharge (#573 review r2 #5): with memory for the arguments and the map header
// but not the entries, dict fails memory before the map grows.
func TestDictGrowsByCharge(t *testing.T) {
	var dict gotmpl.Func
	for _, f := range gotmpl.Builtins() {
		if f.Name == "dict" {
			dict = f
		}
	}
	args := make([]any, 0, 40000)
	for i := range 20000 {
		args = append(args, strconv.Itoa(i), i)
	}
	c := gotmpl.NewCall(context.Background(), gotmpl.Limits{Memory: 48 + 100, Items: 1e9, Steps: 1e9})
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, err := dict.Fn(c, args)
	runtime.ReadMemStats(&after)
	if err == nil || !strings.Contains(err.Error(), "memory") {
		t.Fatalf("error %v, want memory", err)
	}
	if d := after.TotalAlloc - before.TotalAlloc; d > 64<<10 {
		t.Errorf("a refused dict allocated %d bytes", d)
	}
}
