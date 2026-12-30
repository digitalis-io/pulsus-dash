package logs

import (
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// unit:log-places (T07-035): the query.
func TestCountPlaces(t *testing.T) {
	const hour = 3_600_000
	names := []string{"a", "c.d", `q"u\o`, "x|y", "$__interval", "{b}", "ü\n"}
	got := CountPlaces("app", names, []labelfilter.Filter{{Name: "env", Value: `p"1`}, {Name: "k8s.ns", Value: "x"}}, hour)
	head, rest, _ := strings.Cut(got, `=~`)
	quoted, tail, _ := strings.Cut(rest, `,env=`)
	if head != "sum by (app, level, detected_level) (count_over_time({app" || tail != `"p\"1","k8s.ns"="x"} [1h]))` {
		t.Errorf("%s", got)
	}
	text, err := strconv.Unquote(quoted)
	if err != nil {
		t.Fatalf("%s: %v", quoted, err)
	}
	re := regexp.MustCompile("^(?:" + text + ")$")
	for _, n := range names {
		if !re.MatchString(n) {
			t.Errorf("%q isn't asked for", n)
		}
	}
	for _, n := range []string{"", "cxd", "x", "y", "b"} {
		if re.MatchString(n) {
			t.Errorf("%q is asked for", n)
		}
	}
	if c := Classify(got); len(c.Selectors) != 1 {
		t.Errorf("%d selectors", len(c.Selectors))
	}
	if got := CountPlaces("level", []string{"a"}, nil, 90_000); got != `sum by (level, detected_level) (count_over_time({level=~"a"} [90s]))` {
		t.Error(got)
	}
}

func TestPlacesFitTheQuery(t *testing.T) {
	names := make([]string, 1000)
	for i := range names {
		names[i] = strings.Repeat(".", 256)
	}
	n := FitPlaces(names)
	if n < 1 || n == len(names) || len(CountPlaces("app", names[:n], nil, 1000)) > MaxSentBytes {
		t.Errorf("%d names", n)
	}
	if FitPlaces([]string{strings.Repeat(".", MaxSentBytes)}) != 1 || FitPlaces([]string{"a", "b"}) != 2 || FitPlaces(nil) != 0 {
		t.Error("few names")
	}
	if ValidLabel(`a) or (b`) || ValidLabel("") || !ValidLabel("service_name") {
		t.Error("labels")
	}
}
