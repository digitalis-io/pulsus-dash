package prom

import (
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

func TestSelector(t *testing.T) {
	f := []labelfilter.Filter{{Name: "env.x", Value: `p"`}}
	for _, c := range []struct {
		ms      []Matcher
		filters []labelfilter.Filter
		present string
		want    string
	}{
		{nil, nil, "x", ``},
		{[]Matcher{{"x", "=", "a"}}, nil, "__name__", `{x="a"}`},
		{[]Matcher{{"x", "=~", `a\.b|"c"`}, {"y", "!=", "\n"}}, nil, "y", `{x=~"a\\.b|\"c\"",y!="\n"}`},
		{nil, f, "x", `{"env.x"="p\""}`},
		{[]Matcher{{"k8s-pod", "=", "a"}}, f, "x", `{"k8s-pod"="a","env.x"="p\""}`},
		// The language takes no selector that a series without any of its labels would match.
		{[]Matcher{{"x", "!=", "a"}, {"y", "=", ""}, {"z", "!~", "b"}, {"w", "=~", ".*"}}, nil, "__name__", `{x!="a",y="",z!~"b",w=~".*",__name__!=""}`},
		{[]Matcher{{"x", "!=", ""}}, nil, "y", `{x!=""}`},
	} {
		ms, e := ReadMatchers(c.ms, c.filters)
		if e != nil {
			t.Fatalf("%v: %+v", c.ms, e)
		}
		got := ms.Selector(c.present)
		if got != c.want {
			t.Errorf("%v: %s, want %s", c.ms, got, c.want)
		}
		if got != "" && parseSelector(got) != nil {
			t.Errorf("%s doesn't parse", got)
		}
	}
}

func TestCheckMatchers(t *testing.T) {
	ok := Matcher{"x", "=", "a"}
	for name, c := range map[string]struct {
		ms []Matcher
		at string
	}{
		"51":           {make([]Matcher, 51), "/matchers field.range"},
		"no label":     {[]Matcher{ok, {"", "=", "a"}}, "/matchers/1/label field.range"},
		"long label":   {[]Matcher{{strings.Repeat("a", 257), "=", "a"}}, "/matchers/0/label field.range"},
		"bad label":    {[]Matcher{{"a\xff", "=", "a"}}, "/matchers/0/label field.range"},
		"op":           {[]Matcher{{"a", "==", "a"}}, "/matchers/0/op field.range"},
		"long value":   {[]Matcher{{"a", "!=", strings.Repeat("a", 257)}}, "/matchers/0/value field.range"},
		"long pattern": {[]Matcher{{"a", "=~", strings.Repeat("a", 4097)}}, "/matchers/0/value field.range"},
		"bad pattern":  {[]Matcher{ok, ok, {"a", "=~", "a("}}, "/matchers/2/value query.invalid"},
		"dear":         {[]Matcher{ok, {"a", "=~", strings.Repeat("a{999}", 21)}}, "/matchers/1/value field.range"},
		"dear, nested": {[]Matcher{{"a", "=~", strings.Repeat("((a{9}b){90}|c)", 25)}}, "/matchers/0/value field.range"},
		"dear classes": {[]Matcher{{"a", "=~", strings.Repeat(`\pL`, 1300)}}, "/matchers/0/value field.range"},
		"all together": {[]Matcher{{"a", "=~", strings.Repeat("a", 4096)}, {"a", "=~", strings.Repeat("a", 4096)}, {"a", "=~", strings.Repeat("a", 4096)}, {"a", "=~", strings.Repeat("a", 4096)}}, "/matchers field.range"},
	} {
		_, e := ReadMatchers(c.ms, nil)
		if e == nil || len(e.Fields) != 1 || e.Fields[0].Pointer+" "+e.Fields[0].MessageKey != c.at {
			t.Errorf("%s: %+v", name, e)
		}
	}
	if _, e := ReadMatchers([]Matcher{{"a", "=~", strings.Repeat("a|", 2000)}}, nil); e != nil {
		t.Errorf("many values: %+v", e)
	}
}

func TestContainsPattern(t *testing.T) {
	if got := ContainsPattern(`a.b|"`); got != `(?i).*a\.b\|".*` {
		t.Error(got)
	}
}

func TestMatchersOfOthers(t *testing.T) {
	ms, _ := ReadMatchers([]Matcher{{"x", "=", "a"}, {"y", "!=", "b"}}, []labelfilter.Filter{{Name: "x", Value: "f"}})
	other := ms.Without("x")
	if got := other.Selector("x", Matcher{"z", "=", "c"}); got != `{y!="b",x="f",z="c"}` {
		t.Error(got)
	}
	if ms.Without("z") != ms || other.Key() == ms.Key() || ms.Selector("x") != `{x="a",y!="b",x="f"}` {
		t.Error("they aren't as they were")
	}
	none, _ := ReadMatchers(nil, nil)
	if got := none.Selector("x", Matcher{"x", "=", "c"}); got != `{x="c"}` {
		t.Error(got)
	}
}
