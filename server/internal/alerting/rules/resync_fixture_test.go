package rules

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"reflect"
	"testing"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var updateResync = flag.Bool("update", false, "write drift and after of the re-sync cases")

const resyncFixture = "../../../../wire/fixtures/json/alert-resync.json"

type (
	resyncQuery struct {
		Ref          string `json:"ref,omitempty"`
		Lang         string `json:"lang"`
		Text         string `json:"text"`
		DataInterval string `json:"dataInterval,omitempty"`
		ScrapeMs     *int64 `json:"scrapeMs,omitempty"`
	}
	resyncRef struct {
		Ref   string       `json:"ref"`
		Rule  *resyncQuery `json:"rule,omitempty"`
		Panel *resyncQuery `json:"panel,omitempty"`
		Same  bool         `json:"same"`
	}
	resyncVar struct {
		Name  string  `json:"name"`
		All   *string `json:"all,omitempty"`
		Typed bool    `json:"typed,omitempty"`
	}
	resyncCase struct {
		Name string `json:"name"`
		Rule struct {
			Queries []resyncQuery       `json:"queries"`
			Vars    map[string][]string `json:"vars,omitempty"`
			VarAll  map[string]string   `json:"varAll,omitempty"`
			FanOut  *struct {
				Variable string `json:"variable"`
				Label    string `json:"label"`
			} `json:"fanOut,omitempty"`
			Condition string `json:"condition"` // the ref; for the readers of the cases
		} `json:"rule"`
		Refs      []string `json:"refs"`
		Variables []struct {
			Name   string  `json:"name"`
			All    *string `json:"all,omitempty"`
			Listed bool    `json:"listed,omitempty"`
			Typed  bool    `json:"typed,omitempty"`
		} `json:"variables"`
		Panel []resyncQuery `json:"panel"`
		// RefusedJSON and Notes are written by hand; Go doesn't make the notes, the client does.
		RefusedJSON []struct {
			Pointer    string `json:"pointer"`
			MessageKey string `json:"messageKey"`
		} `json:"refused"`
		Notes json.RawMessage `json:"notes,omitempty"`
		Drift struct {
			BoardVars []resyncVar `json:"boardVars,omitempty"`
			Refs      []resyncRef `json:"refs"`
		} `json:"drift"`
		After []resyncQuery `json:"after"`
	}
)

// unit:alert-resync-cases (ALR-096, T16 §4.17): what the drift answers, what a re-sync saves and what refuses
// it, over the cases that the client's Compare and the stub run too (resyncCases.test.ts), so that Compare
// refuses what the server refuses. -update writes drift and after; the refusals and notes are by hand.
func TestResyncFixture(t *testing.T) {
	raw, err := os.ReadFile(resyncFixture)
	if err != nil {
		t.Fatal(err)
	}
	var cases []resyncCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) < 40 {
		t.Fatalf("%d cases", len(cases))
	}
	for i := range cases {
		c := &cases[i]
		got := *c
		if err := runResyncCase(&got); err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if *updateResync {
			c.Drift, c.After = got.Drift, got.After
		}
		if !reflect.DeepEqual(got.RefusedJSON, c.RefusedJSON) && len(got.RefusedJSON)+len(c.RefusedJSON) > 0 {
			t.Errorf("%s: refused %v, want %v", c.Name, got.RefusedJSON, c.RefusedJSON)
		}
		if g, w := jsonOf(t, got.Drift), jsonOf(t, c.Drift); g != w {
			t.Errorf("%s: drift %s, want %s", c.Name, g, w)
		}
		if g, w := jsonOf(t, got.After), jsonOf(t, c.After); g != w {
			t.Errorf("%s: after %s, want %s", c.Name, g, w)
		}
	}
	if *updateResync {
		var b bytes.Buffer
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", " ")
		if err := enc.Encode(cases); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(resyncFixture, b.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// runResyncCase puts what Go makes of c in its drift, refused and after.
func runResyncCase(c *resyncCase) error {
	b := spec.Board{Title: "Checkout"}
	yes, no, sort := true, false, "none"
	for _, v := range c.Variables {
		x := spec.Variable{Name: v.Name, Label: v.Name, Kind: "custom", Values: []string{"a", "b"}, Multi: &no, IncludeAll: &no, Sort: &sort}
		listed := "listed"
		switch {
		case v.Listed:
			x.IncludeAll, x.AllMode = &yes, &listed
		case v.All != nil && *v.All == ".*":
			x.IncludeAll = &yes // the default
		case v.All != nil:
			x.IncludeAll, x.AllValue = &yes, v.All
		case v.Typed:
			x = spec.Variable{Name: v.Name, Label: v.Name, Kind: "text", Pattern: &yes}
		}
		b.Variables = append(b.Variables, x)
	}
	p := spec.Panel{ID: "p-1", Title: "p", Grid: spec.Grid{W: 12, H: 8}, Vis: spec.Vis{Kind: "line"}}
	for _, q := range c.Panel {
		x := spec.PanelQueryRef{Ref: q.Ref, Lang: q.Lang, Text: q.Text}
		if q.DataInterval != "" {
			x.DataInterval = &q.DataInterval
		}
		p.Queries = append(p.Queries, x)
	}
	if len(p.Queries) == 1 {
		p.Query, p.Queries = &spec.Query{Lang: p.Queries[0].Lang, Text: p.Queries[0].Text, DataInterval: p.Queries[0].DataInterval}, nil
	}
	b.Panels, b.Sections = []spec.Panel{p}, []spec.Section{}
	raw, err := json.Marshal(b)
	if err != nil {
		return err
	}
	lb := store.LinkBoard{Status: store.BoardLive, Version: 43, SchemaVersion: spec.BoardSchemaVersion, Spec: raw}
	view, err := linkstate.View(lb)
	if err != nil {
		return err
	}
	r := rulespec.Rule{Vars: c.Rule.Vars, VarAll: c.Rule.VarAll, Links: []rulespec.Link{{Board: "b-1", Panel: "p-1", Refs: c.Refs}}}
	for _, q := range c.Rule.Queries {
		r.Queries = append(r.Queries, rulespec.Query{Ref: q.Ref, Lang: q.Lang, Text: q.Text, ScrapeMs: q.ScrapeMs})
	}
	if f := c.Rule.FanOut; f != nil {
		r.FanOut = &rulespec.FanOut{Variable: f.Variable, Label: f.Label}
	}

	refs, err := driftRefs(r, view, r.Links[0])
	if err != nil {
		return err
	}
	c.Drift.BoardVars, c.Drift.Refs = nil, nil
	for _, v := range view.Variables() {
		c.Drift.BoardVars = append(c.Drift.BoardVars, resyncVar(v))
	}
	side := func(q *core.LinkQuery) *resyncQuery {
		if q == nil {
			return nil
		}
		return &resyncQuery{Lang: q.Lang, Text: q.Text, DataInterval: q.DataInterval, ScrapeMs: q.ScrapeMs}
	}
	for _, d := range refs {
		c.Drift.Refs = append(c.Drift.Refs, resyncRef{Ref: d.Ref, Rule: side(d.Rule), Panel: side(d.Panel), Same: d.Same})
	}

	next, refused, err := resyncedRule(r, 0, evaluated{board: view, lb: lb})
	if err != nil {
		return err
	}
	c.RefusedJSON, c.After = nil, nil
	for _, f := range refused {
		c.RefusedJSON = append(c.RefusedJSON, struct {
			Pointer    string `json:"pointer"`
			MessageKey string `json:"messageKey"`
		}{f.Pointer, f.MessageKey})
	}
	for _, q := range next.Queries {
		c.After = append(c.After, resyncQuery{Ref: q.Ref, Lang: q.Lang, Text: q.Text, ScrapeMs: q.ScrapeMs})
	}
	return nil
}

func jsonOf(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
