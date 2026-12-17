package gateway

import (
	"net/url"
	"os"
	"reflect"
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

// TestParseExploreQuery (#647 §3.1): the tenant (tenant.invalid), then the window
// (overlays.window.invalid), then one to four hashes of sha256 and 64 lower-case hex digits,
// duplicates folded (overlays.hash.invalid at /hash).
func TestParseExploreQuery(t *testing.T) {
	now := time.Date(2026, 12, 4, 13, 0, 0, 0, time.UTC)
	ms := func(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }
	win := "&from=" + ms(now.Add(-time.Hour)) + "&to=" + ms(now)
	h := func(c string) string { return "sha256:" + strings.Repeat(c, 64) }
	hs := func(xs ...string) string {
		out := ""
		for _, x := range xs {
			out += "&hash=" + url.QueryEscape(x)
		}
		return out
	}
	rows := []struct {
		name, query, pointer, key string
		hashes                    []string
	}{
		{"no tenant", win[1:] + hs(h("a")), "", "tenant.invalid", nil},
		{"bad tenant", "tenant=A_B" + win + hs(h("a")), "", "tenant.invalid", nil},
		{"no tenant before a bad window", "from=x" + hs(h("a")), "", "tenant.invalid", nil},
		{"bad window", "tenant=demo&from=x&to=" + ms(now) + hs(h("a")), "/from", "overlays.window.invalid", nil},
		{"bad window before no hash", "tenant=demo&to=" + ms(now), "/from", "overlays.window.invalid", nil},
		{"no hash", "tenant=demo" + win, "/hash", "overlays.hash.invalid", nil},
		{"five hashes", "tenant=demo" + win + hs(h("1"), h("2"), h("3"), h("4"), h("5")), "/hash", "overlays.hash.invalid", nil},
		{"malformed", "tenant=demo" + win + hs("sha256:abc"), "/hash", "overlays.hash.invalid", nil},
		{"no prefix", "tenant=demo" + win + hs(strings.Repeat("a", 64)), "/hash", "overlays.hash.invalid", nil},
		{"upper-case hex", "tenant=demo" + win + hs(h("A")), "/hash", "overlays.hash.invalid", nil},
		{"one bad of two", "tenant=demo" + win + hs(h("a"), h("g")), "/hash", "overlays.hash.invalid", nil},
		{"four", "tenant=demo" + win + hs(h("1"), h("2"), h("3"), h("4")), "", "", []string{h("1"), h("2"), h("3"), h("4")}},
		{"two equal folded", "tenant=demo" + win + hs(h("b"), h("b")), "", "", []string{h("b")}},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			q, err := url.ParseQuery(r.query)
			if err != nil {
				t.Fatal(err)
			}
			got, e := parseExploreQuery(q, now)
			if r.key == "" {
				if e != nil {
					t.Fatalf("refused: %+v", e.body)
				}
				if got.tenant != "demo" || !reflect.DeepEqual(got.hashes, r.hashes) || !got.from.Before(got.to) {
					t.Errorf("parsed %+v, want tenant demo, hashes %v and a window", got, r.hashes)
				}
				return
			}
			if e == nil || e.status != 400 || e.body.Fields == nil || len(*e.body.Fields) != 1 {
				t.Fatalf("?%s: %+v, want one field", r.query, e)
			}
			if f := (*e.body.Fields)[0]; f.Pointer != r.pointer || f.MessageKey != r.key {
				t.Errorf("?%s = %q %s, want %q %s", r.query, f.Pointer, f.MessageKey, r.pointer, r.key)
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
	// The Explore read (#647 §3.1): alert.rule.read, every match filtered in the service.
	op, ok = spec.Paths[exploreOverlaysRoute]["get"]
	if !ok || op.OperationID != "getExploreAlertOverlays" || op.Permission != "alert.rule.read" {
		t.Errorf("GET %s: %+v (declared %v), want getExploreAlertOverlays with alert.rule.read", exploreOverlaysRoute, op, ok)
	}
	if !strings.Contains(string(gen), "getExploreAlertOverlays") {
		t.Error("getExploreAlertOverlays is not excluded from server generation")
	}
}
