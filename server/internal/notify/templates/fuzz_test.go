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

// FuzzExecute (fuzz:gotmpl-sandbox, ALR-067): any source over any notification never panics,
// ends within 2 s with a typed error or an output; where both executors succeed (identity run)
// they agree byte for byte; under the floor (masking run) the sentinel never leaves.
func FuzzExecute(f *testing.F) {
	files, _ := filepath.Glob(filepath.Join("testdata", "differential", "*.txtar"))
	for _, p := range files {
		if b, err := os.ReadFile(p); err == nil { //nolint:gosec // the test's own corpus
			f.Add(sections(b)["template"], uint8(3))
		}
	}
	f.Add(`{{ range .Alerts }}{{ .Labels.secret }}{{ end }}`, uint8(50))
	f.Add(`{{ toJson . }}{{ printf "%v" .Alerts }}{{ .CommonLabels }}`, uint8(7))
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
		set, err := gotmpl.Parse(map[string]string{"t": src}, funcs())
		if err != nil {
			var te *gotmpl.Error
			if !errors.As(err, &te) {
				t.Fatalf("untyped parse error %v", err)
			}
			return
		}
		got, err := set.Execute(context.Background(), "t", d, gotmpl.Options{})
		if err != nil {
			var te *gotmpl.Error
			if !errors.As(err, &te) {
				t.Fatalf("untyped execution error %v", err)
			}
			return
		}
		ref, err := template.New("t").Option("missingkey=zero").Funcs(refFuncs()).Parse(src)
		if err != nil {
			t.Fatalf("in-house parsed what text/template refuses: %v", err)
		}
		var b bytes.Buffer
		if err := ref.Execute(&b, d); err != nil {
			return // the in-house executor is allowed to accept what the reference functions refuse
		}
		if b.String() != got {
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
