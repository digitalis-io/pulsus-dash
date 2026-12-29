package logs

import (
	"strings"
	"testing"
	"time"
)

func planOf(t *testing.T, q string) Planned {
	t.Helper()
	p, err := Plan(Inputs{Query: q, Kind: KindRange, StepMs: 60_000, RangeMs: 3_600_000})
	if err != nil {
		t.Fatalf("%s: %v", q, err)
	}
	return p
}

func TestLineQuery(t *testing.T) {
	for q, want := range map[string]bool{
		`{app="x"}`: true,
		` {app="x"} |= "a[b" | json a="b[0]" | (status>=500 or path=~"/a.*") | addr=ip("10.0.0.0/8")`: true,
		"{app=\"x\"} | line_format `{{.a}} [x]`":                                                      true,
		`rate({app="x"}[5m])`:                                                                         false,
		`{app="x"}[5m]`:                                                                               false,
		`{app="x"}[5m])) or sum(count_over_time({b="y"}`:                                              false,
		`{app="x"} | json)) + vector(1`:                                                               false,
		`{app="x"`:                                                                                    false,
		`vector(1)`:                                                                                   false,
		`{app="x"} or {app="y"}`:                                                                      false,
		`{app="x"} |= "a" [5m] offset 1h`:                                                             false,
		`sum by (a) (count_over_time({app="x"} | json [1m]))`:                                         false,
	} {
		if got := LineQuery(planOf(t, q)); got != want {
			t.Errorf("%s: %v", q, got)
		}
	}
}

func TestFieldQueries(t *testing.T) {
	if got := CountLines(planOf(t, `{app="x"}`), 900_000); got != `sum(count_over_time({app="x"} [15m]))` {
		t.Error(got)
	}
	if got := CountLines(planOf(t, `{app="x"} | json`), 1500); got != `sum(count_over_time({app="x"} | json | drop __error__, __error_details__ | keep pulsus_dash_field [1500ms]))` {
		t.Error(got)
	}
	for _, c := range []struct {
		q    string
		f    FieldRef
		want string
	}{
		{`{app="x"}`, FieldRef{Name: "detected_level"},
			`topk(51, sum by (detected_level) (count_over_time({app="x"} | detected_level!="" | keep detected_level [1h])))`},
		{`{app="x"} | json`, FieldRef{Name: "status"},
			`topk(51, sum by (status) (count_over_time({app="x"} | json | drop __error__, __error_details__ | status!="" | keep status [1h])))`},
		{`{app="x"}`, FieldRef{Name: "http_a_b", Parser: "json", Path: []string{"http", `a-"b`}},
			`topk(51, sum by (pulsus_dash_field) (count_over_time({app="x"} | json pulsus_dash_field="[\"http\"][\"a-\\\"b\"]" | __error__="" | pulsus_dash_field!="" | keep pulsus_dash_field [1h])))`},
		{`{app="x"}`, FieldRef{Name: "level_extracted", Parser: "logfmt", Path: []string{"level"}},
			`topk(51, sum by (pulsus_dash_field) (count_over_time({app="x"} | logfmt pulsus_dash_field="level" | __error__="" | pulsus_dash_field!="" | keep pulsus_dash_field [1h])))`},
		{`{app="x"} | json`, FieldRef{Name: "level", Parser: "logfmt", Path: []string{"level"}},
			`topk(51, sum by (pulsus_dash_field) (count_over_time({app="x"} | json | drop __error__, __error_details__ | logfmt pulsus_dash_field="level" | __error__="" | pulsus_dash_field!="" | keep pulsus_dash_field [1h])))`},
		{`{app="x"}`, FieldRef{Name: "a.b"}, ""},
		{`{app="x"}`, FieldRef{Name: "a_b", Parser: "logfmt", Path: []string{"a.b"}}, ""},
		{`{app="x"}`, FieldRef{Name: "a", Parser: "json"}, ""},
	} {
		if got, ok := CountValues(planOf(t, c.q), c.f, 51, 3_600_000); got != c.want || ok != (c.want != "") {
			t.Errorf("%+v:\n got %s\nwant %s", c.f, got, c.want)
		}
	}
}

// The text is up to 64 KiB of the caller's, read before anything bounds the work.
func TestLineQueryIsReadOnce(t *testing.T) {
	p := Planned{Query: `{app="x"} ` + strings.Repeat("(", 60_000)}
	p.Class = Classify(p.Query)
	start := time.Now()
	for range 20 {
		LineQuery(p)
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("20 times took %s", d)
	}
}
