package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

const previewRoute = "/api/dash/v1/alerting/rules/preview"

// previewUpstream is a PulsusDB stand-in for the preview route: it counts calls by path, answers
// a metric query_range with one series on the request's grid (start, start+step, start+2·step),
// a LogQL query of a stream selector with streams, and the metadata route with no metric. A query
// "hang" waits for release.
type previewUpstream struct {
	*httptest.Server
	mu      sync.Mutex
	calls   map[string]int
	steps   []string
	release chan struct{}
}

func newPreviewUpstream(t *testing.T) *previewUpstream {
	t.Helper()
	u := &previewUpstream{calls: map[string]int{}, release: make(chan struct{})}
	u.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		u.mu.Lock()
		u.calls[r.URL.Path]++
		if s := r.Form.Get("step"); s != "" {
			u.steps = append(u.steps, s)
		}
		u.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		q := r.Form.Get("query")
		switch {
		case strings.Contains(q, "hang"):
			select {
			case <-u.release:
			case <-r.Context().Done():
			}
			_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[]}}`))
		case strings.HasSuffix(r.URL.Path, "/metadata"):
			_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
		case strings.HasPrefix(r.URL.Path, "/api/logs/") && strings.HasPrefix(q, "{"):
			_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"streams","result":[{"stream":{"app":"x"},"values":[["%s","line"]]}]}}`,
				strconv.FormatInt(1767229100000*1_000_000, 10))
		case strings.HasSuffix(r.URL.Path, "/query_range"):
			start, step := gridParam(r.Form.Get("start")), stepParam(r.Form.Get("step"))
			var pts []string
			for i := range int64(3) {
				ms := start + i*step
				pts = append(pts, fmt.Sprintf(`[%s,"1"]`, strconv.FormatFloat(float64(ms)/1000, 'f', -1, 64)))
			}
			_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"job":"x"},"values":[%s]}]}}`,
				strings.Join(pts, ","))
		default:
			_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[]}}`))
		}
	}))
	t.Cleanup(u.Close)
	return u
}

// gridParam is a start parameter in ms: decimal seconds (PromQL) or ns (LogQL).
func gridParam(s string) int64 {
	if !strings.Contains(s, ".") && len(s) > 15 {
		n, _ := strconv.ParseInt(s, 10, 64)
		return n / 1_000_000
	}
	f, _ := strconv.ParseFloat(s, 64)
	return int64(f*1000 + 0.5)
}

// stepParam is a step parameter in ms: decimal seconds or "<n>ms".
func stepParam(s string) int64 {
	if v, ok := strings.CutSuffix(s, "ms"); ok {
		n, _ := strconv.ParseInt(v, 10, 64)
		return n
	}
	f, _ := strconv.ParseFloat(s, 64)
	return int64(f*1000 + 0.5)
}

func (u *previewUpstream) count(suffix string) int {
	u.mu.Lock()
	defer u.mu.Unlock()
	n := 0
	for p, c := range u.calls {
		if strings.HasSuffix(p, suffix) {
			n += c
		}
	}
	return n
}

func (u *previewUpstream) total() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	n := 0
	for _, c := range u.calls {
		n += c
	}
	return n
}

func (u *previewUpstream) lastStep() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.steps) == 0 {
		return ""
	}
	return u.steps[len(u.steps)-1]
}

// previewGateway is a gateway over u whose bootstrap organisation has the binding demo, with a
// cold metric types cache (Types nil) and the client options o.
func previewGateway(u *previewUpstream, o pulsusdb.Options) http.Handler {
	b := core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: u.URL, Kind: "pulsusdb"}
	view := core.BootstrapView{Org: core.Org{ID: pdbOrg, Slug: "default", Name: "Default organisation"}, Bindings: []core.TenantBinding{b}}
	return New(Deps{
		Logger: slog.New(slog.DiscardHandler), Probe: &fakeProbe{version: 1}, SchemaLatest: 1,
		Bootstrap: func(context.Context) (core.BootstrapView, error) { return view, nil },
		Now:       func() time.Time { return goldenNow },
		PulsusDB:  pulsusdb.New(o),
		Org:       pdbOrg,
	})
}

const (
	pFrom = int64(1767225600000)
	pTo   = int64(1767229200000)
)

// promDraft is a titleless PromQL draft of query A with interval.
func promDraft(query, interval, extra string) string {
	return fmt.Sprintf(`{"kind":"threshold","queries":[{"ref":"A","lang":"promql","text":%q%s}],"condition":{"ref":"A"},"interval":%q}`,
		query, extra, interval)
}

func previewBody(draft string, from, to int64) string {
	return fmt.Sprintf(`{"draft":%s,"from":%d,"to":%d}`, draft, from, to)
}

// previewFrames are the timestamps of each frame of a 200 preview, and its planned step.
func previewFrames(t *testing.T, rec *httptest.ResponseRecorder) ([][]int64, int64) {
	t.Helper()
	var doc struct {
		Planned struct {
			Language string `json:"language"`
			StepMs   int64  `json:"stepMs"`
		} `json:"planned"`
		Window struct{ From, To int64 } `json:"window"`
		Step   int64                    `json:"step"`
		Frames []struct {
			Timestamps []int64 `json:"timestamps"`
		} `json:"frames"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
		t.Fatalf("preview body %q: %v", rec.Body.String(), err)
	}
	if doc.Step != doc.Planned.StepMs {
		t.Errorf("grid step %d, planned step %d", doc.Step, doc.Planned.StepMs)
	}
	var out [][]int64
	for _, f := range doc.Frames {
		out = append(out, f.Timestamps)
	}
	return out, doc.Planned.StepMs
}

// unit:rule-preview-route (#528 §3.6): the steps of the preview route in order, each refusal
// before any PulsusDB call.
func TestRulePreviewRoute(t *testing.T) {
	t.Run("45s interval", func(t *testing.T) {
		u := newPreviewUpstream(t)
		h := previewGateway(u, pulsusdb.Options{})
		rec := postJSON(h, previewRoute, previewBody(promDraft("up", "45s", ""), pFrom, pTo))
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
		}
		if s := u.lastStep(); s != "45" {
			t.Errorf("upstream step %q, want 45", s)
		}
		frames, step := previewFrames(t, rec)
		if step != 45_000 || len(frames) != 1 || len(frames[0]) == 0 {
			t.Fatalf("frames %v at %d", frames, step)
		}
		for _, ts := range frames[0] {
			if ts%45_000 != 0 {
				t.Errorf("timestamp %d is not a multiple of 45 000", ts)
			}
		}
	})
	t.Run("planStepMs 1500", func(t *testing.T) {
		u := newPreviewUpstream(t)
		h := previewGateway(u, pulsusdb.Options{})
		rec := postJSON(h, previewRoute, previewBody(promDraft("up", "1m", `,"planStepMs":1500`), pFrom, pTo))
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
		}
		if s := u.lastStep(); s != "1.5" {
			t.Errorf("upstream step %q, want 1.5", s)
		}
		frames, step := previewFrames(t, rec)
		if step != 1_500 || len(frames) != 1 || len(frames[0]) < 2 {
			t.Fatalf("frames %v at %d", frames, step)
		}
		for i := 1; i < len(frames[0]); i++ {
			if d := frames[0][i] - frames[0][i-1]; d != 1_500 {
				t.Errorf("timestamps %v are not 1 500 apart", frames[0])
			}
		}
	})
	t.Run("logql 1500ms", func(t *testing.T) {
		u := newPreviewUpstream(t)
		h := previewGateway(u, pulsusdb.Options{})
		d := `{"kind":"threshold","queries":[{"ref":"A","lang":"logql","text":"sum(count_over_time({app=\"x\"}[1m]))","planStepMs":1500}],"condition":{"ref":"A"},"interval":"1m"}`
		rec := postJSON(h, previewRoute, previewBody(d, pFrom, pTo))
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
		}
		if s := u.lastStep(); s != "1500ms" {
			t.Errorf("upstream step %q, want 1500ms", s)
		}
		if !strings.Contains(rec.Body.String(), `"language":"logql"`) {
			t.Errorf("planned is not LogQL: %s", rec.Body.String())
		}
	})
	t.Run("titleless 200", func(t *testing.T) {
		u := newPreviewUpstream(t)
		rec := postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute, previewBody(promDraft("up", "1m", ""), pFrom, pTo))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"window":{"from":1767225600000,"to":1767229200000}`) {
			t.Errorf("titleless draft: %d %s", rec.Code, rec.Body.String())
		}
	})
	refusals := []struct {
		name, body    string
		status        int
		code, pointer string
		key           string
	}{
		{"interval 10s", previewBody(promDraft("up", "10s", ""), pFrom, pTo), 400, "invalid", "/draft/interval", "rule.interval.min"},
		{"title member", previewBody(`{"title":"x","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"ref":"A"},"interval":"1m"}`, pFrom, pTo),
			400, "invalid", "/draft/title", "rule.json.unknownKey"},
		{"from > to", previewBody(promDraft("up", "1m", ""), pTo, pFrom), 400, "invalid", "/to", "field.range"},
		{"to > maxTimeMs", previewBody(promDraft("up", "1m", ""), pFrom, maxTimeMs+1), 400, "invalid", "/to", "field.range"},
		{"from 1.5", `{"draft":` + promDraft("up", "1m", "") + `,"from":1.5,"to":1767229200000}`, 400, "invalid", "/from", "field.type"},
		{"extra key", `{"draft":` + promDraft("up", "1m", "") + `,"from":1,"to":2,"x":1}`, 400, "invalid", "/x", "field.unknown"},
		{"12 000 steps", previewBody(promDraft("up", "1m", ""), 0, 12_000*60_000), 400, "invalid", "/from", "range.too_long"},
		{"logql end past maxLogTimeMs", previewBody(`{"kind":"threshold","queries":[{"ref":"A","lang":"logql","text":"sum(count_over_time({app=\"x\"}[1m]))"}],"condition":{"ref":"A"},"interval":"1m"}`,
			maxLogTimeMs-3_600_000, maxLogTimeMs-1), 400, "invalid", "/to", "field.range"},
	}
	for _, c := range refusals {
		t.Run(c.name, func(t *testing.T) {
			u := newPreviewUpstream(t)
			rec := postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute, c.body)
			wantError(t, c.name, rec, c.status, c.code, c.pointer, c.key)
			if n := u.total(); n != 0 {
				t.Errorf("%s: %d PulsusDB calls, want 0", c.name, n)
			}
		})
	}
	t.Run("restricted scope", func(t *testing.T) {
		prev := dataScope
		dataScope = func() core.DataScope {
			return core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"env": {"staging"}}})
		}
		defer func() { dataScope = prev }()
		u := newPreviewUpstream(t)
		rec := postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute, previewBody(promDraft("http_requests_total", "1m", ""), pFrom, pTo))
		wantError(t, "restricted scope", rec, http.StatusForbidden, "scope_denied", "-", "")
		if m, r := u.count("/metadata"), u.count("/query_range"); m != 0 || r != 0 {
			t.Errorf("restricted scope: %d metadata and %d range calls, want 0", m, r)
		}
	})
	t.Run("257 KiB", func(t *testing.T) {
		u := newPreviewUpstream(t)
		pad := strings.Repeat(" ", 257<<10)
		rec := postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute, previewBody(promDraft("up", "1m", ""), pFrom, pTo)+pad)
		if rec.Code != http.StatusRequestEntityTooLarge || u.total() != 0 {
			t.Errorf("257 KiB: %d with %d calls, want 413 and 0", rec.Code, u.total())
		}
	})
	t.Run("streams", func(t *testing.T) {
		u := newPreviewUpstream(t)
		d := `{"kind":"threshold","queries":[{"ref":"A","lang":"logql","text":"{app=\"x\"}"}],"condition":{"ref":"A"},"interval":"1m"}`
		rec := postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute, previewBody(d, pFrom, pTo))
		wantError(t, "streams", rec, http.StatusBadRequest, "invalid", "/draft/queries/0/text", "rule.preview.notMetric")
	})
	t.Run("unknown tenant", func(t *testing.T) {
		u := newPreviewUpstream(t)
		d := `{"kind":"threshold","tenant":"other","queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"ref":"A"},"interval":"1m"}`
		rec := postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute, previewBody(d, pFrom, pTo))
		wantError(t, "unknown tenant", rec, http.StatusBadRequest, "invalid", "/draft/tenant", "rule.tenant.unknown")
	})
	t.Run("admission", func(t *testing.T) {
		u := newPreviewUpstream(t)
		h := previewGateway(u, pulsusdb.Options{TenantConcurrency: 1})
		done := make(chan struct{})
		go func() {
			defer close(done)
			postJSON(h, previewRoute, previewBody(promDraft("hang", "1m", ""), pFrom, pTo))
		}()
		deadline := time.Now().Add(5 * time.Second)
		for u.count("/query_range") < 1 {
			if time.Now().After(deadline) {
				t.Fatal("the first preview never reached the upstream")
			}
			time.Sleep(5 * time.Millisecond)
		}
		rec := postJSON(h, previewRoute, previewBody(promDraft("up", "1m", ""), pFrom, pTo))
		close(u.release)
		<-done
		if rec.Code != http.StatusTooManyRequests {
			t.Errorf("second preview: %d %s, want 429", rec.Code, rec.Body.String())
		}
	})
	t.Run("admission with cold metric types", func(t *testing.T) {
		u := newPreviewUpstream(t)
		h := previewGateway(u, pulsusdb.Options{TenantConcurrency: 1})
		done := make(chan struct{})
		go func() {
			defer close(done)
			// Not a bare selector: planned without the metric types; it holds the one slot.
			postJSON(h, previewRoute, previewBody(promDraft("sum(rate(hang_total[5m]))", "1m", ""), pFrom, pTo))
		}()
		deadline := time.Now().Add(5 * time.Second)
		for u.count("/query_range") < 1 {
			if time.Now().After(deadline) {
				t.Fatal("the first preview never reached the upstream")
			}
			time.Sleep(5 * time.Millisecond)
		}
		// A bare selector: its plan reads the metric types first, and the cache is cold.
		rec := postJSON(h, previewRoute, previewBody(promDraft("up", "1m", ""), pFrom, pTo))
		close(u.release)
		<-done
		if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") == "" {
			t.Errorf("cold types preview: %d %s (Retry-After %q), want 429 with Retry-After", rec.Code,
				rec.Body.String(), rec.Header().Get("Retry-After"))
		}
		if n := u.count("/metadata"); n != 0 {
			t.Errorf("%d metadata calls reached the upstream, want 0 (refused before sending)", n)
		}
	})
}

// preview pre-checks (#528 §3.6 step 3): the step and grid refusals come before planning, so a
// cold type cache reads nothing.
func TestRulePreviewPreChecks(t *testing.T) {
	cases := []struct {
		name, interval string
		from, to       int64
		pointer, key   string
	}{
		{"11 521 steps", "30s", 0, 4 * 86_400_000, "/from", "range.too_long"},
		{"8 d step", "192h", 0, 30 * 86_400_000, "/draft/interval", "rule.preview.stepTooLarge"},
	}
	for _, c := range cases {
		u := newPreviewUpstream(t)
		rec := postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute, previewBody(promDraft("up", c.interval, ""), c.from, c.to))
		wantError(t, c.name, rec, http.StatusBadRequest, "invalid", c.pointer, c.key)
		if m, r := u.count("/metadata"), u.count("/query_range"); m != 0 || r != 0 {
			t.Errorf("%s: %d metadata and %d range calls, want 0", c.name, m, r)
		}
	}
	u := newPreviewUpstream(t)
	rec := postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute, previewBody(promDraft("up", "168h", ""), 0, 30*86_400_000))
	if rec.Code != http.StatusOK || u.lastStep() != "604800" {
		t.Errorf("7 d step: %d %s, step %q; want 200 at 604800", rec.Code, rec.Body.String(), u.lastStep())
	}
	// A planStepMs over 7 d is refused at its own pointer.
	u = newPreviewUpstream(t)
	rec = postJSON(previewGateway(u, pulsusdb.Options{}), previewRoute,
		previewBody(promDraft("up", "1m", `,"planStepMs":604800001`), 0, 30*86_400_000))
	wantError(t, "planStepMs over 7 d", rec, http.StatusBadRequest, "invalid", "/draft/queries/0/planStepMs", "rule.preview.stepTooLarge")
}
