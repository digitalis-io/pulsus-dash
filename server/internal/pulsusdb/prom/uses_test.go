package prom

import (
	"slices"
	"strings"
	"testing"
)

// The metrics and labels a board's query names, also where a variable stands for a part of it.
func TestUses(t *testing.T) {
	for text, want := range map[string]string{
		`a_total`: "a_total |",
		`sum by (y, z) (rate(a_total{x="1"}[$__rate_interval]))`: "a_total | x y z",
		`{__name__="a.b", x!=""}`:                                "a.b | x",
		`{__name__=~"a|b"}`:                                      "|",
		`a / on (p) group_left (q) b`:                            "a b | p",
		`sum without (w) (a) / ignoring (i) b`:                   "a b |",
		`topk($n, sum by ($l, y) (rate(a{x=~"$v"}[$w])))`:        "a | x y",
		`rate(${m}_total{x="1"}[${w}m])`:                         "| x",
		`$m{x="1"} > $limit`:                                     "| x",
		`max_over_time((a / b)[$__range:1m])`:                    "a b |",
		`label_values(a{x="1"}, y)`:                              "a | x y",
		`label_values(y)`:                                        "| y",
		`label_values($m, y)`:                                    "| y",
		`label_values(__name__)`:                                 "|",
		`sum(`:                                                   "|",
		`a + a{x="2"} + a{x="1"}`:                                "a | x",
		`a{` + strings.Repeat(`x="$v1$v2$v3$v4",`, 3) + `} * $n + sum by ($v5) (b)`: "a b | x",
	} {
		m, l := Uses(text)
		slices.Sort(m)
		slices.Sort(l)
		if got := strings.TrimSpace(strings.Join(m, " ") + " | " + strings.Join(l, " ")); got != strings.TrimSpace(want) {
			t.Errorf("%s: %q, want %q", text, got, want)
		}
	}
}
