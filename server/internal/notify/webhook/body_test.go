package webhook

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

func at(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return t
}

// testKey is the fixed idempotency key of the golden bodies: bytes 0x01 … 0x20.
func testKey() [32]byte {
	var k [32]byte
	for i := range k {
		k[i] = byte(i + 1)
	}
	return k
}

func alert(status, instance, starts string, ends *time.Time, fp string) notify.Alert {
	return notify.Alert{Status: status, Labels: map[string]string{"alertname": "HighLatency", "instance": instance, "team": "sre"},
		Annotations: map[string]string{"summary": "p99 latency above 500 ms"}, StartsAt: at(starts), EndsAt: ends,
		GeneratorURL: "https://dash.example.test/alerting/rules/high-latency", Fingerprint: fp, RuleID: uuid.MustParse("01890000-0000-7000-8000-000000000001")}
}

// groupID is the group id under the test key (bytes 0x01 … 0x20), as the worker computes it under
// the organisation's group key.
func groupID(internal string) string {
	k := testKey()
	mac := hmac.New(sha256.New, k[:])
	mac.Write([]byte(internal))
	return hex.EncodeToString(mac.Sum(nil))
}

func fixture(status, reason string, alerts ...notify.Alert) *notify.RenderedNotification {
	return &notify.RenderedNotification{GroupID: groupID(`{}:{alertname="HighLatency"}`), Notification: notify.Notification{V: 1, GroupKey: `{}:{alertname="HighLatency"}`, Status: status,
		RouteID: "root", Reason: reason, RoutePath: []string{"root"},
		GroupLabels:       map[string]string{"alertname": "HighLatency"},
		CommonLabels:      map[string]string{"alertname": "HighLatency", "team": "sre"},
		CommonAnnotations: map[string]string{"summary": "p99 latency above 500 ms"}, Alerts: alerts}}
}

func renderCtx(maxAlerts int) *notify.DeliveryCtx {
	s, _ := json.Marshal(map[string]any{"url": map[string]string{"ref": "01890000-0000-7000-8000-0000000000aa"}, "maxAlerts": maxAlerts})
	return &notify.DeliveryCtx{IdemKey: testKey(), Receiver: "SRE pager", Settings: s, PublicURL: "https://dash.example.test", Version: "1.0.0"}
}

func schema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "wire", "schemas", "webhook-v4.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatalf("compile schema: %v", err)
	}
	return sch
}

// TestWebhookBodyGolden: the rendered body equals the recorded contract and validates against
// wire/schemas/webhook-v4.schema.json (contract:endpoints-v1, ALR-055).
func TestWebhookBodyGolden(t *testing.T) {
	sch := schema(t)
	ended := at("2026-12-03T11:30:00Z")
	cases := []struct {
		golden string
		max    int
		n      *notify.RenderedNotification
	}{
		{"firing.json", 2, fixture("firing", "first",
			alert("resolved", "c", "2026-12-03T11:00:00Z", &ended, "00000000000000c3"),
			alert("firing", "b", "2026-12-03T12:05:00Z", nil, "00000000000000b2"),
			alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1"))},
		{"resolved.json", 0, fixture("resolved", "resolved", alert("resolved", "c", "2026-12-03T11:00:00Z", &ended, "00000000000000c3"))},
	}
	for _, tc := range cases {
		t.Run(tc.golden, func(t *testing.T) {
			got, err := render(tc.n, renderCtx(tc.max), redact.Default())
			if err != nil {
				t.Fatalf("Render: %v", err)
			}
			want, err := os.ReadFile(filepath.Join("testdata", tc.golden))
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, bytes.TrimRight(want, "\n")) {
				t.Errorf("body:\n got %s\nwant %s", got, want)
			}
			inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(got))
			if err != nil {
				t.Fatalf("body is not JSON: %v", err)
			}
			if err := sch.Validate(inst); err != nil {
				t.Errorf("body does not validate: %v", err)
			}
		})
	}
}

// TestRenderRedactsDefault: the default policy masks addresses in every value and the whole value
// of secret-named keys (T16-019, T18-024).
func TestRenderRedactsDefault(t *testing.T) {
	a := alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1")
	a.Labels = map[string]string{"owner": "ops@example.test", "token": "abc123def456"}
	a.Annotations = map[string]string{"description": "contact ana@example.test now"}
	n := &notify.RenderedNotification{GroupID: groupID("g"), Notification: notify.Notification{V: 1, GroupKey: "g", Status: "firing",
		Reason: "first, escalated by lee@example.test", Alerts: []notify.Alert{a}}}
	dc := renderCtx(0)
	dc.PublicURL = "https://dash.example.test/?contact=kim@example.test"
	body, err := render(n, dc, redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	s := string(body)
	if c := strings.Count(s, "[redacted-email]"); c != 4 {
		t.Errorf("[redacted-email] %d times, want 4 (label, annotation, notificationReason, externalURL): %s", c, s)
	}
	if c := strings.Count(s, "[redacted]"); c != 1 {
		t.Errorf("[redacted] %d times, want 1: %s", c, s)
	}
	for _, leak := range []string{"ops@example.test", "ana@example.test", "abc123def456", "lee@example.test", "kim@example.test"} {
		if strings.Contains(s, leak) {
			t.Errorf("body contains %q", leak)
		}
	}
}

// TestRenderGroupKeyIsGroupID: the body's groupKey is the worker's group id (the keyed HMAC of
// the internal group key), so neither the internal key nor a group label value leaves through it;
// without a group id nothing is rendered (#604 plan review).
func TestRenderGroupKeyIsGroupID(t *testing.T) {
	const protected = "C-998877"
	n := fixture("firing", "first", alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1"))
	n.GroupKey = `{}:{ssn="` + protected + `"}`
	n.GroupLabels = map[string]string{"ssn": protected}
	n.GroupID = groupID(n.GroupKey)
	body, err := render(n, renderCtx(0), redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	sum := sha256.Sum256([]byte(n.GroupKey))
	for _, leak := range []string{protected, hex.EncodeToString(sum[:])} {
		if strings.Contains(string(body), leak) {
			t.Errorf("body contains %q: %s", leak, body)
		}
	}
	if !strings.Contains(string(body), `"groupKey":"`+n.GroupID+`"`) {
		t.Errorf("groupKey is not the group id: %s", body)
	}
	n.GroupID = ""
	if _, err := render(n, renderCtx(0), redact.Default()); err == nil {
		t.Error("Render without a group id succeeded")
	}
}

// TestRenderRedactsKeys: label and annotation keys pass the policy too; two keys that mask alike
// are both kept with a deterministic suffix (review r3).
func TestRenderRedactsKeys(t *testing.T) {
	a := alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1")
	a.Labels = map[string]string{"b@example.test": "2", "a@example.test": "1"}
	a.Annotations = map[string]string{"c@example.test": "note"}
	n := &notify.RenderedNotification{GroupID: groupID("g"), Notification: notify.Notification{V: 1, GroupKey: "g", Status: "firing", Reason: "first", Alerts: []notify.Alert{a}}}
	var first []byte
	for i := range 2 {
		body, err := render(n, renderCtx(0), redact.Default())
		if err != nil {
			t.Fatalf("Render: %v", err)
		}
		s := string(body)
		for _, leak := range []string{"a@example.test", "b@example.test", "c@example.test"} {
			if strings.Contains(s, leak) {
				t.Errorf("body contains %q", leak)
			}
		}
		if !strings.Contains(s, `"labels":{"[redacted-email]":"1","[redacted-email]#2":"2"}`) ||
			!strings.Contains(s, `"annotations":{"[redacted-email]":"note"}`) {
			t.Errorf("redacted keys not kept with suffixes: %s", s)
		}
		if i == 0 {
			first = body
		} else if string(first) != s {
			t.Error("two renders differ")
		}
	}
}

// matchAllPolicy masks every value it is given: the exempt, fixed-format fields must not reach it.
type matchAllPolicy struct{}

func (matchAllPolicy) Apply(_, _ string) (string, error) { return "[masked]", nil }

// TestRenderExemptFields: status, each alert's status and fingerprint are fixed-format,
// service-generated values outside the policy, so a rule matching them cannot break the wire
// format (#604 plan §3.5a).
func TestRenderExemptFields(t *testing.T) {
	n := fixture("firing", "first", alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1"))
	body, err := render(n, renderCtx(0), matchAllPolicy{})
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	s := string(body)
	for _, want := range []string{`"status":"firing","receiver"`, `"alerts":[{"status":"firing"`, `"fingerprint":"00000000000000a1"`,
		`"groupKey":"` + n.GroupID + `"`, `"version":"4"`} {
		if !strings.Contains(s, want) {
			t.Errorf("body lacks %s: %s", want, s)
		}
	}
	if !strings.Contains(s, `"receiver":"[masked]"`) {
		t.Errorf("the receiver did not pass the policy: %s", s)
	}
}

// wrapPolicy wraps every value it is given in R(…), so the body shows which fields passed it.
type wrapPolicy struct{}

func (wrapPolicy) Apply(_, v string) (string, error) { return "R(" + v + ")", nil }

// jsonTags are the JSON names of a struct type's fields.
func jsonTags(v any) []string {
	t := reflect.TypeOf(v)
	out := make([]string, 0, t.NumField())
	for i := range t.NumField() {
		out = append(out, strings.Split(t.Field(i).Tag.Get("json"), ",")[0])
	}
	return out
}

// TestRenderFieldsClosed (#604 plan §3.5a, #573, T16-019): every field of the body is on exactly
// one of the closed lists, Applied, Rendered or Exempt; each Applied value (map keys and values
// included) passed the policy here, each Rendered one is the template engine's finished output
// (redacted there) copied unchanged, and no Exempt one passed it. A new field fails until it is
// classified.
func TestRenderFieldsClosed(t *testing.T) {
	applied := map[string]bool{"receiver": true, "groupLabels": true, "commonLabels": true, "commonAnnotations": true,
		"externalURL": true, "notificationReason": true, "alerts[].labels": true, "alerts[].annotations": true, "alerts[].generatorURL": true}
	rendered := map[string]bool{"title": true, "message": true}
	exempt := map[string]bool{"version": true, "status": true, "alerts[].status": true, "truncatedAlerts": true, "alerts[].startsAt": true,
		"alerts[].endsAt": true, "alerts[].fingerprint": true, "alerts[].new": true, "idempotencyKey": true, "groupKey": true, "alerts": true}
	for k := range applied {
		if exempt[k] || rendered[k] {
			t.Errorf("%s is on two lists", k)
		}
	}
	for k := range rendered {
		if exempt[k] {
			t.Errorf("%s is on two lists", k)
		}
	}
	var fields []string
	fields = append(fields, jsonTags(wireBody{})...)
	for _, f := range jsonTags(wireAlert{}) {
		fields = append(fields, "alerts[]."+f)
	}
	for _, f := range fields {
		on := 0
		for _, l := range []map[string]bool{applied, rendered, exempt} {
			if l[f] {
				on++
			}
		}
		if on != 1 {
			t.Errorf("body field %s is on %d closed lists, want 1", f, on)
		}
	}
	n := fixture("firing", "first", alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1"))
	n.Title, n.Body = "finished title", "finished message"
	// The payload's alert key (#576) and run start (#783) are the worker's, never the body's.
	const key = "0a0b0c0d0e0f101112131415161718190000000000000000"
	run := n.Alerts[0].StartsAt.Add(-time.Hour)
	n.Alerts[0].Key, n.Alerts[0].RunStart = key, &run
	body, err := render(n, renderCtx(0), wrapPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), key) || strings.Contains(string(body), `"key"`) {
		t.Errorf("the body carries the payload's alert key: %s", body)
	}
	if strings.Contains(string(body), `"runStart"`) {
		t.Errorf("the body carries the payload's run start: %s", body)
	}
	var b map[string]any
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatal(err)
	}
	for f := range rendered {
		if _, ok := b[f]; !ok {
			t.Errorf("rendered field %s is not in the body", f)
		}
	}
	wrapped := func(v any) bool { s, ok := v.(string); return ok && strings.HasPrefix(s, "R(") }
	check := func(name string, v any) {
		if rendered[name] {
			if v != map[string]any{"title": n.Title, "message": n.Body}[name] {
				t.Errorf("%s = %v, want the engine's output unchanged", name, v)
			}
			return
		}
		switch x := v.(type) {
		case map[string]any:
			if applied[name] && len(x) == 0 {
				t.Errorf("%s is empty in the fixture", name)
			}
			for k, mv := range x {
				if applied[name] != (wrapped(k) && wrapped(mv)) {
					t.Errorf("%s: %q: %v, applied %v", name, k, mv, applied[name])
				}
			}
		case []any:
		default:
			if applied[name] != wrapped(x) {
				t.Errorf("%s = %v, applied %v", name, x, applied[name])
			}
		}
	}
	for k, v := range b {
		check(k, v)
	}
	for _, a := range b["alerts"].([]any) {
		for k, v := range a.(map[string]any) {
			check("alerts[]."+k, v)
		}
	}
}

// render selects the alerts as the worker does, then renders the body.
func render(n *notify.RenderedNotification, dc *notify.DeliveryCtx, p redact.Policy) ([]byte, error) {
	nt := New(Options{})
	rn := *n
	rn.Alerts, rn.Truncated = nt.SelectAlerts(&n.Notification, dc)
	res, err := nt.Render(&rn, dc, p)
	return res.Body, err
}

// TestBodySchema: a body rendered now (with title and message) and a body stored before #573
// (without them, sent verbatim on a retry, ADR-0074 §4) both validate (#573 §2).
func TestBodySchema(t *testing.T) {
	sch := schema(t)
	n := fixture("firing", "first", alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1"))
	n.Title, n.Body = "● Firing (1): HighLatency", "● Firing HighLatency"
	now, err := render(n, renderCtx(0), redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(now, &m); err != nil {
		t.Fatal(err)
	}
	if _, ok := m["title"]; !ok {
		t.Fatalf("the rendered body has no title: %s", now)
	}
	delete(m, "title")
	delete(m, "message")
	pre, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	for name, b := range map[string][]byte{"rendered": now, "pre-14": pre} {
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		if err := sch.Validate(inst); err != nil {
			t.Errorf("%s body does not validate: %v", name, err)
		}
	}
}

// TestRenderedBodyHasTitleAndMessage: the body carries the rendered title and message, last, even
// when they are empty.
func TestRenderedBodyHasTitleAndMessage(t *testing.T) {
	n := fixture("firing", "first", alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1"))
	n.Title, n.Body = "● Firing (1): HighLatency", "line one\nline <two>"
	b, err := render(n, renderCtx(0), redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(string(b), `,"title":"● Firing (1): HighLatency","message":"line one\nline <two>"}`) {
		t.Errorf("body does not end with the title and message: %s", b)
	}
	n.Title, n.Body = "", ""
	if b, err = render(n, renderCtx(0), redact.Default()); err != nil || !strings.HasSuffix(string(b), `,"title":"","message":""}`) {
		t.Errorf("empty title and message are not written: %s %v", b, err)
	}
}

// TestRenderSizeHTMLCharacters (#573 review r1 #6): the size rounds measure alerts as the body
// encodes them (no HTML escaping), so alerts full of & < > keep the round-8 bound prefix.
func TestRenderSizeHTMLCharacters(t *testing.T) {
	const n, w = 1100, 3816
	var alerts []notify.Alert
	for i := range n {
		a := alert("firing", fmt.Sprintf("i-%04d", i), "2026-12-03T12:00:00Z", nil, fmt.Sprintf("%016x", i))
		a.GeneratorURL = "https://dash.example.test/r?a=1&b=<2>"
		a.Annotations = map[string]string{"pad": ""}
		wa := wireAlert{Status: a.Status, Labels: a.Labels, Annotations: a.Annotations, StartsAt: stamp(a.StartsAt), EndsAt: zeroTime,
			GeneratorURL: a.GeneratorURL, Fingerprint: a.Fingerprint}
		base, err := encodeAlert(&wa)
		if err != nil {
			t.Fatal(err)
		}
		a.Annotations["pad"] = strings.Repeat("<&>", (w-len(base))/3) + strings.Repeat("&", (w-len(base))%3)
		alerts = append(alerts, a)
	}
	rn := fixture("firing", "first", alerts...)
	// The message grows by the size of the alerts dropped while few are, so rounds 1–7 never fit.
	rn.Title, rn.Body = "t", ""
	rn.Rerender = func(kept []notify.Alert) (string, string, string, error) {
		if d := n - len(kept); d <= 40 {
			return "t", strings.Repeat(" ", d*w), "", nil
		}
		return "t", "", "", nil
	}
	b, err := render(rn, renderCtx(0), redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	var body struct {
		Alerts          []json.RawMessage `json:"alerts"`
		TruncatedAlerts int               `json:"truncatedAlerts"`
		Message         string            `json:"message"`
	}
	if err := json.Unmarshal(b, &body); err != nil {
		t.Fatal(err)
	}
	k := len(body.Alerts)
	for _, a := range body.Alerts {
		var buf bytes.Buffer
		if err := json.Compact(&buf, a); err != nil || buf.Len() != w {
			t.Fatalf("an alert encodes to %d bytes, want %d", buf.Len(), w)
		}
	}
	env := len(b) - (k*w + max(k-1, 0)) - len(body.Message) - len("t") - len(fmt.Sprint(n-k)) + len(fmt.Sprint(n))
	bound := (maxBody - reserveTitle - reserveMessage - env + 1) / (w + 1)
	if k == 0 || k != bound || body.TruncatedAlerts != n-k || len(b) > maxBody {
		t.Errorf("%d alerts kept (bound %d), truncated %d, %d bytes", k, bound, body.TruncatedAlerts, len(b))
	}
}

// TestRenderKept (#576 §4.3): Kept is the number of the rendered notification's alerts the body
// carries, after maxAlerts (the selection) and after the 4 MiB limit dropped alerts from the end.
func TestRenderKept(t *testing.T) {
	nt := New(Options{})
	var as []notify.Alert
	for i := range 5 {
		as = append(as, alert("firing", fmt.Sprintf("a%d", i), "2026-12-03T12:00:00Z", nil, fmt.Sprintf("%016x", i+1)))
	}
	n := fixture("firing", "first", as...)
	rn := *n
	rn.Alerts, rn.Truncated = nt.SelectAlerts(&n.Notification, renderCtx(2))
	res, err := nt.Render(&rn, renderCtx(2), redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	if res.Kept != 2 {
		t.Errorf("maxAlerts 2: Kept %d, want 2", res.Kept)
	}
	// 20 values of 60 KB (under the policy's 64 KiB cap) per alert: 1.2 MB each, 6 MB in all.
	big := strings.Repeat("slow disk ", 6_000)
	for i := range as {
		as[i].Annotations = map[string]string{}
		for j := range 20 {
			as[i].Annotations[fmt.Sprintf("note%d", j)] = big
		}
	}
	n = fixture("firing", "first", as...)
	rn = *n
	rn.Alerts, rn.Truncated = nt.SelectAlerts(&n.Notification, renderCtx(0))
	res, err = nt.Render(&rn, renderCtx(0), redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	var b struct {
		Alerts []any `json:"alerts"`
	}
	if err := json.Unmarshal(res.Body, &b); err != nil {
		t.Fatal(err)
	}
	if res.Kept != len(b.Alerts) || res.Kept >= 5 || res.Kept == 0 {
		t.Errorf("size limit: Kept %d, body alerts %d, want equal and fewer than 5", res.Kept, len(b.Alerts))
	}
}

// TestMaxAlertsKeepsNew (#783): when maxAlerts cuts the list, a new alert is kept before one the
// receiver knows, though it started later; with both new the earlier one is. Both bodies validate.
func TestMaxAlertsKeepsNew(t *testing.T) {
	sch := schema(t)
	for _, c := range []struct {
		name       string
		aNew, bNew bool
		want       string
	}{{"mixed", false, true, "b"}, {"all new", true, true, "a"}} {
		a := alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1")
		b := alert("firing", "b", "2026-12-03T12:00:01Z", nil, "00000000000000b2")
		a.New, b.New = c.aNew, c.bNew
		n := fixture("firing", "new_alerts", a, b)
		body, err := render(n, renderCtx(1), redact.Default())
		if err != nil {
			t.Fatal(err)
		}
		var got struct {
			TruncatedAlerts int
			Alerts          []struct {
				Labels map[string]string
				New    bool
			}
		}
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatal(err)
		}
		if len(got.Alerts) != 1 || got.Alerts[0].Labels["instance"] != c.want || !got.Alerts[0].New || got.TruncatedAlerts != 1 {
			t.Errorf("%s: %s, want only %s, new, and 1 truncated", c.name, body, c.want)
		}
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if err := sch.Validate(inst); err != nil {
			t.Errorf("%s: the body does not validate: %v", c.name, err)
		}
	}
}

// unit:notify-no-board (#879, ALR-101): no member of the body is about a board or a panel.
func TestBodyNoBoard(t *testing.T) {
	for _, rt := range []reflect.Type{reflect.TypeFor[wireBody](), reflect.TypeFor[wireAlert]()} {
		for f := range rt.Fields() {
			if n := strings.ToLower(f.Name + f.Tag.Get("json")); strings.Contains(n, "board") || strings.Contains(n, "panel") {
				t.Errorf("%s.%s", rt.Name(), f.Name)
			}
		}
	}
}
