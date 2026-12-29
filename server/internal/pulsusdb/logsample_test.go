package pulsusdb

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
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
				line("http_ok", ParserJSON, "true", "http", "ok"), line("_9x", ParserJSON, "1.5", "9x")}},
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

// What the database's json and logfmt stages gave for these texts, asked once each (2026-12-29): a value that is listed must be the
// one a query finds.
func TestLogSampleValuesAreTheDatabases(t *testing.T) {
	const none = "-" // the stage finds nothing
	for _, c := range []struct{ line, want string }{
		{`{"n":1.50}`, "n=1.5"}, {`{"n":1.0}`, "n=1.0"}, {`{"n":123456.0}`, "n=123456.0"}, {`{"n":-1.50}`, "n=-1.5"},
		{`{"n":1e3}`, "n=1000.0"}, {`{"n":1.0E+2}`, "n=100.0"}, {`{"n":2.50e-3}`, "n=0.0025"}, {`{"n":123456789.125e5}`, "n=12345678912500.0"},
		{`{"n":0}`, "n=0"}, {`{"n":-0}`, "n=-0.0"}, {`{"n":-0.0}`, "n=-0.0"}, {`{"n":0e5}`, "n=0.0"}, {`{"n":1e-400}`, "n=0.0"}, {`{"n":-1e-400}`, "n=-0.0"},
		{`{"n":9007199254740993}`, "n=9007199254740993"}, {`{"n":-9223372036854775808}`, "n=-9223372036854775808"},
		{`{"n":-9223372036854775809}`, "n=-9.223372036854776e+18"}, {`{"n":18446744073709551615}`, "n=18446744073709551615"},
		{`{"n":18446744073709551616}`, "n=1.8446744073709552e+19"}, {`{"n":100000000000000000000000}`, "n=1e+23"},
		{`{"n":1e15}`, "n=1000000000000000.0"}, {`{"n":1e16}`, "n=1e+16"}, {`{"n":12345678901234567.5}`, "n=1.2345678901234568e+16"},
		{`{"n":0.00001}`, "n=0.00001"}, {`{"n":0.000001}`, "n=1e-6"}, {`{"n":1e-7}`, "n=1e-7"}, {`{"n":5e-324}`, "n=5e-324"},
		{`{"n":1.23456789012345678}`, "n=1.2345678901234567"}, {`{"n":1.7976931348623157e308}`, "n=1.7976931348623157e+308"},
		// One bad value, and the line has no fields at all.
		{`{"x":1,"n":1e400}`, none}, {`{"x":1,"n":01}`, none}, {`{"x":1,"n":"\ud800"}`, none}, {`{"x":1,"\udc00":1}`, none},
		{"{\"x\":1,\"n\":\"a\tb\"}", none}, {`{"x":"\ud83d\ude00"}`, "x=\U0001F600"}, {`{"x":"\\ud800"}`, `x=\ud800`},
		{`{"a":{"1b":{"c-d":1.50}}}`, "a_1b_c_d=1.5"}, {`{"a-b":1,"a.b":2,"":3,"\u65e5":4}`, "a_b=1 _=4"},
		// The first of a name counts, even without a value; null, lists and empty objects are none.
		{`{"d":"","d":"x","e":1}`, "e=1"}, {`{"d":null,"d":"x"}`, "d=x"}, {`{"d":[1],"d":"x"}`, "d=x"}, {`{"d":{"a":1},"d":{"b":2}}`, "d_a=1 d_b=2"},

		{`n=1.50 m=1e3 z=-0`, "n=1.50 m=1e3 z=-0"}, {`a=1 a=2`, "a=1"}, {`d= d=5`, "d=5"}, {`d="" d=5`, "d=5"}, {`a=1, b=2`, "a=1, b=2"},
		{`a="x=y" b=2`, "a=x=y b=2"},
		// A pair that isn't one is left out, and the next is read.
		{`a=b=c e=1`, "e=1"}, {`b=1,c=2 e=1`, "e=1"}, {`a==1 b=2`, "b=2"}, {`a=x= b=2`, "b=2"}, {`a="b"c=1 e=2`, "e=2"},
		{`a="p"="q" b=2`, "b=2"}, {`a=b"c d=1`, "d=1"}, {`a"b=1 c=2`, "c=2"}, {`="x" b=1`, "b=1"},
		{`a="\q" b=1 c="\x41" d="\101" e="\a" f=1`, "b=1 f=1"}, {`a="\/" b="\'" c="\u00e9" d="\ud83d\ude00"`, `a=/ b=' c=\u00e9 d=\U0001F600`},
		// A name that isn't listed still takes the place of a later one.
		{`1a=3 _1a=4 b=2`, "b=2"},
	} {
		want := strings.NewReplacer(`\u00e9`, "\u00e9", `\U0001F600`, "\U0001F600").Replace(c.want)
		s, _, err := sampleOf(t, sampleBody(map[string]string{"app": "x"}, nil, nil, c.line), nil, "")
		if err != nil {
			t.Fatal(err)
		}
		got := none
		for i, f := range s.Lines[0].Fields[1:] {
			if i == 0 {
				got = f.Name + "=" + f.Value
			} else {
				got += " " + f.Name + "=" + f.Value
			}
		}
		if got != want {
			t.Errorf("%s: %q, want %q", c.line, got, want)
		}
	}
}

// What escapes hide from the redaction of the line is redacted once they are undone.
func TestLogSampleRedactsValues(t *testing.T) {
	const secret = "horse/battery/42-staple"
	for _, l := range []string{`{"url":"horse\/battery\/42-staple"}`, `url="\u0068orse/battery/42-staple"`} {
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

// The upstream refuses a grid of more than 11,000 steps, also for lines, which have none.
func TestLogSampleStepFitsTheRange(t *testing.T) {
	const day = int64(24 * time.Hour)
	for _, days := range []int64{1, 8, 31} {
		_, reqs, err := sampleOf(t, sampleBody(map[string]string{"app": "x"}, nil, nil, "a"), func(q *SampleQuery) { q.HiNs = days * day }, "")
		if err != nil {
			t.Fatal(err)
		}
		step, err := time.ParseDuration(reqs[0].Form.Get("step"))
		if err != nil {
			t.Fatal(err)
		}
		if n := days * day / int64(step); n > 11_000 {
			t.Errorf("%d days: %d steps of %s", days, n, step)
		}
	}
}
