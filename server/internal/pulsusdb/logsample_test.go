package pulsusdb

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// sampleBody is a categorised streams answer with one line per entry of lines, and the given labels,
// metadata and parsed fields.
func sampleBody(labels, meta, parsed map[string]string, lines ...string) string {
	if meta == nil {
		meta = map[string]string{}
	}
	if parsed == nil {
		parsed = map[string]string{}
	}
	values := []any{}
	for i, l := range lines {
		values = append(values, []any{fmt.Sprint(1_000_000_000 + i), l, map[string]any{"structuredMetadata": meta, "parsed": parsed}})
	}
	r, _ := json.Marshal([]any{map[string]any{"stream": labels, "values": values}})
	return `{"status":"success","data":{"resultType":"streams","result":` + string(r) + `}}`
}

func sampleOf(t *testing.T, body string, mod func(*SampleQuery), secret string) (*LogSample, []seen, error) {
	t.Helper()
	u := newUpstream(t, answer(200, body))
	b := testBinding(u.URL)
	o := Options{}
	if secret != "" {
		b.CredentialsRef = "ref"
		o.Secrets = func(string) (string, error) { return "reader:" + secret, nil }
	}
	q := SampleQuery{Query: `{app="x"}`, LoNs: 1, HiNs: 2_000_000_000, Limit: 100, MaxBodyBytes: 1 << 20}
	if mod != nil {
		mod(&q)
	}
	s, err := New(o).LogSample(context.Background(), rcFor(b), q)
	return s, u.requests(), err
}

func TestLogSampleFields(t *testing.T) {
	line := func(name string, p FieldParser, value string, path ...string) LogField {
		return LogField{Name: name, Source: SourceLine, Parser: p, Path: path, Value: value}
	}
	app := LogField{Name: "app", Source: SourceLabel, Value: "x"}
	for _, c := range []struct {
		name, line   string
		meta, parsed map[string]string
		want         []LogField
	}{
		{name: "json, nested, odd names", line: `{"status":502,"http":{"user-agent":"a b","ok":true},"tags":[1,{"a":2}],"none":null,"empty":"","9x":1.50}`,
			want: []LogField{app, line("status", ParserJSON, "502", "status"), line("http_user_agent", ParserJSON, "a b", "http", "user-agent"),
				line("http_ok", ParserJSON, "true", "http", "ok"), line("_9x", ParserJSON, "1.50", "9x")}},
		{name: "a label's name and a repeated one", line: `{"app":"y","a":1,"a":2}`,
			want: []LogField{app, line("app_extracted", ParserJSON, "y", "app"), line("a", ParserJSON, "1", "a")}},
		{name: "broken json", line: `{"a":1,"b":`, want: []LogField{app}},
		{name: "json with text after it", line: `{"a":1} x`, want: []LogField{app}},
		{name: "logfmt", line: `level=error msg="can't \"reach\" it" http.status=502 empty= done`,
			want: []LogField{app, line("level", ParserLogfmt, "error", "level"), line("msg", ParserLogfmt, `can't "reach" it`, "msg"),
				line("http_status", ParserLogfmt, "502", "http.status")}},
		{name: "prose with an equals sign", line: `the limit of calls was reached with n=5`, want: []LogField{app}},
		{name: "an address", line: `GET /a?x=1 200`, want: []LogField{app}},
		{name: "a quote that isn't closed", line: `a=1 b="x`, want: []LogField{app, line("a", ParserLogfmt, "1", "a")}},
		{name: "metadata, and what the query extracts", line: `{"level":"warn","status":1,"more":2}`,
			meta: map[string]string{"detected_level": "warn"}, parsed: map[string]string{"status": "1", "__error__": "no"},
			want: []LogField{app, {Name: "detected_level", Source: SourceMetadata, Value: "warn"}, {Name: "status", Source: SourceQuery, Value: "1"},
				line("level", ParserJSON, "warn", "level"), line("more", ParserJSON, "2", "more")}},
	} {
		s, _, err := sampleOf(t, sampleBody(map[string]string{"app": "x"}, c.meta, c.parsed, c.line), nil, "")
		if err != nil || len(s.Lines) != 1 {
			t.Errorf("%s: %v %v", c.name, s, err)
			continue
		}
		if !reflect.DeepEqual(s.Lines[0].Fields, c.want) {
			t.Errorf("%s:\n got %+v\nwant %+v", c.name, s.Lines[0].Fields, c.want)
		}
	}
}

// What escapes hide from the redaction of the line is redacted once they are undone.
func TestLogSampleRedactsValues(t *testing.T) {
	const secret = "horse/battery/42-staple"
	for _, l := range []string{`{"url":"horse\/battery\/42-staple"}`, `url="\x68orse/battery/42-staple"`} {
		s, _, err := sampleOf(t, sampleBody(map[string]string{"app": "x"}, nil, nil, l), nil, secret)
		if err != nil {
			t.Fatal(err)
		}
		if f := s.Lines[0].Fields; len(f) != 2 || f[1].Value != redactedText {
			t.Errorf("%s: %+v", l, f)
		}
	}
}

func TestLogSampleBounds(t *testing.T) {
	many := map[string]int{}
	for i := range 500 {
		many[fmt.Sprintf("f%03d", i)] = i + 1
	}
	b, _ := json.Marshal(many)
	s, reqs, err := sampleOf(t, sampleBody(map[string]string{"app": "x"}, nil, nil, string(b)), nil, "")
	if err != nil || len(s.Lines[0].Fields) != 1+maxLineFields {
		t.Errorf("fields of one line: %v %v", len(s.Lines[0].Fields), err)
	}
	if f := reqs[0].Form; len(reqs) != 1 || f.Get("limit") != "100" || f.Get("direction") != "backward" || f.Get("query") != `{app="x"}` ||
		f.Get("start") != "0000000000000000001" || f.Get("end") != "0000000002000000000" {
		t.Errorf("requests %+v", reqs)
	}
	deep := strings.Repeat(`{"a":`, 200) + "1" + strings.Repeat("}", 200)
	if s, _, err = sampleOf(t, sampleBody(map[string]string{"app": "x"}, nil, nil, deep), nil, ""); err != nil || len(s.Lines[0].Fields) != 1 || !s.Lines[0].Partial {
		t.Errorf("a deep line: %v %v", s, err)
	}
	if _, _, err = sampleOf(t, sampleBody(map[string]string{"app": "x"}, nil, nil, strings.Repeat("x", 5000)), func(q *SampleQuery) { q.MaxBodyBytes = 1000 }, ""); !IsBodyCap(err) {
		t.Errorf("a large answer: %v", err)
	}
	if _, reqs, err = sampleOf(t, "", func(q *SampleQuery) { q.Limit = MaxLogLimit + 1 }, ""); err == nil || len(reqs) != 0 {
		t.Errorf("a limit out of range: %v, %d requests", err, len(reqs))
	}
	metric := `{"status":"success","data":{"resultType":"matrix","result":[]}}`
	if _, _, err = sampleOf(t, metric, nil, ""); err == nil {
		t.Error("a metric answer is no sample")
	}
}
