package policy

import (
	"encoding/json"
	"testing"
)

// compileRaw compiles a policy's JSON at version.
func compileRaw(t *testing.T, raw string, version int64) *Compiled {
	t.Helper()
	tr, fe := ParseTree(json.RawMessage(raw))
	if fe != nil {
		t.Fatalf("parse: %v", fe)
	}
	c, fe := Compile(tr, version)
	if fe != nil {
		t.Fatalf("compile: %v", fe)
	}
	return c
}

// TestRouteCountsMatchUsedBy (#763 §3.1): the list's count of a contact point is the number of
// routes used-by lists for it: explicit and inherited references, @default through the default
// point, an owner-of-origin route's reference, over the routed version and the head (a route in
// both counts once); an unused point has 0.
func TestRouteCountsMatchUsedBy(t *testing.T) {
	routed := compileRaw(t, `{"routes":[
		{"name":"a","matchers":[{"name":"team","op":"=","value":"a"}],"receiver":"cp-x","routes":[
			{"name":"a1","matchers":[{"name":"sev","op":"=","value":"page"}]}]},
		{"name":"own","matchers":[{"name":"team","op":"=","value":"o"}],"groupBy":["@incident"],"ownerOfOrigin":true},
		{"name":"b","matchers":[{"name":"team","op":"=","value":"b"}],"receiver":"cp-y"}]}`, 1)
	head := compileRaw(t, `{"receiver":"cp-y","routes":[
		{"name":"a","matchers":[{"name":"team","op":"=","value":"a"}],"receiver":"cp-x"},
		{"name":"own","matchers":[{"name":"team","op":"=","value":"o"}],"receiver":"cp-x","groupBy":["@incident"],"ownerOfOrigin":true}]}`, 2)
	points := []PointRef{{UID: "cp-d", IsDefault: true}, {UID: "cp-x"}, {UID: "cp-y"}, {UID: "cp-unused"}}
	for _, versions := range [][]UsedVersion{{{Version: 1, Comp: routed}}, {{Version: 1, Comp: routed}, {Version: 2, Comp: head}}} {
		got := RouteCounts(versions, points)
		for _, p := range points {
			want := len(UsedByOf(UsedByInput{ContactPoint: p.UID, IsDefault: p.IsDefault, Versions: versions}).Routes)
			n, ok := got[p.UID]
			if !ok || n != want {
				t.Errorf("%d versions: %s: %d routes (present %v), used-by lists %d", len(versions), p.UID, n, ok, want)
			}
			if (p.UID == "cp-unused") != (want == 0) {
				t.Errorf("%d versions: the fixture gives %s %d routes", len(versions), p.UID, want)
			}
		}
	}
}
