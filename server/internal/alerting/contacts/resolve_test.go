package contacts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// fakeKind is a second integration kind for the kind-change case: one secret slot, /token.
type fakeKind struct{}

func (fakeKind) Kind() string                   { return "fake" }
func (fakeKind) Caps() notify.Caps              { return notify.Caps{} }
func (fakeKind) Validate(json.RawMessage) error { return nil }
func (fakeKind) SecretRefs(json.RawMessage) (map[string]uuid.UUID, error) {
	return map[string]uuid.UUID{}, nil
}
func (fakeKind) SecretSlots(json.RawMessage) ([]notify.SecretSlot, error) {
	return []notify.SecretSlot{{Pointer: "/token", Key: "token"}}, nil
}
func (fakeKind) Render(*notify.RenderedNotification, *notify.DeliveryCtx, redact.Policy) (notify.RenderResult, error) {
	return notify.RenderResult{}, nil
}
func (fakeKind) Send(context.Context, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, nil
}
func (fakeKind) Update(context.Context, notify.Receipt, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, nil
}

func init() {
	notify.Register(webhook.New(webhook.Options{}))
	notify.Register(fakeKind{})
}

var (
	refURL     = uuid.MustParse("01890000-0000-7000-8000-0000000000a1")
	refKey     = uuid.MustParse("01890000-0000-7000-8000-0000000000a2")
	refSigning = uuid.MustParse("01890000-0000-7000-8000-0000000000a3")
)

// storedA1 is the stored integration a1: url, the secret header X-Key and a signing secret.
func storedA1(t *testing.T) []integ {
	t.Helper()
	raw := fmt.Sprintf(`[{"uid":"a1","kind":"webhook","disabled":false,"settings":{"url":{"ref":%q},`+
		`"headers":[{"name":"X-Team","value":"sre"},{"name":"X-Key","secretValue":{"ref":%q}}],"signing":{"secret":{"ref":%q}}}}]`,
		refURL, refKey, refSigning)
	out, err := decodeStored([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	return out
}

const echoSettings = `{"url":{"set":true,"last4":"om/x","rotated_at":"2026-12-03T12:00:00Z"},` +
	`"headers":[{"name":"X-Team","value":"sre"},{"name":"X-Key","secretValue":{"set":true}}],"signing":{"secret":{"set":true}}}`

func body(integrations string) []byte {
	return []byte(`{"name":"SRE pager","integrations":` + integrations + `}`)
}

func a1(settings string) string {
	return `[{"uid":"a1","kind":"webhook","settings":` + settings + `}]`
}

func fieldsOf(t *testing.T, err error) []core.FieldIssue {
	t.Helper()
	var fe *core.FieldsError
	if !errors.As(err, &fe) {
		t.Fatalf("error %v, want *core.FieldsError", err)
	}
	return fe.Fields
}

func hasField(fs []core.FieldIssue, pointer, key string) bool {
	for _, f := range fs {
		if f.Pointer == pointer && f.Key == key {
			return true
		}
	}
	return false
}

func op(p *prepared, field string) (secrets.Op, bool) {
	in, ok := p.Inputs[field]
	return in.Op(), ok
}

// TestResolve (#600 §4 steps 2 and 3, ALR-062): each secret input resolves to what Validate
// sees, and each stored field the request drops is cleared.
func TestResolve(t *testing.T) {
	const s = "/integrations/0/settings"
	t.Run("a value", func(t *testing.T) {
		settings := strings.Replace(echoSettings, `{"set":true,"last4":"om/x","rotated_at":"2026-12-03T12:00:00Z"}`, `{"value":"https://hook.example.test/new"}`, 1)
		p, err := prepare(body(a1(settings)), "", storedA1(t))
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		if o, _ := op(p, "a1.url"); o != secrets.OpSet {
			t.Errorf("a1.url op %v, want set", o)
		}
		if v, _ := pointerGet(p.Integrations[0].Settings, "/url"); fmt.Sprint(v) != "map[value:https://hook.example.test/new]" {
			t.Errorf("/url resolves to %v, want the value", v)
		}
	})
	t.Run("b echo", func(t *testing.T) {
		p, err := prepare(body(a1(echoSettings)), "", storedA1(t))
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		for f, ptr := range map[string]string{"a1.url": "/url", "a1.header.x-key": "/headers/1/secretValue", "a1.signing.secret": "/signing/secret"} {
			if o, ok := op(p, f); !ok || o != secrets.OpKeep {
				t.Errorf("%s op %v (%v), want keep", f, o, ok)
			}
			v, _ := pointerGet(p.Integrations[0].Settings, ptr)
			m, _ := v.(map[string]any)
			if len(m) != 1 || m["ref"] == nil {
				t.Errorf("%s resolves to %v, want {ref}", ptr, v)
			}
		}
	})
	t.Run("c set false, none stored", func(t *testing.T) {
		_, err := prepare(body(a1(`{"url":{"set":false}}`)), "", nil)
		if fs := fieldsOf(t, err); !hasField(fs, s+"/url", "contact.url.invalid") {
			t.Errorf("fields %v, want %s/url contact.url.invalid", fs, s)
		}
	})
	t.Run("d signing null", func(t *testing.T) {
		settings := strings.Replace(echoSettings, `"signing":{"secret":{"set":true}}`, `"signing":null`, 1)
		p, err := prepare(body(a1(settings)), "", storedA1(t))
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		if o, ok := op(p, "a1.signing.secret"); !ok || o != secrets.OpClear {
			t.Errorf("a1.signing.secret op %v (%v), want clear", o, ok)
		}
	})
	t.Run("e a1 removed", func(t *testing.T) {
		p, err := prepare(body(`[]`), "", storedA1(t))
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		for _, f := range []string{"a1.url", "a1.header.x-key", "a1.signing.secret"} {
			if o, ok := op(p, f); !ok || o != secrets.OpClear {
				t.Errorf("%s op %v (%v), want clear", f, o, ok)
			}
		}
	})
	t.Run("f X-Key renamed", func(t *testing.T) {
		settings := strings.Replace(echoSettings, `{"name":"X-Key","secretValue":{"set":true}}`, `{"name":"X-Other"}`, 1)
		_, err := prepare(body(a1(settings)), "", storedA1(t))
		if fs := fieldsOf(t, err); !hasField(fs, s+"/headers/1/value", "contact.headers.value.invalid") {
			t.Errorf("fields %v, want %s/headers/1/value", fs, s)
		}
		// The inputs of a refused body are not applied; the clear is checked on a valid rename.
		settings = strings.Replace(echoSettings, `{"name":"X-Key","secretValue":{"set":true}}`, `{"name":"X-Other","secretValue":{"value":"v2"}}`, 1)
		p, err := prepare(body(a1(settings)), "", storedA1(t))
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		if o, ok := op(p, "a1.header.x-key"); !ok || o != secrets.OpClear {
			t.Errorf("a1.header.x-key op %v (%v), want clear", o, ok)
		}
	})
	t.Run("g kind changed", func(t *testing.T) {
		// #574 §4.2: a stored uid keeps its kind; changing it is remove + a new uid.
		_, err := prepare(body(`[{"uid":"a1","kind":"fake","settings":{"token":{"set":true}}}]`), "", storedA1(t))
		if fs := fieldsOf(t, err); !hasField(fs, "/integrations/0/kind", "contact.integrations.kind.immutable") {
			t.Errorf("fields %v, want /integrations/0/kind contact.integrations.kind.immutable", fs)
		}
		p, err := prepare(body(`[{"uid":"a2","kind":"fake","settings":{"token":{"value":"t0123456789"}}}]`), "", storedA1(t))
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		for _, f := range []string{"a1.url", "a1.header.x-key", "a1.signing.secret"} {
			if o, ok := op(p, f); !ok || o != secrets.OpClear {
				t.Errorf("%s op %v (%v), want clear", f, o, ok)
			}
		}
	})
	t.Run("h value and keep", func(t *testing.T) {
		settings := strings.Replace(echoSettings, `{"set":true,"last4":"om/x","rotated_at":"2026-12-03T12:00:00Z"}`, `{"value":"https://hook.example.test/x","keep":true}`, 1)
		_, err := prepare(body(a1(settings)), "", storedA1(t))
		if fs := fieldsOf(t, err); !hasField(fs, s+"/url", "secret.invalid_form") {
			t.Errorf("fields %v, want %s/url secret.invalid_form", fs, s)
		}
	})
	t.Run("i ref at /tls", func(t *testing.T) {
		settings := strings.Replace(echoSettings, `"signing"`, `"tls":{"ref":"01890000-0000-7000-8000-0000000000a9"},"signing"`, 1)
		_, err := prepare(body(a1(settings)), "", storedA1(t))
		if fs := fieldsOf(t, err); !hasField(fs, s+"/tls", "secret.inactive") {
			t.Errorf("fields %v, want %s/tls secret.inactive", fs, s)
		}
	})
}

var generatedUID = regexp.MustCompile(`^[0-9a-z]{8}$`)

// TestContactPointBodyRules (#600 §3.4, T11-005): each rule refused at its pointer with its key,
// every failure of a body in one FieldsError, and the delivery defaults.
func TestContactPointBodyRules(t *testing.T) {
	const url = `{"url":{"value":"https://hook.example.test/x"}}`
	hook := func(extra string) string {
		return `[{"uid":"a1","kind":"webhook"` + extra + `,"settings":` + url + `}]`
	}
	cases := []struct {
		name, body, path, pointer, key string
	}{
		{"unknown member", `{"name":"n","integrations":[],"color":"red"}`, "", "/color", "contact.body.unknown"},
		{"unknown delivery member", `{"name":"n","integrations":[],"delivery":{"retries":1,"x":1}}`, "", "/delivery/x", "contact.body.unknown"},
		{"unknown integration member", `{"name":"n","integrations":` + hook(`,"x":1`) + `}`, "", "/integrations/0/x", "contact.body.unknown"},
		{"inactive token", `{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":{"url":{"value":"https://hook.example.test/x"},"auth":{"kind":"none","token":{"value":"t0123456789"}}}}]}`,
			"", "/integrations/0/settings/auth/token", "secret.inactive"},
		{"uid pattern", `{"uid":"A_B","name":"n","integrations":[]}`, "", "/uid", "contact.uid.invalid"},
		{"uid not the path", `{"uid":"other","name":"n","integrations":[]}`, "cp", "/uid", "contact.uid.invalid"},
		{"name empty", `{"name":"","integrations":[]}`, "", "/name", "contact.name.invalid"},
		{"name absent", `{"integrations":[]}`, "", "/name", "contact.name.invalid"},
		{"name 101 runes", `{"name":"` + strings.Repeat("é", 101) + `","integrations":[]}`, "", "/name", "contact.name.invalid"},
		{"name Cc", `{"name":"a\u0007b","integrations":[]}`, "", "/name", "contact.name.invalid"},
		{"retries 11", `{"name":"n","integrations":[],"delivery":{"retries":11}}`, "", "/delivery/retries", "contact.delivery.retries.invalid"},
		{"timeout 0", `{"name":"n","integrations":[],"delivery":{"timeoutSeconds":0}}`, "", "/delivery/timeoutSeconds", "contact.delivery.timeoutSeconds.invalid"},
		{"timeout 31", `{"name":"n","integrations":[],"delivery":{"timeoutSeconds":31}}`, "", "/delivery/timeoutSeconds", "contact.delivery.timeoutSeconds.invalid"},
		{"sendResolved string", `{"name":"n","integrations":[],"delivery":{"sendResolved":"yes"}}`, "", "/delivery/sendResolved", "contact.delivery.sendResolved.invalid"},
		{"21 integrations", `{"name":"n","integrations":[` + strings.TrimSuffix(strings.Repeat(`{"kind":"webhook","settings":`+url+`},`, 21), ",") + `]}`,
			"", "/integrations", "contact.integrations.invalid"},
		{"integrations absent", `{"name":"n"}`, "", "/integrations", "contact.integrations.invalid"},
		{"integration uid pattern", `{"name":"n","integrations":[{"uid":"-a","kind":"webhook","settings":` + url + `}]}`, "", "/integrations/0/uid", "contact.integrations.uid.invalid"},
		{"integration uid duplicate", `{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":` + url + `},{"uid":"a1","kind":"webhook","settings":` + url + `}]}`,
			"", "/integrations/1/uid", "contact.integrations.uid.invalid"},
		{"kind unknown", `{"name":"n","integrations":[{"uid":"a1","kind":"pager","settings":{}}]}`, "", "/integrations/0/kind", "contact.integrations.kind.invalid"},
		{"slot input", `{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":{"url":{"value":""}}}]}`, "", "/integrations/0/settings/url", "secret.empty"},
		{"config error", `{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":{"url":{"value":"http://hook.example.test/x"}}}]}`,
			"", "/integrations/0/settings/url", "contact.url.invalid"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := prepare([]byte(tc.body), tc.path, nil)
			if fs := fieldsOf(t, err); !hasField(fs, tc.pointer, tc.key) {
				t.Errorf("fields %v, want {%s %s}", fs, tc.pointer, tc.key)
			}
		})
	}
	t.Run("all failures at once", func(t *testing.T) {
		_, err := prepare([]byte(`{"name":"","integrations":[],"delivery":{"retries":-1},"x":1}`), "", nil)
		fs := fieldsOf(t, err)
		for _, want := range [][2]string{{"/name", "contact.name.invalid"}, {"/delivery/retries", "contact.delivery.retries.invalid"}, {"/x", "contact.body.unknown"}} {
			if !hasField(fs, want[0], want[1]) {
				t.Errorf("fields %v, want %v", fs, want)
			}
		}
	})
	t.Run("read-only members ignored", func(t *testing.T) {
		p, err := prepare([]byte(`{"uid":"cp","name":"n","integrations":[],"version":3,"etag":"3","createdAt":"2026-12-03T12:00:00Z","updatedAt":"2026-12-03T12:00:00Z"}`), "cp", nil)
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		if p.UID != "cp" {
			t.Errorf("uid %q, want cp", p.UID)
		}
	})
	t.Run("defaults", func(t *testing.T) {
		p, err := prepare([]byte(`{"name":"n","integrations":[{"kind":"webhook","settings":`+url+`}]}`), "", nil)
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		if p.Delivery != (core.ContactPointDelivery{Retries: 5, TimeoutSeconds: 10, SendResolved: true}) {
			t.Errorf("delivery %+v, want 5, 10, true", p.Delivery)
		}
		if p.IsDefault || p.Integrations[0].Disabled {
			t.Error("isDefault or disabled defaulted to true")
		}
		if !generatedUID.MatchString(p.Integrations[0].UID) {
			t.Errorf("generated integration uid %q, want 8 of [0-9a-z]", p.Integrations[0].UID)
		}
	})
}

// TestBodyDecoderLimits (#600 review r1): duplicates are refused, depth and size are bounded
// before any walk, field failures are capped, and a secret whose raw bytes are not UTF-8 is
// refused at its slot rather than sealed with replaced bytes.
func TestBodyDecoderLimits(t *testing.T) {
	const url = `"url":{"value":"https://hook.example.test/x"}`
	one := func(t *testing.T, body string) core.FieldIssue {
		t.Helper()
		_, err := prepare([]byte(body), "", nil)
		fs := fieldsOf(t, err)
		if len(fs) == 0 {
			t.Fatal("no field")
		}
		return fs[0]
	}
	t.Run("duplicate", func(t *testing.T) {
		f := one(t, `{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":{`+url+`,"auth":{"kind":"bearer","token":{"value":"tok-one-0123"}},"auth":{"kind":"none"}}}]}`)
		if f.Pointer != "/integrations/0/settings/auth" || f.Key != "contact.body.duplicate" {
			t.Errorf("field %+v", f)
		}
	})
	t.Run("depth", func(t *testing.T) {
		deep := strings.Repeat(`{"a":`, 20) + "1" + strings.Repeat("}", 20)
		f := one(t, `{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":{`+url+`,"tls":`+deep+`}}]}`)
		if f.Key != "contact.body.too_complex" {
			t.Errorf("field %+v", f)
		}
	})
	t.Run("nodes", func(t *testing.T) {
		f := one(t, `{"name":"n","integrations":[],"x":[`+strings.TrimSuffix(strings.Repeat("1,", maxNodes+1), ",")+`]}`)
		if f.Key != "contact.body.too_complex" {
			t.Errorf("field %+v", f)
		}
	})
	t.Run("issues capped", func(t *testing.T) {
		var b strings.Builder
		b.WriteString(`{"name":"n","integrations":[]`)
		for i := range 500 {
			fmt.Fprintf(&b, `,"%s%d":1`, strings.Repeat("k", 1000), i)
		}
		b.WriteString("}")
		_, err := prepare([]byte(b.String()), "", nil)
		fs := fieldsOf(t, err)
		if len(fs) > maxIssues {
			t.Errorf("%d fields, want at most %d", len(fs), maxIssues)
		}
		for _, f := range fs {
			if len(f.Pointer) > maxPointer {
				t.Errorf("pointer of %d bytes", len(f.Pointer))
			}
		}
	})
	t.Run("not utf8", func(t *testing.T) {
		body := `{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":{` + url + `,"auth":{"kind":"bearer","token":{"value":"tok-` + "\xff\xfe" + `-0123"}}}}]}`
		_, err := prepare([]byte(body), "", nil)
		if fs := fieldsOf(t, err); !hasField(fs, "/integrations/0/settings/auth/token", "secret.not_utf8") {
			t.Errorf("fields %v, want secret.not_utf8 at the token", fs)
		}
		_, err = prepare([]byte(`{"name":"n`+"\xff"+`","integrations":[]}`), "", nil)
		if fs := fieldsOf(t, err); !hasField(fs, "/name", "contact.body.not_utf8") {
			t.Errorf("fields %v, want /name contact.body.not_utf8", fs)
		}
	})
	t.Run("case alias", func(t *testing.T) {
		_, err := prepare([]byte(`{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":{`+url+`,"Auth":{"kind":"bearer","token":{"value":"tok-0123456789"}}}}]}`), "", nil)
		if fs := fieldsOf(t, err); !hasField(fs, "/integrations/0/settings/Auth", "contact.settings.unknown") {
			t.Errorf("fields %v, want /Auth contact.settings.unknown", fs)
		}
	})
}

// TestSettingsShapeOnWrite (#600 review r2): a create or a save with an explicit null where none
// is allowed, or a present object missing a required member, is refused before persistence;
// omitted optional settings stay accepted.
func TestSettingsShapeOnWrite(t *testing.T) {
	const s = "/integrations/0/settings"
	for _, stored := range [][]integ{nil, storedA1(t)} {
		for settings, want := range map[string]string{
			`{"url":{"set":true},"method":null}`:    s + "/method contact.method.invalid",
			`{"url":{"set":true},"maxAlerts":null}`: s + "/maxAlerts contact.maxAlerts.invalid",
			`{"url":{"set":true},"auth":{}}`:        s + "/auth/kind contact.auth.kind.invalid",
		} {
			if stored == nil {
				settings = strings.Replace(settings, `{"set":true}`, `{"value":"https://hook.example.test/x"}`, 1)
			}
			_, err := prepare(body(a1(settings)), "", stored)
			fs := fieldsOf(t, err)
			if len(fs) != 1 || fs[0].Pointer+" "+fs[0].Key != want {
				t.Errorf("stored %v, %s: %v, want [%s]", stored != nil, settings, fs, want)
			}
		}
	}
	if _, err := prepare(body(a1(`{"url":{"value":"https://hook.example.test/x"}}`)), "", nil); err != nil {
		t.Errorf("omitted optional settings: %v", err)
	}
}

// TestLongSharedKeyBounded (#600 review r2): thousands of descendants under one long key cost
// work bounded by the body, not by the key's length times the descendants.
func TestLongSharedKeyBounded(t *testing.T) {
	long := strings.Repeat("k", 100_000)
	var b strings.Builder
	b.WriteString(`{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":{"url":{"value":"https://hook.example.test/x"},"tls":{"` + long + `":{`)
	for i := range 5000 {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, `"m%d":{"value":"s"}`, i)
	}
	b.WriteString(`}}}}]}`)
	raw := []byte(b.String())
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	_, err := prepare(raw, "", nil)
	runtime.ReadMemStats(&after)
	fs := fieldsOf(t, err)
	if len(fs) != 1 || fs[0].Key != "contact.settings.unknown" || len(fs[0].Pointer) > maxPointer {
		t.Errorf("fields %d, first %+v; want one unknown member, pointer ≤ %d bytes", len(fs), fs[0], maxPointer)
	}
	if alloc := after.TotalAlloc - before.TotalAlloc; alloc > 64<<20 {
		t.Errorf("prepare allocated %d MiB for a %d KiB body, want under 64 MiB", alloc>>20, len(raw)>>10)
	}
}
