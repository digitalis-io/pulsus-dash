package logs

import (
	"slices"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// itest:log-begin (T07-042): the selectors.
func TestStreams(t *testing.T) {
	env := []labelfilter.Filter{{Name: "env", Value: `p"1`}}
	for want, got := range map[string]string{
		`{app=~".+"}`:                              Streams(nil, Has("app"), NotIn("app")),
		`{app=~".+", app!="a|b", env="p\"1"}`:      Streams(env, Has("app"), NotIn("app", "a|b")),
		`{app=~".+", app!~"a\\|b|\\\x24c|\"d\\."}`: Streams(nil, Has("app"), NotIn("app", "a|b", "$c", `"d.`)),
		`{app=~"a|b", zone="", rack=~".*"}`:        Streams(nil, In("app", "a", "b"), In("zone", ""), Named("rack")),
	} {
		if got != want || len(Classify(got).Selectors) != 1 {
			t.Errorf("got  %s\nwant %s", got, want)
		}
	}
	text := `sum(rate({app="x=\"y", "k8s.ns"="a", env=~"$e"} |= "{no=\"1\"}" | z="1" [5m])) / count_over_time({app="x", host!="h`
	if got := LabelsUsed(text); !slices.Equal(got, []string{"app", "env", "host"}) {
		t.Error(got)
	}
}
