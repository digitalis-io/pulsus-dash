package policy

import (
	"encoding/hex"
	"maps"
	"slices"
	"testing"

	"github.com/google/uuid"
)

func mustCompile(t *testing.T, raw string) *Compiled {
	t.Helper()
	tr, fe := ParseTree([]byte(raw))
	if fe != nil {
		t.Fatalf("parse: %v", fe)
	}
	c, fe := Compile(tr, 1)
	if fe != nil {
		t.Fatalf("compile: %v", fe)
	}
	return c
}

// TestPolicyKeysGolden (§3.2, N5, N6): the route ids, group keys, group hashes and wire
// fingerprints are the checked-in vectors (computed independently of this package); reordering
// a route's matchers keeps its id, and a second sibling with the same set gets #1.
func TestPolicyKeysGolden(t *testing.T) {
	const (
		rootID = "rdc0048fadb2c0732"
		set0   = `{severity=~"crit|warn",team="a"}`
		id0    = "r1f8c85e344bf2db3" // {}/{severity=~"crit|warn",team="a"}
		id1    = "raa51a1eb7236bdd4" // the same set again: #1
		id2    = "r8517a9191ccc922b" // {}/{}
		id20   = "r43ba5f67c795b528" // {}/{}/{env!~"dev.*"}
	)
	if got := MatcherSet([]Matcher{{"team", "=", "a"}, {"severity", "=~", "crit|warn"}}); got != set0 {
		t.Errorf("MatcherSet = %s, want %s", got, set0)
	}
	if got := RouteID(`{}/` + set0); got != id0 {
		t.Errorf("RouteID = %s, want %s", got, id0)
	}
	tree := `{"groupBy":["alertname"],"routes":[
		{"name":"a","matchers":[{"name":"team","op":"=","value":"a"},{"name":"severity","op":"=~","value":"crit|warn"}],"receiver":"cp-a","groupBy":["alertname","team"]},
		{"name":"b","matchers":[{"name":"severity","op":"=~","value":"crit|warn"},{"name":"team","op":"=","value":"a"}]},
		{"name":"c","groupBy":["..."],"routes":[{"name":"c0","matchers":[{"name":"env","op":"!~","value":"dev.*"}],"groupBy":[]}]}]}`
	c := mustCompile(t, tree)
	for id, name := range map[string]string{rootID: "", id0: "a", id1: "b", id2: "c", id20: "c0"} {
		n, ok := c.Node(id)
		if !ok || n.Name != name || n.ID != id {
			t.Errorf("Node(%s) = %+v, %v; want name %q", id, n, ok, name)
		}
	}
	if c.Root().ID != rootID {
		t.Errorf("root id %s, want %s", c.Root().ID, rootID)
	}
	if n, _ := c.Node(id20); n == nil || len(n.Path) != 3 || n.Path[0] != rootID || n.Path[1] != id2 || n.Path[2] != id20 {
		t.Errorf("c0's path = %v", n)
	}
	// Reordered matchers keep the ids.
	re := mustCompile(t, `{"routes":[{"matchers":[{"name":"severity","op":"=~","value":"crit|warn"},{"name":"team","op":"=","value":"a"}]}]}`)
	if _, ok := re.Node(id0); !ok {
		t.Error("reordering the matchers changed the id")
	}
	labels := map[string]string{"alertname": "A", "team": "a", "severity": "crit", "env": "prod"}
	keys := []struct{ ref, key, hash string }{
		{"@default", `r1|@default|{alertname="A",team="a"}`, "ff4b0533eeac23ec163556b0b2556f09db3fd276e94b3f81ca1ecce7de5a41a4"},
		{"cp-a", `r1|cp-a|{alertname="A",team="a"}`, "e43ef7d8154afcd9325a303c99953f15ce56f893b93d398565427bd94305e307"},
	}
	for _, k := range keys {
		if got := GroupKey(k.ref, map[string]string{"alertname": "A", "team": "a"}); got != k.key {
			t.Errorf("GroupKey(%s) = %s, want %s", k.ref, got, k.key)
		}
		h := GroupHash(k.key)
		if got := hex.EncodeToString(h[:]); got != k.hash {
			t.Errorf("GroupHash(%s) = %s, want %s", k.key, got, k.hash)
		}
	}
	if got := GroupKey("cp-a", nil); got != `r1|cp-a|{}` {
		t.Errorf("empty group key %s", got)
	}
	tr := c.Route(labels)
	type m struct{ id, ref, key string }
	var got []m
	for _, x := range tr.Matches {
		got = append(got, m{x.Node.ID, x.Ref, x.GroupKey})
		if x.GroupHash != GroupHash(x.GroupKey) {
			t.Errorf("match %s: hash is not GroupHash(key)", x.Node.ID)
		}
	}
	// a matches (cp-a, by alertname and team) and stops its siblings; b and c are not reached.
	want := []m{{id0, "cp-a", `r1|cp-a|{alertname="A",team="a"}`}}
	if len(got) != len(want) || got[0] != want[0] {
		t.Errorf("matches %v, want %v", got, want)
	}
	// c groups by every label ("..."), c0 by none ([]); both on @default.
	other := map[string]string{"alertname": "A", "team": "z", "env": "prod"}
	tr = c.Route(other)
	if len(tr.Matches) != 1 || tr.Matches[0].Node.ID != id20 || tr.Matches[0].GroupKey != `r1|@default|{}` {
		t.Errorf("c0 match %+v", tr.Matches)
	}
	dev := map[string]string{"alertname": "A", "team": "z", "env": "dev1"}
	tr = c.Route(dev)
	if len(tr.Matches) != 1 || tr.Matches[0].Node.ID != id2 || !maps.Equal(tr.Matches[0].GroupLabels, dev) ||
		tr.Matches[0].GroupKey != `r1|@default|{alertname="A",env="dev1",team="z"}` {
		t.Errorf("c match %+v", tr.Matches)
	}
	if got := Fingerprint(uuid.MustParse("00112233-4455-6677-8899-aabbccddeeff"), [8]byte{1, 2, 3, 4, 5, 6, 7, 8}); got != "6dfe16d5718be5ea" {
		t.Errorf("Fingerprint = %s", got)
	}
}

// TestCompileOwnerRef (#703 §3.2): a node with an effective ownerOfOrigin places its groups under
// @owner:<its receiver reference> and keeps Ref as the configured receiver (the fallback); a child
// switching it off is placed under its plain reference. SplitRef inverts OwnerRef, and an owner
// incident key parses like any other.
func TestCompileOwnerRef(t *testing.T) {
	c := mustCompile(t, `{"receiver":"fallback","groupBy":["@incident"],"ownerOfOrigin":true,"routes":[
		{"matchers":[{"name":"team","op":"=","value":"a"}],"receiver":"cp-a"},
		{"matchers":[{"name":"team","op":"=","value":"b"}],"receiver":"cp-a","ownerOfOrigin":false}]}`)
	if !c.HasOwner() {
		t.Errorf("HasOwner() = false, want true")
	}
	for _, tc := range []struct {
		team, ref, nodeRef string
		owner              bool
	}{{"z", "@owner:fallback", "fallback", true}, {"a", "@owner:cp-a", "cp-a", true}, {"b", "cp-a", "cp-a", false}} {
		ms := c.Route(map[string]string{"team": tc.team}).Matches
		if len(ms) != 1 {
			t.Fatalf("team %s: %d matches", tc.team, len(ms))
		}
		m := ms[0]
		if m.Ref != tc.ref || m.Node.Ref != tc.nodeRef || m.Node.Owner != tc.owner || !m.Incident {
			t.Errorf("team %s: ref %q node %q owner %v incident %v, want %q %q %v true", tc.team, m.Ref, m.Node.Ref, m.Node.Owner, m.Incident,
				tc.ref, tc.nodeRef, tc.owner)
		}
	}
	for _, ref := range []string{"fallback", "cp-a", DefaultRef} {
		if base, owner := SplitRef(OwnerRef(ref)); base != ref || !owner {
			t.Errorf("SplitRef(OwnerRef(%q)) = %q %v", ref, base, owner)
		}
		if base, owner := SplitRef(ref); base != ref || owner {
			t.Errorf("SplitRef(%q) = %q %v, want the ref and false", ref, base, owner)
		}
	}
	if OwnerRef("cp-a") != "@owner:cp-a" {
		t.Errorf("OwnerRef(cp-a) = %q", OwnerRef("cp-a"))
	}
	inc := uuid.MustParse("6f1c4f3e-8c62-4f44-9d59-0a1b2c3d4e5f")
	key := IncidentKey(OwnerRef("cp-a"), inc)
	if key != "r1|@owner:cp-a|@incident="+inc.String() {
		t.Errorf("IncidentKey = %q", key)
	}
	if got, ok := ParseIncidentKey(key); !ok || got != inc {
		t.Errorf("ParseIncidentKey(%q) = %v %v", key, got, ok)
	}
	if got, ok := ParseRuleKey(RuleKey(OwnerRef("fallback"), inc)); !ok || got != inc {
		t.Errorf("ParseRuleKey(owner rule key) = %v %v", got, ok)
	}
	if mustCompile(t, `{"groupBy":["@incident"],"routes":[]}`).HasOwner() {
		t.Errorf("HasOwner() of a tree without ownerOfOrigin = true")
	}
}

// TestInhibitIDsGolden (#635 §3.1): an inhibition rule's id is "i" + 16 hex of SHA-256("ik1\x00" ‖
// source set ‖ "\x00" ‖ target set ‖ "\x00" ‖ sorted equal joined by ","), the checked-in vectors
// (computed independently of this package): reordering the matchers or equal keeps it, and a second
// rule with the same key gets #1.
func TestInhibitIDsGolden(t *testing.T) {
	const (
		r1   = "iad6cfe0206aa3e51" // {severity="critical"} \0 {severity="warning"} \0 cluster
		r1n1 = "ib304ad6e1eb100bf" // the same again: #1
		r5   = "i4252df684f2453c8" // {env="prod",severity="critical"} \0 {severity="warning"} \0 cluster,node
	)
	tree := `{"routes":[],"inhibitRules":[
		{"name":"one","sourceMatchers":[{"name":"severity","op":"=","value":"critical"}],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["cluster"]},
		{"name":"two","sourceMatchers":[{"name":"severity","op":"=","value":"critical"}],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["cluster"]},
		{"name":"five","sourceMatchers":[{"name":"severity","op":"=","value":"critical"},{"name":"env","op":"=","value":"prod"}],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["node","cluster"]}]}`
	for run := 0; run < 2; run++ {
		c := mustCompile(t, tree)
		got := c.InhibitIDs()
		if want := []string{r1, r1n1, r5}; !slices.Equal(got, want) {
			t.Fatalf("run %d: ids %v, want %v", run, got, want)
		}
	}
	if got := InhibitID(InhibitKey(InhibitRule{SourceMatchers: []Matcher{{"severity", "=", "critical"}},
		TargetMatchers: []Matcher{{"severity", "=", "warning"}}, Equal: []string{"cluster"}})); got != r1 {
		t.Errorf("InhibitID = %s, want %s", got, r1)
	}
}
