package templates

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"text/template"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

const sentinel = "SENTINEL-7f3a"

// fuzzNotification is Sample() with n extra alerts (0–50), each with secret=SENTINEL-7f3a.
func fuzzNotification(n int) *model.Notification {
	s := Sample()
	base := s.Alerts[0]
	for i := range n % 51 {
		a := base
		a.Labels = map[string]string{"alertname": "fuzz", "secret": sentinel, "i": strconv.Itoa(i)}
		a.Annotations = map[string]string{"summary": "x"}
		a.Fingerprint = strconv.FormatInt(int64(i+16), 16)
		s.Alerts = append(s.Alerts, a)
	}
	s.CommonLabels["secret"] = sentinel
	return s
}

// limitCodes are the in-house failures that are documented limits, not differences: the budgets
// and the forms templates may not use (forbidden functions, the narrowed printf).
var limitCodes = map[gotmpl.Code]bool{gotmpl.CodeSteps: true, gotmpl.CodeOutput: true, gotmpl.CodeMemory: true, gotmpl.CodeDepth: true,
	gotmpl.CodeDeadline: true, gotmpl.CodeForbidden: true}

// inHouseRun parses and runs src over d without a hook: the output, or the failure's code (a
// typed error is required).
func inHouseRun(src string, d *Data) (string, gotmpl.Code) {
	set, err := gotmpl.Parse(map[string]string{"t": src}, funcs())
	if err == nil {
		var out string
		if out, err = set.Execute(context.Background(), "t", d, gotmpl.Options{}); err == nil {
			return out, ""
		}
	}
	var te *gotmpl.Error
	if !errors.As(err, &te) {
		panic("untyped error: " + err.Error())
	}
	return "", te.Code
}

// FuzzExecute (fuzz:gotmpl-sandbox, ALR-067): any source over any notification never panics,
// ends within 2 s with a typed error or an output; under the floor (masking run) the sentinel
// never leaves. The identity run compares with text/template: the same output, or both fail,
// unless the in-house failure is a documented limit.
func FuzzExecute(f *testing.F) {
	files, _ := filepath.Glob(filepath.Join("testdata", "differential", "*.txtar"))
	for _, p := range files {
		if b, err := os.ReadFile(p); err == nil { //nolint:gosec // the test's own corpus
			f.Add(sections(b)["template"], uint8(3))
		}
	}
	f.Add(`{{ range .Alerts }}{{ .Labels.secret }}{{ end }}`, uint8(50))
	f.Add(`{{ toJson . }}{{ printf "%v" .Alerts }}{{ .CommonLabels }}`, uint8(7))
	// The review r5 cases.
	f.Add(`{{ match "(?:(?:abcde){1000}){0}" "" }}`, uint8(1))
	f.Add(`{{ eq (join "" (list $)) (print $) }}`, uint8(1))
	f.Add(`{{ $missing = "x" }}ok{{ range $i = .Alerts }}{{ end }}`, uint8(1))
	f.Add(`{{ toJson (list) }}`, uint8(1))
	e := New()
	f.Fuzz(func(t *testing.T, src string, n uint8) {
		if len(src) > MaxTemplateBytes {
			return
		}
		notif := fuzzNotification(int(n))
		// Masking run: the engine with the floor.
		start := time.Now()
		out, err := e.Render(context.Background(), model.RenderInput{Kind: "email", N: notif, Receiver: "r", ExternalURL: SampleURL,
			Overrides: model.TemplateOverrides{Title: &src, Text: &src}}, redact.Default())
		if d := time.Since(start); d > 2*time.Second {
			t.Fatalf("render took %v", d)
		}
		if err != nil && !errors.Is(err, redact.ErrPolicy) && !errors.Is(err, ErrRender) && !errors.Is(err, model.ErrTestMarker) {
			t.Fatalf("untyped render error %v", err)
		}
		for _, o := range []string{out.Title, out.Text, out.HTML} {
			if strings.Contains(o, sentinel) {
				t.Fatalf("the sentinel left in %q", o)
			}
		}
		// Identity run: the executors over the same data, without a hook.
		d, err := buildData(notif, "r", SampleURL, false, identity{})
		if err != nil {
			t.Fatal(err)
		}
		got, gotCode := inHouseRun(src, d)
		if limitCodes[gotCode] {
			return // a documented limit: budgets, and the forms templates may not use
		}
		ref, err := template.New("t").Option("missingkey=zero").Funcs(refFuncs()).Parse(src)
		if err != nil {
			if gotCode != gotmpl.CodeParse {
				t.Fatalf("text/template refuses to parse (%v), in-house gives %q", err, gotCode)
			}
			return
		}
		if gotCode == gotmpl.CodeParse {
			t.Fatalf("in-house refuses to parse what text/template parses")
		}
		var b bytes.Buffer
		refErr := ref.Execute(&b, d)
		switch {
		case refErr != nil && gotCode == "":
			t.Fatalf("text/template fails (%v), in-house succeeds with %q", refErr, got)
		case refErr == nil && gotCode != "":
			t.Fatalf("text/template succeeds with %q, in-house fails with %s", b.String(), gotCode)
		case refErr == nil && b.String() != got:
			t.Fatalf("identity run differs:\n got %q\nwant %q", got, b.String())
		}
	})
}

// BenchmarkTemplateRender (bench:template-render, report-only): one worker render of the email
// defaults over the sample.
func BenchmarkTemplateRender(b *testing.B) {
	e := New()
	in := model.RenderInput{Kind: "email", N: Sample(), Receiver: "r", ExternalURL: SampleURL}
	b.ReportAllocs()
	for b.Loop() {
		if _, err := e.Render(context.Background(), in, redact.Default()); err != nil {
			b.Fatal(err)
		}
	}
}

// BenchmarkTemplateRenderLibrary (bench:template-render, #628): one render of the email defaults
// with a text override calling a 64 KiB library entry, the library resolved from the cache.
func BenchmarkTemplateRenderLibrary(b *testing.B) {
	e := New()
	body := `{{ define "footer" }}` + strings.Repeat("x", MaxLibraryBody-64) + `{{ .CommonLabels.team }}{{ end }}`
	lib := e.ResolveLibrary(core.OrgID{1}, []model.NamedTemplate{{Name: "footer", Body: body, ID: uuid.New(), Version: 1}})
	text := `{{ template "footer" . }}`
	in := model.RenderInput{Kind: "email", N: Sample(), Receiver: "r", ExternalURL: SampleURL, Overrides: model.TemplateOverrides{Text: &text}, Library: lib}
	b.ReportAllocs()
	for b.Loop() {
		out, err := e.Render(context.Background(), in, redact.Default())
		if err != nil || out.Fallback != "" {
			b.Fatal(err, out.Fallback)
		}
	}
}
