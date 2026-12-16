package policy

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
)

// importPoints are the live contact points of the import tests: two named "ops".
var importPoints = []Point{{UID: "cp-a", Name: "A team"}, {UID: "cp-d", Name: "Default", Default: true},
	{UID: "ops-1", Name: "ops"}, {UID: "ops-2", Name: "ops"}}

func mustImport(t *testing.T, name, doc string) Imported {
	t.Helper()
	im, err := ImportYAML([]byte(doc), importPoints)
	if err != nil {
		t.Fatalf("%s: %v %+v", name, err, err)
	}
	return im
}

func jsonOf(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// childMatchers is the first child route's matchers.
func childMatchers(t *testing.T, name string, im Imported) []Matcher {
	t.Helper()
	if len(im.Tree.Routes) == 0 {
		t.Fatalf("%s: no child route in %s", name, jsonOf(im.Tree))
	}
	return im.Tree.Routes[0].Matchers
}

// TestImportConvert (#635 §5.1 M1–M15): a route block converts to the tree as §3.5 says: the
// matcher forms, groupBy and the timings as written, the root's unset defaults, the receivers by
// uid or unique name, the inhibition rules; the unsupported and malformed refused with pointers
// and lines; the other top-level keys ignored.
func TestImportConvert(t *testing.T) {
	root := "route:\n  receiver: cp-a\n  group_by: [alertname]\n  routes:\n"
	// M1, M2, M3: the matcher forms.
	im := mustImport(t, "M1", root+"    - matchers: ['a=\"b\"', 'c=~\"x|y\"', \"d!=e\"]\n")
	if got, want := childMatchers(t, "M1", im), []Matcher{{"a", "=", "b"}, {"c", "=~", "x|y"}, {"d", "!=", "e"}}; !slices.Equal(got, want) {
		t.Errorf("M1: %v, want %v", got, want)
	}
	im = mustImport(t, "M2", root+"    - matchers: ['{a=\"q\\\"r\"}']\n")
	if got, want := childMatchers(t, "M2", im), []Matcher{{"a", "=", `q"r`}}; !slices.Equal(got, want) {
		t.Errorf("M2: %v, want %v", got, want)
	}
	im = mustImport(t, "M3", root+"    - match: {z: 1, a: 2}\n      match_re: {m: \".*\"}\n")
	if got, want := childMatchers(t, "M3", im), []Matcher{{"a", "=", "2"}, {"z", "=", "1"}, {"m", "=~", ".*"}}; !slices.Equal(got, want) {
		t.Errorf("M3: %v, want %v", got, want)
	}
	// M4: group_by ['...'].
	im = mustImport(t, "M4", "route:\n  group_by: ['...']\n")
	if im.Tree.GroupBy == nil || !slices.Equal(*im.Tree.GroupBy, []string{"..."}) {
		t.Errorf("M4: groupBy %v", jsonOf(im.Tree.GroupBy))
	}
	// M5: a root without group_by or timings: groupBy [], the timings unset (10s/5m/4h).
	im = mustImport(t, "M5", "route:\n  receiver: cp-a\n")
	if im.Tree.GroupBy == nil || len(*im.Tree.GroupBy) != 0 || im.Tree.GroupWait != nil || im.Tree.GroupInterval != nil || im.Tree.RepeatInterval != nil {
		t.Errorf("M5: %s", jsonOf(im.Tree))
	}
	if c, fe := Compile(im.Tree, 1); fe != nil || c.Root().Timing != DefaultTiming {
		t.Errorf("M5: compile %v, timing %+v", fe, c)
	}
	// M6: a timing as written.
	im = mustImport(t, "M6", "route:\n  group_wait: 1m30s\n")
	if im.Tree.GroupWait == nil || *im.Tree.GroupWait != "1m30s" {
		t.Errorf("M6: groupWait %v", jsonOf(im.Tree.GroupWait))
	}
	// M7: time intervals are unsupported.
	fields := func(name, doc string) []ImportField {
		t.Helper()
		_, err := ImportYAML([]byte(doc), importPoints)
		var ie *ImportError
		if !errors.As(err, &ie) {
			t.Fatalf("%s: %v, want an ImportError", name, err)
		}
		return ie.Fields
	}
	if got := fields("M7", root+"    - matchers: ['a=b']\n      mute_time_intervals: [w]\n"); len(got) != 1 ||
		got[0].Pointer != "/routes/0/mute_time_intervals" || got[0].Code != CodeImportUnsupported || got[0].Line != 6 {
		t.Errorf("M7: %+v", got)
	}
	// M8, M9: an alias, a duplicate key: 400 with the line.
	for _, c := range []struct{ name, doc string }{
		{"M8", "route:\n  receiver: &x cp-a\n  routes:\n    - receiver: *x\n"},
		{"M9", "route:\n  receiver: cp-a\n  receiver: cp-a\n"},
	} {
		_, err := ImportYAML([]byte(c.doc), importPoints)
		var ye *YAMLError
		if !errors.As(err, &ye) || ye.Line < 2 {
			t.Errorf("%s: %v, want a YAMLError with its line", c.name, err)
		}
	}
	// M10: a bare block is the same tree as route:.
	bare := mustImport(t, "M10", "receiver: cp-a\ngroup_by: [team]\nroutes:\n  - matchers: ['team=\"a\"']\n")
	wrapped := mustImport(t, "M10", "route:\n  receiver: cp-a\n  group_by: [team]\n  routes:\n    - matchers: ['team=\"a\"']\n")
	if jsonOf(bare.Tree) != jsonOf(wrapped.Tree) {
		t.Errorf("M10: bare %s, wrapped %s", jsonOf(bare.Tree), jsonOf(wrapped.Tree))
	}
	// M11: the other top-level keys are ignored, sorted.
	im = mustImport(t, "M11", "receivers:\n  - name: cp-a\nglobal: {}\nroute:\n  receiver: cp-a\n")
	if !slices.Equal(im.Ignored, []string{"global", "receivers"}) {
		t.Errorf("M11: ignored %v", im.Ignored)
	}
	// M12, M13: an unknown and an ambiguous receiver.
	if got := fields("M12", root+"    - matchers: ['a=b']\n    - matchers: ['a=c']\n      receiver: nope\n"); len(got) != 1 ||
		got[0].Pointer != "/routes/1/receiver" || got[0].Code != CodeImportReceiverUnknown {
		t.Errorf("M12: %+v", got)
	}
	if got := fields("M13", root+"    - matchers: ['a=b']\n      receiver: ops\n"); len(got) != 1 ||
		got[0].Pointer != "/routes/0/receiver" || got[0].Code != CodeImportReceiverAmbiguous {
		t.Errorf("M13: %+v", got)
	}
	// M14: the root receiver naming the default is nil; a child's by name is the uid.
	im = mustImport(t, "M14", "route:\n  receiver: Default\n  routes:\n    - matchers: ['a=b']\n      receiver: A team\n")
	if im.Tree.Receiver != nil || im.Tree.Routes[0].Receiver == nil || *im.Tree.Routes[0].Receiver != "cp-a" {
		t.Errorf("M14: %s", jsonOf(im.Tree))
	}
	// M15: the legacy inhibition form.
	im = mustImport(t, "M15", "route:\n  receiver: cp-a\ninhibit_rules:\n  - source_match: {s: c}\n    equal: [x]\n")
	want := []InhibitRule{{SourceMatchers: []Matcher{{"s", "=", "c"}}, TargetMatchers: []Matcher{}, Equal: []string{"x"}}}
	if jsonOf(im.Tree.InhibitRules) != jsonOf(want) {
		t.Errorf("M15: %s, want %s", jsonOf(im.Tree.InhibitRules), jsonOf(want))
	}
}
