package labelfilter

import (
	"strings"
	"testing"
)

func TestCheck(t *testing.T) {
	many := make([]Filter, MaxFilters+1)
	for i := range many {
		many[i] = Filter{Name: "a", Value: "v"}
	}
	cases := []struct {
		name string
		fs   []Filter
		want *Problem
	}{
		{"none", nil, nil},
		{"ok", []Filter{{"env", "prod"}, {"service.name", "a\"b"}, {"_x9", strings.Repeat("é", MaxValueRunes)}}, nil},
		{"too many", many, &Problem{"/filters", "field.range", "filters must have at most 20 entries"}},
		{"empty name", []Filter{{"env", "prod"}, {"", "v"}}, &Problem{"/filters/1/name", "field.pattern", "a filter name must match ^[A-Za-z_][A-Za-z0-9_.]{0,99}$"}},
		{"digit first", []Filter{{"9a", "v"}}, &Problem{"/filters/0/name", "field.pattern", "a filter name must match ^[A-Za-z_][A-Za-z0-9_.]{0,99}$"}},
		{"dash", []Filter{{"a-b", "v"}}, &Problem{"/filters/0/name", "field.pattern", "a filter name must match ^[A-Za-z_][A-Za-z0-9_.]{0,99}$"}},
		{"long name", []Filter{{"a" + strings.Repeat("b", 100), "v"}}, &Problem{"/filters/0/name", "field.pattern", "a filter name must match ^[A-Za-z_][A-Za-z0-9_.]{0,99}$"}},
		{"empty value", []Filter{{"a", ""}}, &Problem{"/filters/0/value", "field.range", "a filter value must be 1 to 200 characters"}},
		{"long value", []Filter{{"a", strings.Repeat("x", MaxValueRunes+1)}}, &Problem{"/filters/0/value", "field.range", "a filter value must be 1 to 200 characters"}},
		{"bad utf-8", []Filter{{"a", "\xff"}}, &Problem{"/filters/0/value", "field.range", "a filter value must be UTF-8"}},
	}
	for _, c := range cases {
		got := Check(c.fs)
		if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
			t.Errorf("%s: Check = %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestDotted(t *testing.T) {
	if Dotted("env") || !Dotted("service.name") {
		t.Errorf("Dotted(env) = %v, Dotted(service.name) = %v", Dotted("env"), Dotted("service.name"))
	}
}
