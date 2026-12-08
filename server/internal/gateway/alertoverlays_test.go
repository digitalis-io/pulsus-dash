package gateway

import (
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

// TestParseOverlayQuery (#526 §3.1): both bounds are required ms; from < to, to ≤ now + 1 min and
// at most 400 days, each refusal 400 overlays.window.invalid at its parameter.
func TestParseOverlayQuery(t *testing.T) {
	now := time.Date(2026, 12, 4, 13, 0, 0, 0, time.UTC)
	ms := func(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }
	hour := now.Add(-time.Hour)
	rows := []struct{ name, query, pointer string }{
		{"no from", "to=" + ms(now), "/from"},
		{"no to", "from=" + ms(hour), "/to"},
		{"from not a number", "from=noon&to=" + ms(now), "/from"},
		{"to not a number", "from=" + ms(hour) + "&to=1e12", "/to"},
		{"two froms", "from=" + ms(hour) + "&from=" + ms(hour) + "&to=" + ms(now), "/from"},
		{"from equals to", "from=" + ms(now) + "&to=" + ms(now), "/from"},
		{"from after to", "from=" + ms(now) + "&to=" + ms(hour), "/from"},
		{"to past now + 1 min", "from=" + ms(hour) + "&to=" + ms(now.Add(61*time.Second)), "/to"},
		{"401 days", "from=" + ms(now.Add(-401*24*time.Hour)) + "&to=" + ms(now), "/from"},
		{"valid", "from=" + ms(hour) + "&to=" + ms(now.Add(time.Minute)), ""},
		{"400 days", "from=" + ms(now.Add(-400*24*time.Hour)) + "&to=" + ms(now), ""},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			q, err := url.ParseQuery(r.query)
			if err != nil {
				t.Fatal(err)
			}
			from, to, e := parseOverlayQuery(q, now)
			if r.pointer == "" {
				if e != nil {
					t.Fatalf("refused: %+v", e.body)
				}
				if !from.Before(to) || from.IsZero() {
					t.Errorf("window %v–%v", from, to)
				}
				return
			}
			if e == nil || e.status != 400 || e.body.Fields == nil || len(*e.body.Fields) != 1 {
				t.Fatalf("?%s: %+v, want one field", r.query, e)
			}
			if f := (*e.body.Fields)[0]; f.Pointer != r.pointer || f.MessageKey != "overlays.window.invalid" {
				t.Errorf("?%s = %s %s, want %s overlays.window.invalid", r.query, f.Pointer, f.MessageKey, r.pointer)
			}
		})
	}
}

// TestOverlaysPermissionDeclared (T06-023 declaration, #526 §3.1): the overlay read is a GET that
// declares board.read, its handler hand-written (excluded from server generation).
func TestOverlaysPermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
			Permission  string `yaml:"x-permission"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	op, ok := spec.Paths[overlaysRoute]["get"]
	if !ok || op.OperationID != "getBoardAlertOverlays" || op.Permission != "board.read" {
		t.Errorf("GET %s: %+v (declared %v), want getBoardAlertOverlays with board.read", overlaysRoute, op, ok)
	}
	gen, err := os.ReadFile("../../oapi-codegen.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(gen), "getBoardAlertOverlays") {
		t.Error("getBoardAlertOverlays is not excluded from server generation")
	}
}
