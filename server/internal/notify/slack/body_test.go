package slack

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// schema compiles wire/schemas/slack-webhook-v1.schema.json.
func schema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "wire", "schemas", "slack-webhook-v1.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatalf("compile schema: %v", err)
	}
	return sch
}

// valid checks body against the contract.
func valid(t *testing.T, sch *jsonschema.Schema, body []byte) {
	t.Helper()
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("body is not JSON: %v", err)
	}
	if err := sch.Validate(v); err != nil {
		t.Errorf("body is not valid against slack-webhook-v1: %v", err)
	}
}

func alert(status, state string) notify.Alert {
	labels := map[string]string{"alertname": "HighLatency"}
	if state != "" {
		labels["pulsus_state"] = state
	}
	return notify.Alert{Status: status, Labels: labels, StartsAt: time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC), Fingerprint: "0000000000000001"}
}

func rn(status, title, body string, alerts ...notify.Alert) *notify.RenderedNotification {
	return &notify.RenderedNotification{Notification: notify.Notification{V: 1, Status: status, Alerts: alerts}, Title: title, Body: body,
		GroupID: strings.Repeat("ab", 32)}
}

func renderCtx() *notify.DeliveryCtx {
	return &notify.DeliveryCtx{Receiver: "SRE chat", Settings: json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"}}`),
		PublicURL: "https://dash.example.test", Version: "1.0.0"}
}

func render(t *testing.T, n *notify.RenderedNotification) []byte {
	t.Helper()
	res, err := New(Options{}).Render(n, renderCtx(), redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	return res.Body
}

// TestSlackBodyGolden (contract:endpoints-v1, ALR-055): the rendered bodies equal the recorded
// goldens and validate against the contract; the colour follows the state (resolved green, firing
// red, error orange, NoData grey); a blank title is "Alert notification".
func TestSlackBodyGolden(t *testing.T) {
	sch := schema(t)
	cases := map[string]*notify.RenderedNotification{
		"firing.json": rn("firing", "● Firing (2): HighLatency · critical & <ops>",
			"*HighLatency* · critical\n● p99 latency above 500 ms\n<https://dash.example.test/alerting/rules/high-latency?fp=0000000000000001|Open in Alert Lens>",
			alert("firing", "firing"), alert("firing", "nodata")),
		"resolved.json": rn("resolved", "✓ Resolved: HighLatency", "✓ p99 latency above 500 ms", alert("resolved", "firing")),
		"nodata.json":   rn("firing", "⊘ NoData: HighLatency", "⊘ no data for 5m", alert("firing", "nodata")),
		"error.json":    rn("firing", "✖ Error: HighLatency", "✖ query failed\n⊘ no data for 5m", alert("firing", "error"), alert("firing", "nodata")),
	}
	colours := map[string]bool{}
	for name, n := range cases {
		got := render(t, n)
		want, err := os.ReadFile(filepath.Join("testdata", name)) //nolint:gosec // the test's own golden file
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, bytes.TrimSuffix(want, []byte("\n"))) {
			t.Errorf("%s:\n got %s\nwant %s", name, got, want)
		}
		valid(t, sch, got)
		var b struct {
			Attachments []struct {
				Color string `json:"color"`
			} `json:"attachments"`
		}
		if err := json.Unmarshal(got, &b); err == nil && len(b.Attachments) == 1 {
			colours[b.Attachments[0].Color] = true
		}
	}
	if len(colours) != 4 {
		t.Errorf("colours %v, want four", colours)
	}
	// An alert without pulsus_state is firing.
	if got := render(t, rn("firing", "x", "y", alert("firing", ""), alert("firing", "error"))); !bytes.Contains(got, []byte(`"#D0342C"`)) {
		t.Errorf("an alert without pulsus_state is not red: %s", got)
	}
	got := render(t, rn("firing", " \t ", "", alert("firing", "firing")))
	valid(t, sch, got)
	if !bytes.HasPrefix(got, []byte(`{"text":"Alert notification",`)) || !bytes.Contains(got, []byte(`"text":"_No details_"`)) {
		t.Errorf("blank title and text: %s", got)
	}
}

// TestSlackChunksExact (ALR-055): sections of at most 3000 runes, cut only at atom boundaries
// (links, entities and code spans never split), an over-long atom degraded, at most ten.
func TestSlackChunksExact(t *testing.T) {
	const u = "https://dash.example.test"
	a := func(n int) string { return strings.Repeat("a", n) }
	long := make([]string, 9)
	for i := range long {
		long[i] = strings.Repeat("y", 2999)
	}
	cases := []struct {
		name string
		text string
		want []string
	}{
		{"a", a(2995) + "<" + u + "/l|Open>bb", []string{a(2995) + "…", "<" + u + "/l|Open>bb"}},
		{"b", a(2998) + "&amp;c", []string{a(2998) + "…", "&amp;c"}},
		{"c", a(2997) + "`code`d", []string{a(2997) + "…", "`code`d"}},
		{"d", "<" + u + "/" + strings.Repeat("x", 3100) + "|Lens>", []string{"Lens"}},
		{"e", strings.Join(long, "\n") + "\n" + a(2990) + "<" + u + "/m|M>\nz", append(append([]string{}, long...), a(2990)+"…")},
		{"f", "", []string{"_No details_"}},
		{"g", "`" + strings.Repeat("b", 2997) + "&amp;" + strings.Repeat("c", 96) + "`",
			[]string{strings.Repeat("b", 2997) + "…", "&amp;" + strings.Repeat("c", 96)}},
	}
	sch := schema(t)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "e" && len([]rune(a(2990)+"<"+u+"/m|M>")) != 3021 {
				t.Fatal("fixture (e): the tenth line is not 3021 runes")
			}
			if tc.name == "g" && len([]rune(tc.text)) != 3100 {
				t.Fatal("fixture (g): the code span is not 3100 runes")
			}
			got, err := sections(context.Background(), tc.text)
			if err != nil {
				t.Fatal(err)
			}
			if len(got) != len(tc.want) {
				t.Fatalf("%d sections, want %d: %q", len(got), len(tc.want), short(got))
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Errorf("section %d: %q, want %q", i, short([]string{got[i]}), short([]string{tc.want[i]}))
				}
				if n := len([]rune(got[i])); n < 1 || n > 3000 {
					t.Errorf("section %d has %d runes", i, n)
				}
			}
			valid(t, sch, render(t, rn("firing", "t", tc.text, alert("firing", "firing"))))
		})
	}
}

// short abbreviates long runs for failure messages.
func short(ss []string) []string {
	out := make([]string, len(ss))
	for i, s := range ss {
		r := []rune(s)
		if len(r) > 40 {
			out[i] = string(r[:20]) + "…(" + strconv.Itoa(len(r)) + " runes)…" + string(r[len(r)-20:])
		} else {
			out[i] = s
		}
	}
	return out
}

// TestSlackSectionsLinear (#574 review r1 #4): a 256 KiB line of unmatched < and backticks is cut
// in linear time (well under a second), stops once the ten sections are fixed, and a cancelled
// context stops the work.
func TestSlackSectionsLinear(t *testing.T) {
	line := strings.Repeat("<a`", 256<<10/3)
	start := time.Now()
	got, err := sections(context.Background(), line+"\n"+line)
	if err != nil {
		t.Fatal(err)
	}
	if el := time.Since(start); el > time.Second {
		t.Errorf("sections took %v for %d runes", el, 2*len(line))
	}
	if len(got) != 10 || !strings.HasSuffix(got[9], "…") {
		t.Errorf("%d sections, the last %q; want ten ending in …", len(got), short(got[len(got)-1:]))
	}
	valid(t, schema(t), render(t, rn("firing", "t", line, alert("firing", "firing"))))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := sections(ctx, line); err == nil {
		t.Error("a cancelled context did not stop the sections")
	}
}
