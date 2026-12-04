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
// first use charges its 9,216-byte scratch.
func TestChargeBoundaries(t *testing.T) {
	alert := templates.Alert{Status: "firing", Labels: templates.KV{"a": "1", "bb": "22"}, Annotations: templates.KV{},
		StartsAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), GeneratorURL: "https://dash.example.test/x", Fingerprint: "00000000000000a1"}
	alertSize := 112 + len("firing") + len(alert.GeneratorURL) + len(alert.Fingerprint) + (16 + 1 + 1) + (16 + 2 + 2)
	cases := []struct {
		name, src string
		data      any
		exact     int
	}{
		{"a", `{{$x := printf "%1024s" .S}}`, map[string]any{"S": strings.Repeat("€", 256)}, 9216 + 1536},
		{"b", `{{$x := printf "%q" .E}}`, map[string]any{"E": "€"}, 9216 + 5},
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
