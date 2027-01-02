package otlplogs

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

func sender(t *testing.T, url string) *Sender {
	t.Helper()
	s, err := New(Options{URL: url, Tenant: "main", Database: "db", Credentials: "writer:hunter2:x", Service: "made-up"})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// unit:otlp-logs (ENT-019): a request byte for byte, made by another encoder: one attribute of the resource, and of each line its time, INFO and its text.
func TestOTLPLogs(t *testing.T) {
	const golden = "0a560a1b0a190a0c736572766963652e6e616d6512090a076d6164652d75701237121c09006aeb02b610f51810091a04494e464f2a090a077b2261223a317d121709e86deb02b610f51810091a04494e464f2a040a02c3a9"
	at := time.Unix(0, 1798362000123456000)
	two := []Record{{at, `{"a":1}`}, {at.Add(time.Microsecond), "é"}}
	var body []byte
	var head http.Header
	src := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ = io.ReadAll(r.Body)
		head = r.Header
		if r.URL.Path != "/base/v1/logs" {
			w.WriteHeader(http.StatusNotFound)
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
	}))
	defer src.Close()
	if err := sender(t, src.URL+"/base").Send(context.Background(), two); err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(body); got != golden {
		t.Errorf("sent\n%s, want\n%s", got, golden)
	}
	if u, p, _ := (&http.Request{Header: head}).BasicAuth(); u != "writer" || p != "hunter2:x" || head.Get("X-Scope-OrgID") != "main" || head.Get("X-Pulsus-Database") != "db" ||
		head.Get("Content-Type") != "application/x-protobuf" || head.Values("X-Pulsus-Async") != nil {
		t.Errorf("headers %v", head)
	}
}

func TestOTLPLogsAnswers(t *testing.T) {
	var a pulsusfake.LogsAnswer
	src := &pulsusfake.Logs{Answer: func(int, []pulsusfake.LogLine) pulsusfake.LogsAnswer { return a }}
	srv := httptest.NewServer(src)
	defer srv.Close()
	s := sender(t, srv.URL)
	rs := []Record{{time.Now(), "a"}, {time.Now(), "b"}, {time.Now(), "c"}}
	for _, c := range []struct {
		a    pulsusfake.LogsAnswer
		want error
		says string
	}{
		{pulsusfake.LogsAnswer{}, nil, ""},
		{pulsusfake.LogsAnswer{Rejected: 2}, Partly{Rejected: 2}, "2 lines"},
		{pulsusfake.LogsAnswer{Rejected: 3}, Refused{Status: 200}, "none of the lines"}, // nothing was stored, so nothing can double
		{pulsusfake.LogsAnswer{Status: 400}, Refused{Status: 400}, "400"},
		{pulsusfake.LogsAnswer{Status: 413}, Refused{Status: 413}, "413"},
		{pulsusfake.LogsAnswer{Status: 422}, Refused{Status: 422}, "422"},
		{pulsusfake.LogsAnswer{Status: 429, RetryAfter: "7"}, Unavailable{Status: 429, RetryAfter: 7 * time.Second}, "429"},
		{pulsusfake.LogsAnswer{Status: 503, RetryAfter: "99999999999999999999"}, Unavailable{Status: 503}, "503"},
		{pulsusfake.LogsAnswer{Status: 500, RetryAfter: "-3"}, Unavailable{Status: 500}, "500"},
		{pulsusfake.LogsAnswer{Status: 307}, Misconfigured{Status: 307}, "307"},
		{pulsusfake.LogsAnswer{Status: 401}, Misconfigured{Status: 401}, "401"},
		{pulsusfake.LogsAnswer{Status: 403}, Misconfigured{Status: 403}, "403"},
		{pulsusfake.LogsAnswer{Status: 404}, Misconfigured{Status: 404}, "404"},
		{pulsusfake.LogsAnswer{Status: 405}, Misconfigured{Status: 405}, "405"},
		{pulsusfake.LogsAnswer{Status: 415}, Misconfigured{Status: 415}, "415"},
	} {
		a = c.a
		err := s.Send(context.Background(), rs)
		if !errors.Is(err, c.want) || err != nil && (!strings.Contains(err.Error(), c.says) || strings.Contains(err.Error(), "127.0.0.1")) {
			t.Errorf("%+v: %#v, %v; want %#v", c.a, err, err, c.want)
		}
	}
	a = pulsusfake.LogsAnswer{Status: 503, RetryAfter: time.Now().Add(time.Hour).UTC().Format(http.TimeFormat)}
	var away Unavailable
	if err := s.Send(context.Background(), rs); !errors.As(err, &away) || away.RetryAfter < 59*time.Minute || away.RetryAfter > time.Hour {
		t.Errorf("until a time: %#v", err)
	}
	a = pulsusfake.LogsAnswer{Hang: true}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := s.Send(ctx, rs); !errors.As(err, &away) || away.Status != 0 || !strings.Contains(err.Error(), "in time") {
		t.Errorf("no answer: %#v", err)
	}
	if n := len(src.Lines()); n != 3+1 {
		t.Errorf("%d lines were kept", n)
	}
	srv.Close()
	if err := s.Send(context.Background(), rs); !errors.As(err, &away) || away.Status != 0 || strings.Contains(err.Error(), "127.0.0.1") || err.Error() == "" {
		t.Errorf("nobody there: %#v", err)
	}
	// Only a whole answer of the kind that was asked for says that the lines were taken.
	for what, c := range map[string]struct {
		kind, length, body string
		status             int
		want               error
	}{
		"as the source answers":  {"application/x-protobuf", "2", "\n\x00", 200, nil},
		"nothing, and says so":   {"application/x-protobuf; charset=x", "0", "", 200, nil},
		"nothing, and no length": {"application/x-protobuf", "", "", 200, Misconfigured{Status: 200}},
		"no kind":                {"", "2", "\n\x00", 200, Misconfigured{Status: 200}},
		"JSON":                   {"application/json", "21", `{"partialSuccess":{}}`, 200, Misconfigured{Status: 200}},
		"an empty page":          {"text/html", "0", "", 200, Misconfigured{Status: 200}},
		"a word":                 {"text/plain", "2", "hi", 200, Misconfigured{Status: 200}},
		"204":                    {"application/x-protobuf", "", "", 204, Misconfigured{Status: 204}},
		"a page of that kind":    {"application/x-protobuf", "3", "<p>", 200, Misconfigured{Status: 200}},
		"202":                    {"application/x-protobuf", "0", "", 202, Misconfigured{Status: 202}},
		"cut":                    {"application/x-protobuf", "9", "\n\x00", 200, Unavailable{}},
		"without an end":         {"application/x-protobuf", "", strings.Repeat("\n\x00", 40_000), 200, Unavailable{}},
	} {
		one := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header()["Content-Type"] = nil
			if c.kind != "" {
				w.Header().Set("Content-Type", c.kind)
			}
			if c.length != "" {
				w.Header().Set("Content-Length", c.length)
			}
			w.WriteHeader(c.status)
			_, _ = io.WriteString(w, c.body)
			_ = http.NewResponseController(w).Flush()
		}))
		err := sender(t, one.URL).Send(context.Background(), rs)
		one.Close()
		if errors.As(c.want, &away) {
			if !errors.As(err, &away) || strings.Contains(err.Error(), "127.0.0.1") {
				t.Errorf("%s: %#v", what, err)
			}
		} else if !errors.Is(err, c.want) {
			t.Errorf("%s: %#v, want %#v", what, err, c.want)
		}
	}
	// Nor is the page of a proxy.
	page := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "<html>Sign in</html>") }))
	defer page.Close()
	if err := sender(t, page.URL).Send(context.Background(), rs); !errors.Is(err, Misconfigured{Status: 200}) {
		t.Errorf("a page: %#v", err)
	}
}
