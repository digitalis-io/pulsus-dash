package linkstate

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// unit:link-state (plan #579 §5, T16-032, Table 4.17a): Evaluate's first match wins.

// hashOf is the raw SHA-256 of the closure of refs over qs.
func hashOf(t *testing.T, qs []alertlinks.Query, refs ...string) []byte {
	t.Helper()
	h, err := alertlinks.QueryHash(qs, refs)
	if err != nil {
		t.Fatal(err)
	}
	b, err := hex.DecodeString(strings.TrimPrefix(h, "sha256:"))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// live is a live board at version v with the given top-level panels and sections.
func live(t *testing.T, v int64, panels []any, sections []any) Board {
	t.Helper()
	if sections == nil {
		sections = []any{}
	}
	raw, err := json.Marshal(map[string]any{"title": "b", "panels": panels, "sections": sections})
	if err != nil {
		t.Fatal(err)
	}
	b, err := View(store.LinkBoard{Status: store.BoardLive, Version: v, SchemaVersion: spec.BoardSchemaVersion, Spec: raw})
	var ve *spec.ValidationError
	if errors.As(err, &ve) {
		t.Fatalf("%s: %v", raw, ve.Fields)
	}
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func grid() map[string]int { return map[string]int{"x": 0, "y": 0, "w": 6, "h": 8} }

func onePanel(id, text string, extra map[string]any) map[string]any {
	p := map[string]any{"id": id, "title": "t", "grid": grid(), "query": map[string]any{"lang": "promql", "text": text},
		"vis": map[string]any{"kind": "line"}}
	for k, v := range extra {
		p[k] = v
	}
	return p
}

func TestEvaluate(t *testing.T) {
	ruleA := []alertlinks.Query{{Ref: "A", Lang: "promql", Text: "rate(x[5m])"}}
	h5 := hashOf(t, ruleA, "A")
	h1 := hashOf(t, []alertlinks.Query{{Ref: "A", Lang: "promql", Text: "rate(x[1m])"}}, "A")
	h10 := hashOf(t, []alertlinks.Query{{Ref: "A", Lang: "promql", Text: "rate(x[10m])"}}, "A")

	b42 := live(t, 42, []any{onePanel("p-1", "rate(x[5m])", nil)}, nil)
	b43 := live(t, 43, []any{onePanel("p-1", "rate(x[1m])", nil)}, nil)
	legend := live(t, 43, []any{onePanel("p-1", "rate(x[5m])", map[string]any{
		"vis": map[string]any{"kind": "line", "legendFormat": "{{job}}", "thresholds": map[string]any{"direction": "above", "steps": []any{map[string]any{"value": 1, "state": "watch", "label": "warn"}}}}})}, nil)
	widget := live(t, 43, []any{map[string]any{"id": "p-1", "title": "t", "grid": grid(), "vis": map[string]any{"kind": "text",
		"options": map[string]any{"content": "notes"}}}}, nil)
	collapsed := live(t, 43, []any{}, []any{map[string]any{"id": "s-1", "title": "s", "collapsed": true,
		"panels": []any{onePanel("p-1", "rate(x[5m])", nil)}}})
	multiQ := func(qs ...map[string]any) Board {
		qq := make([]any, 0, len(qs))
		for _, q := range qs {
			qq = append(qq, q)
		}
		return live(t, 44, []any{map[string]any{"id": "p-1", "title": "t", "grid": grid(), "queries": qq, "vis": map[string]any{"kind": "line"}}}, nil)
	}
	ruleABC := []alertlinks.Query{{Ref: "A", Lang: "promql", Text: "a"}, {Ref: "B", Lang: "promql", Text: "b"}, {Ref: "C", Lang: "expression", Text: "A / B"}}
	hC := hashOf(t, ruleABC, "C")
	bGone := multiQ(map[string]any{"ref": "A", "lang": "promql", "text": "a"}, map[string]any{"ref": "C", "lang": "expression", "text": "A / B"},
		map[string]any{"ref": "D", "lang": "promql", "text": "d"})
	bFull := multiQ(map[string]any{"ref": "A", "lang": "promql", "text": "a"}, map[string]any{"ref": "B", "lang": "promql", "text": "b"},
		map[string]any{"ref": "C", "lang": "expression", "text": "A / B"})
	tooNew, err := View(store.LinkBoard{Status: store.BoardLive, Version: 45, SchemaVersion: spec.BoardSchemaVersion + 1, Spec: []byte(`{"title":"x"}`)})
	if err != nil {
		t.Fatal(err)
	}
	deleted, _ := View(store.LinkBoard{Status: store.BoardDeleted, Version: 42})
	missing, _ := View(store.LinkBoard{Status: store.BoardMissing})

	for _, tc := range []struct {
		name          string
		b             Board
		panel         string
		refs          []string
		source, rule  []byte
		state         core.LinkState
		drift, reason string
		panelHash     []byte
	}{
		{"missing", missing, "p-1", []string{"A"}, h5, h5, core.LinkUnlinked, "", "boardMissing", nil},
		{"deleted", deleted, "p-1", []string{"A"}, h5, h5, core.LinkUnlinked, "", "boardDeleted", nil},
		{"too new", tooNew, "p-1", []string{"A"}, h5, h5, core.LinkUnverified, "", "", nil},
		{"panel removed", b42, "p-9", []string{"A"}, h5, h5, core.LinkUnlinked, "", "panelRemoved", nil},
		{"ref removed", b42, "p-1", []string{"B"}, h5, h5, core.LinkUnlinked, "", "refRemoved", nil},
		{"widget", widget, "p-1", []string{"A"}, h5, h5, core.LinkUnlinked, "", "refRemoved", nil},
		{"expression ref gone", bGone, "p-1", []string{"C"}, hC, hC, core.LinkUnlinked, "", "refRemoved", nil},
		{"in sync", b42, "p-1", []string{"A"}, h5, h5, core.LinkInSync, "", "", h5},
		{"expression in sync", bFull, "p-1", []string{"C"}, hC, hC, core.LinkInSync, "", "", hC},
		{"legend only", legend, "p-1", []string{"A"}, h5, h5, core.LinkInSync, "", "", h5},
		{"collapsed section", collapsed, "p-1", []string{"A"}, h5, h5, core.LinkInSync, "", "", h5},
		{"drifted panel", b43, "p-1", []string{"A"}, h5, h5, core.LinkDrifted, "panel", "", h1},
		{"drifted rule", b42, "p-1", []string{"A"}, h5, h10, core.LinkDrifted, "rule", "", h5},
		{"drifted both", b43, "p-1", []string{"A"}, h5, h10, core.LinkDrifted, "both", "", h1},
		{"pinned to an equal query: p = r ≠ s", b43, "p-1", []string{"A"}, h5, h1, core.LinkDrifted, "both", "", h1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := Evaluate(tc.b, tc.panel, tc.refs, tc.source, tc.rule)
			if got.State != tc.state || got.Drift != tc.drift || got.Reason != tc.reason || !bytes.Equal(got.PanelHash, tc.panelHash) {
				t.Errorf("Evaluate = {%s %q %q %x}, want {%s %q %q %x}", got.State, got.Drift, got.Reason, got.PanelHash,
					tc.state, tc.drift, tc.reason, tc.panelHash)
			}
		})
	}
	if !tooNew.TooNew {
		t.Error("a board of a newer spec is not TooNew")
	}
}
