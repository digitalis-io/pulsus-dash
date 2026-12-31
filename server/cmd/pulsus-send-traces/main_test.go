package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

// receiver takes OTLP over HTTP and answers what answer says.
type receiver struct {
	mu     sync.Mutex
	heads  []http.Header
	steps  []step
	trace  map[string]int
	answer func(n int, w http.ResponseWriter)
}

type step struct {
	Trace string `json:"traceId"`
	ID    string `json:"spanId"`
	Start string `json:"startTimeUnixNano"`
	place string
}

func (r *receiver) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.heads = append(r.heads, q.Header.Clone())
	if r.answer != nil {
		r.answer(len(r.heads), w)
		return
	}
	if q.Method != http.MethodPost || q.URL.Path != "/v1/traces" || q.Header.Get("Content-Type") != "application/json" {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	b, _ := io.ReadAll(q.Body)
	r.take(b)
	_, _ = io.WriteString(w, `{}`)
}

func (r *receiver) take(b []byte) {
	var body struct {
		ResourceSpans []struct {
			Resource struct {
				Attributes []struct {
					Key   string
					Value map[string]any
				}
			}
			ScopeSpans []struct{ Spans []step }
		}
	}
	if err := json.Unmarshal(b, &body); err != nil {
		panic(err)
	}
	if r.trace == nil {
		r.trace = map[string]int{}
	}
	for _, rs := range body.ResourceSpans {
		place := ""
		for _, a := range rs.Resource.Attributes {
			if a.Key == "service.name" || a.Key == "hall" {
				place, _ = a.Value["stringValue"].(string)
			}
		}
		for _, ss := range rs.ScopeSpans {
			for _, s := range ss.Spans {
				s.place = place
				r.steps = append(r.steps, s)
				r.trace[s.Trace]++
			}
		}
	}
}

func start(t *testing.T, r *receiver) string {
	t.Helper()
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return srv.URL
}

func call(t *testing.T, env []string, args ...string) (int, string, string) {
	t.Helper()
	var out, bad bytes.Buffer
	code := run(context.Background(), args, env, &out, &bad)
	return code, out.String(), bad.String()
}

func TestNamedTraces(t *testing.T) {
	r := &receiver{}
	file := filepath.Join(t.TempDir(), "who")
	if err := os.WriteFile(file, []byte("writer:s3cret-word\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, out, bad := call(t, []string{"PULSUS_SEND_CREDENTIALS_FILE=" + file, "PULSUS_SEND_TENANT=team-a", "PULSUS_SEND_DATABASE=db_b"},
		"--to", start(t, r)+"/", "--trace", "typical, broken,other,quick", "--steps-per-second", "5000")
	if code != 0 || len(r.trace) != 4 {
		t.Fatalf("code %d, %d traces\n%s%s", code, len(r.trace), out, bad)
	}
	user, password, ok := (&http.Request{Header: r.heads[0]}).BasicAuth()
	if !ok || user != "writer" || password != "s3cret-word" || r.heads[0].Get("X-Scope-OrgID") != "team-a" || r.heads[0].Get("X-Pulsus-Database") != "db_b" {
		t.Errorf("headers %v", r.heads[0])
	}
	for _, s := range r.steps {
		if !strings.HasPrefix(s.place, "made-up-") {
			t.Fatalf("a step of %q", s.place)
		}
	}
	for id := range r.trace {
		if !strings.Contains(out, id) {
			t.Errorf("the id %s isn't told", id)
		}
	}
	for _, private := range []string{"s3cret", "writer", "team-a", "db_b", "127.0.0.1", file} {
		if strings.Contains(out+bad, private) {
			t.Errorf("%q is told:\n%s%s", private, out, bad)
		}
	}
}

func TestToken(t *testing.T) {
	r := &receiver{}
	code, _, bad := call(t, []string{"PULSUS_SEND_TOKEN=abc"}, "--to", start(t, r), "--trace", "quick")
	if code != 0 || r.heads[0].Get("Authorization") != "Bearer abc" {
		t.Errorf("code %d %s, headers %v", code, bad, r.heads)
	}
}

// The project's fake takes the route from a transcript.
func TestAgainstFake(t *testing.T) {
	f := pulsusfake.New([]pulsusfake.Transcript{{Name: "otlp", Match: pulsusfake.Match{Method: http.MethodPost, Paths: []string{"/v1/traces"}},
		Response: pulsusfake.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"}, Body: json.RawMessage(`{}`)}}}, pulsusfake.Options{})
	srv := httptest.NewServer(f)
	defer srv.Close()
	if code, out, bad := call(t, nil, "--to", srv.URL, "--trace", "typical"); code != 0 || !strings.Contains(out, "1 traces, 66 steps") {
		t.Fatalf("code %d\n%s%s", code, out, bad)
	}
	if got := f.Requests(); len(got) != 1 || got[0].Transcript != "otlp" {
		t.Errorf("requests %+v", got)
	}
}

func TestCommandLine(t *testing.T) {
	const to = "http://localhost:1"
	for _, c := range []struct {
		name, want string
		env, args  []string
	}{
		{"no address", "--to is needed", nil, []string{"--for", "1m"}},
		{"no address, dry", "--to is needed", nil, []string{"--for", "1m", "--dry-run"}},
		{"no scheme", "http or https", nil, []string{"--to", "localhost:3100", "--for", "1m"}},
		{"credentials in it", "no credentials", nil, []string{"--to", "http://u:hunter2@localhost", "--for", "1m"}},
		{"a query", "no query", nil, []string{"--to", to + "?token=hunter2", "--for", "1m"}},
		{"no time", "--for is needed", nil, []string{"--to", to}},
		{"too long", "at most 168h", nil, []string{"--to", to, "--for", "169h"}},
		{"too fast", "from 1 to 5000", nil, []string{"--to", to, "--for", "1m", "--steps-per-second", "5001"}},
		{"too much", "from 1 to 2000000", nil, []string{"--to", to, "--for", "1m", "--max-steps", "2000001"}},
		{"no mark", `"plain" can't be sent`, nil, []string{"--to", to, "--trace", "typical,plain"}},
		{"too large", `"over" can't be sent`, nil, []string{"--to", to, "--trace", "over"}},
		{"a word", "no other words", nil, []string{"--to", to, "--for", "1m", "hunter2"}},
		{"a token as option", "isn't understood", nil, []string{"--to", to, "--token", "hunter2"}},
		{"both", "both set", []string{"PULSUS_SEND_TOKEN=hunter2", "PULSUS_SEND_CREDENTIALS=u:hunter2"}, []string{"--to", to, "--for", "1m"}},
		{"value and file", "both set", []string{"PULSUS_SEND_TOKEN=hunter2", "PULSUS_SEND_TOKEN_FILE=/x"}, []string{"--to", to, "--for", "1m"}},
		{"no such file", "can't be read", []string{"PULSUS_SEND_TOKEN_FILE=/nowhere"}, []string{"--to", to, "--for", "1m"}},
		{"no password", "user:password", []string{"PULSUS_SEND_CREDENTIALS=hunter2"}, []string{"--to", to, "--for", "1m"}},
		{"odd tenant", "PULSUS_SEND_TENANT may", []string{"PULSUS_SEND_TENANT=hunter2 x"}, []string{"--to", to, "--for", "1m"}},
	} {
		code, out, bad := call(t, c.env, c.args...)
		if code != 2 || !strings.Contains(bad, c.want) || strings.Contains(out+bad, "hunter2") {
			t.Errorf("%s: code %d, want 2 and %q:\n%s%s", c.name, code, c.want, out, bad)
		}
	}
}

func TestDryRun(t *testing.T) {
	r := &receiver{}
	begun := time.Now()
	code, out, bad := call(t, nil, "--to", start(t, r), "--for", "1h", "--dry-run")
	if code != 0 || len(r.heads) != 0 || !strings.Contains(out, "would send 361 traces") || time.Since(begun) > 30*time.Second {
		t.Errorf("code %d, %d requests after %v:\n%s%s", code, len(r.heads), time.Since(begun), out, bad)
	}
}

// Traces of the hundred thousand steps go in parts, no faster than asked, and never more than in all allowed.
func TestLargeByRate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		begun, most := time.Now(), 0
		r := &receiver{}
		s := &sender{c: config{names: []string{"wide"}, length: time.Hour, rate: 500, maxSteps: 100_000}, out: io.Discard, post: func(_ context.Context, b []byte) error {
			before := len(r.steps)
			r.take(b)
			most = max(most, len(r.steps)-before)
			if at := time.Since(begun); float64(len(r.steps)) > 500*(at.Seconds()+1) {
				t.Fatalf("%d steps after %v", len(r.steps), at)
			}
			return nil
		}}
		if err := s.run(t.Context()); err != nil {
			t.Fatal(err)
		}
		ids := map[string]bool{}
		for _, x := range r.steps {
			ids[x.ID] = true
		}
		if len(ids) != 100_000 || len(r.trace) != 1 || most > 500 || s.steps != 100_000 {
			t.Errorf("%d steps in %d traces, %d at once", len(ids), len(r.trace), most)
		}
		s = &sender{c: config{names: []string{"wide"}, length: time.Hour, rate: 500, maxSteps: 99_999}, out: io.Discard,
			post: func(context.Context, []byte) error { t.Fatal("a part of a trace that may not be sent"); return nil }}
		if err := s.run(t.Context()); err != nil || s.steps != 0 {
			t.Errorf("%d steps, %v", s.steps, err)
		}
	})
}

// A request every ten seconds, each once and when it is over, until the time that is given.
func TestWorldStopsByItself(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		begun := time.Now()
		r := &receiver{}
		s := &sender{c: config{length: 10 * time.Minute, rate: 500, maxSteps: 1e6}, out: io.Discard, post: func(_ context.Context, b []byte) error {
			r.take(b)
			return nil
		}}
		if err := s.run(t.Context()); err != nil {
			t.Fatal(err)
		}
		if n := len(r.trace); n < 60 || n > 61 || time.Since(begun) > 10*time.Minute+time.Second {
			t.Errorf("%d traces in %v", n, time.Since(begun))
		}
		s = &sender{c: config{length: 24 * time.Hour, rate: 500, maxSteps: 1000}, out: io.Discard, post: s.post}
		if err := s.run(t.Context()); err != nil || s.steps > 1000 || s.steps < 900 {
			t.Errorf("%d steps of 1000, %v", s.steps, err)
		}
	})
}

func TestSourceInTrouble(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		n := 0
		c := config{length: time.Hour, rate: 500, maxSteps: 1e6}
		// Away for a while: tried again, and what was missed is left out.
		s := &sender{c: c, out: io.Discard, post: func(context.Context, []byte) error {
			if n++; n > 2 && n < 9 {
				return errors.New("away")
			}
			return nil
		}}
		if err := s.run(t.Context()); err != nil || s.skipped < 2 || s.traces < 350 {
			t.Errorf("%v, %d left out, %d sent", err, s.skipped, s.traces)
		}
		// Away for good: it ends, and hasn't asked often.
		n = 0
		s = &sender{c: c, out: io.Discard, post: func(context.Context, []byte) error { n++; return errors.New("away") }}
		if err := s.run(t.Context()); err == nil || n != tries*givingUp {
			t.Errorf("%v after %d requests", err, n)
		}
		// A refusal isn't asked again.
		n = 0
		s = &sender{c: c, out: io.Discard, post: func(context.Context, []byte) error { n++; return refusal{"no"} }}
		if err := s.run(t.Context()); err == nil || n != 1 {
			t.Errorf("%v after %d requests", err, n)
		}
	})
}

func TestAnswers(t *testing.T) {
	for _, c := range []struct {
		name, body, want string
		status           int
		final            bool
	}{
		{"wrong user", "hunter2", "refuses with 401", 401, true},
		{"moved", "", "refuses with 307", 307, true},
		{"full", "", "answers 429", 429, false},
		{"broken", "hunter2", "answers 500", 500, false},
		{"some refused", `{"partialSuccess":{"rejectedSpans":"3","errorMessage":"hunter2"}}`, "refused 3 of its steps", 200, true},
		{"a warning", `{"partialSuccess":{"rejectedSpans":0,"errorMessage":"x"}}`, "", 200, false},
		{"queued", "", "", 202, false},
	} {
		r := &receiver{answer: func(_ int, w http.ResponseWriter) {
			w.Header().Set("Location", "http://localhost:1/elsewhere")
			w.WriteHeader(c.status)
			_, _ = io.WriteString(w, c.body)
		}}
		err := newPoster(start(t, r)+"/v1/traces", identity{credentials: "u:hunter2"})(t.Context(), []byte("{}"))
		var no refusal
		if (err == nil) != (c.want == "") || err != nil && (!strings.Contains(err.Error(), c.want) || strings.Contains(err.Error(), "hunter2") || errors.As(err, &no) != c.final) {
			t.Errorf("%s: %v", c.name, err)
		}
	}
	srv := httptest.NewServer(nil)
	srv.Close()
	if err := newPoster(srv.URL, identity{})(t.Context(), nil); err == nil || strings.Contains(err.Error(), "127.0.0.1") {
		t.Errorf("nobody there: %v", err)
	}
}

// Neither the made-up traces nor their sender are in the product.
func TestNotInTheProduct(t *testing.T) {
	out, err := exec.Command("go", "list", "-deps", "../pulsus-dash").Output()
	if err != nil {
		t.Fatal(err)
	}
	if s := string(out); strings.Contains(s, "pulsusfake") || strings.Contains(s, "send-traces") || !strings.Contains(s, "internal/gateway") {
		t.Error("the product holds made-up traces, or its packages can't be read")
	}
}
