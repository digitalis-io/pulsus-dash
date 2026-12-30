package rules

import (
	"bytes"
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"testing"
)

// resyncCases is for a longer run with -update; the committed file has resyncRandom cases.
var resyncCases = flag.Int("resync-cases", resyncRandom, "the number of random re-sync cases that -update writes")

const (
	resyncRandomFile = "../../../../wire/fixtures/alert-resync-random/cases.json"
	resyncRandom     = 1200
	resyncSeed       = 883
)

// unit:alert-resync-random (T16 §4.17): small random rules, panels and board variables, with Go's drift,
// refusals and queries after the re-sync. The TypeScript side (resyncRandom.test.ts) must give the same in
// Compare and in the stub, and reads the queries on its own to check that no re-sync makes a rule silent and
// that Compare says what the rule doesn't watch.
func TestResyncRandom(t *testing.T) {
	n := resyncRandom
	if *updateResync {
		n = *resyncCases
	}
	cases := randomResyncs(t, n)
	var b bytes.Buffer
	for i, c := range cases {
		b.WriteString(map[bool]string{true: "[", false: ",\n"}[i == 0])
		b.WriteString(jsonOf(t, c))
	}
	b.WriteString("]\n")
	if *updateResync {
		if err := os.WriteFile(resyncRandomFile, b.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(resyncRandomFile)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(want, b.Bytes()) {
		t.Error("wire/fixtures/alert-resync-random/cases.json is not what this code gives: run with -update and read the diff")
	}
}

func randomResyncs(t *testing.T, n int) []resyncCase {
	t.Helper()
	r := rand.New(rand.NewPCG(resyncSeed, 0)) //nolint:gosec // a fixed seed, for the same cases each time
	out := make([]resyncCase, 0, n)
	for tries := 0; len(out) < n; tries++ {
		if tries > 50*n {
			t.Fatalf("only %d of %d cases after %d tries", len(out), n, tries)
		}
		c := randomResync(r)
		c.Name = fmt.Sprintf("r%d", len(out))
		if len(c.Panel) == 0 || runResyncCase(&c) != nil { // no such board, or no such link
			continue
		}
		out = append(out, c)
	}
	return out
}

func pick[T any](r *rand.Rand, xs ...T) T { return xs[r.IntN(len(xs))] }

func randomResync(r *rand.Rand) resyncCase {
	var c resyncCase
	c.Rule.Vars = map[string][]string{}
	switch pattern := pick(r, ".+", ".+", ".*", "a.*", "(?:a|b)", ""); pattern {
	case "":
		c.Rule.Vars["svc"] = pick(r, []string{"a"}, []string{"a", "b"})
	default:
		c.Rule.Vars["svc"], c.Rule.VarAll = []string{}, map[string]string{"svc": pattern}
	}
	if v := pick(r, "", "", "5m", "auto"); v != "" {
		c.Rule.Vars["res"] = []string{v}
	}
	v := c.Variables // an anonymous type
	add := func(name string, all *string, listed, typed bool) {
		v = append(v, struct {
			Name   string  `json:"name"`
			All    *string `json:"all,omitempty"`
			Listed bool    `json:"listed,omitempty"`
			Typed  bool    `json:"typed,omitempty"`
		}{name, all, listed, typed})
	}
	switch s := pick(r, "listed", "listed", ".+", ".*", "a.*", "b.*", "none", "typed", "removed"); s {
	case "listed":
		add("svc", nil, true, false)
	case "none":
		add("svc", nil, false, false)
	case "typed":
		add("svc", nil, false, true)
	case "removed":
	default:
		add("svc", &s, false, false)
	}
	add("res", nil, false, false)
	c.Variables = v

	all := []string{"A", "B", "C", "D"}
	refs := slices.Clone(all)
	r.Shuffle(4, func(i, j int) { refs[i], refs[j] = refs[j], refs[i] })
	refs = refs[:2+r.IntN(3)]
	slices.Sort(refs)
	data := func(ref string) resyncQuery {
		use := pick(r, "", `,svc=~"$svc"`, `,svc=~"$svc"`, `,svc!~"$svc"`, `,svc="$svc"`, `,svc=~"$svc:1"`, `,svc!~"$svc:1"`)
		return resyncQuery{Ref: ref, Lang: "promql", Text: fmt.Sprintf(`rate(m%d{x="1"%s}[$__rate_interval])`, r.IntN(9), use)}
	}
	expression := func(ref string, among []string) resyncQuery {
		others := slices.DeleteFunc(slices.Clone(among), func(x string) bool { return x == ref })
		r.Shuffle(len(others), func(i, j int) { others[i], others[j] = others[j], others[i] })
		named := others[:1+r.IntN(min(2, len(others)))]
		return resyncQuery{Ref: ref, Lang: "expression", Text: strings.Join(named, pick(r, " + ", " * ")) + pick(r, "", " * 2")}
	}
	query := func(ref string, among []string) resyncQuery {
		// C and D are mostly expressions of A and B; now and then of each other, which a save refuses.
		if ref > "B" && r.IntN(4) > 0 {
			if low := slices.DeleteFunc(slices.Clone(among), func(x string) bool { return x > "B" }); len(low) > 0 && r.IntN(6) > 0 {
				among = low
			}
			return expression(ref, among)
		}
		return data(ref)
	}
	for _, ref := range refs {
		q := query(ref, refs)
		if r.IntN(3) == 0 {
			ms := pick(r, int64(30_000), 60_000, 600_000)
			q.ScrapeMs = &ms
		}
		c.Rule.Queries = append(c.Rule.Queries, q)
	}
	c.Rule.Condition = refs[r.IntN(len(refs))]
	c.Refs = []string{c.Rule.Condition}
	if r.IntN(3) == 0 {
		c.Refs = []string{refs[r.IntN(len(refs))]}
	}
	// The panel is the rule's queries with some of them other, gone or added.
	panel := slices.DeleteFunc(all, func(x string) bool { return !slices.Contains(refs, x) && r.IntN(2) == 0 })
	for _, ref := range panel {
		q := resyncQuery{Ref: ref}
		if i := slices.Index(refs, ref); i >= 0 {
			q.Lang, q.Text = c.Rule.Queries[i].Lang, c.Rule.Queries[i].Text
		}
		if q.Text == "" || r.IntN(3) == 0 {
			q = query(ref, panel)
		}
		if q.Lang != langExpression {
			q.DataInterval = pick(r, "", "", "1m", "5m", "$res")
		}
		c.Panel = append(c.Panel, q)
	}
	return c
}
