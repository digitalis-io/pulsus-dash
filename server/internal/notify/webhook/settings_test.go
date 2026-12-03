package webhook

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

const testPEMBad = "-----BEGIN CERTIFICATE-----\nnot a certificate\n-----END CERTIFICATE-----\n"

// TestWebhookValidate: each §3.6 violation is reported at its pointer with
// contact.<field path>.invalid.
func TestWebhookValidate(t *testing.T) {
	url := `"url":{"value":"https://hook.example.test/x"}`
	many := make([]string, 21)
	for i := range many {
		many[i] = fmt.Sprintf(`{"name":"X-H%d","value":"v"}`, i)
	}
	cases := []struct {
		name, settings, pointer, key string
	}{
		{"http url", `{"url":{"value":"http://hook.example.test/x"}}`, "/url", "contact.url.invalid"},
		{"userinfo", `{"url":{"value":"https://u:p@hook.example.test/x"}}`, "/url", "contact.url.invalid"},
		{"host header", `{` + url + `,"headers":[{"name":"Host","value":"x"}]}`, "/headers/0/name", "contact.headers.name.invalid"},
		{"bad name", `{` + url + `,"headers":[{"name":"X_A","value":"x"}]}`, "/headers/0/name", "contact.headers.name.invalid"},
		{"duplicate by case", `{` + url + `,"headers":[{"name":"X-A","value":"x"},{"name":"x-a","value":"y"}]}`, "/headers/1/name", "contact.headers.name.invalid"},
		{"authorization with auth", `{` + url + `,"auth":{"kind":"bearer","token":{"value":"t0123456789"}},"headers":[{"name":"Authorization","value":"x"}]}`, "/headers/0/name", "contact.headers.name.invalid"},
		{"CR", `{` + url + `,"headers":[{"name":"X-A","value":"a\rb"}]}`, "/headers/0/value", "contact.headers.value.invalid"},
		{"21 headers", `{` + url + `,"headers":[` + strings.Join(many, ",") + `]}`, "/headers", "contact.headers.invalid"},
		{"bad PEM", `{` + url + `,"tls":{"caCertPem":` + mustJSON(testPEMBad) + `}}`, "/tls/caCertPem", "contact.tls.caCertPem.invalid"},
		{"short secret", `{` + url + `,"signing":{"secret":{"value":"8bytes!!"}}}`, "/signing/secret", "contact.signing.secret.invalid"},
		// Secret-bearing fields the auth kind does not use (#600 plan review): refused by the shape
		// check (#600 review r3), null included.
		{"inactive token, kind none", `{` + url + `,"auth":{"kind":"none","token":{"value":"t0123456789"}}}`, "/auth/token", "secret.inactive"},
		{"inactive token, kind basic", `{` + url + `,"auth":{"kind":"basic","username":"u","password":{"value":"pw"},"token":{"value":"t0123456789"}}}`, "/auth/token", "secret.inactive"},
		{"inactive password, kind none", `{` + url + `,"auth":{"kind":"none","password":{"value":"pw"}}}`, "/auth/password", "secret.inactive"},
		{"inactive password, kind bearer", `{` + url + `,"auth":{"kind":"bearer","token":{"value":"t0123456789"},"password":{"ref":"01890000-0000-7000-8000-0000000000a2"}}}`, "/auth/password", "secret.inactive"},
		// Signing-header collisions (review r1 #6), case-insensitive.
		{"signing headers equal", `{` + url + `,"signing":{"secret":{"value":"0123456789abcdef"},"header":"X-Sig","timestampHeader":"x-sig"}}`, "/signing/timestampHeader", "contact.signing.timestampHeader.invalid"},
		{"signing header default timestamp", `{` + url + `,"signing":{"secret":{"value":"0123456789abcdef"},"header":"x-pulsus-timestamp"}}`, "/signing/timestampHeader", "contact.signing.timestampHeader.invalid"},
		{"signing Idempotency-Key", `{` + url + `,"signing":{"secret":{"value":"0123456789abcdef"},"header":"idempotency-key"}}`, "/signing/header", "contact.signing.header.invalid"},
		{"signing Authorization", `{` + url + `,"signing":{"secret":{"value":"0123456789abcdef"},"timestampHeader":"Authorization"}}`, "/signing/timestampHeader", "contact.signing.timestampHeader.invalid"},
		{"signing Content-Type", `{` + url + `,"signing":{"secret":{"value":"0123456789abcdef"},"header":"CONTENT-TYPE"}}`, "/signing/header", "contact.signing.header.invalid"},
		{"signing custom header", `{` + url + `,"headers":[{"name":"X-Team","value":"sre"}],"signing":{"secret":{"value":"0123456789abcdef"},"timestampHeader":"x-team"}}`, "/signing/timestampHeader", "contact.signing.timestampHeader.invalid"},
	}
	n := New(Options{})
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := n.Validate(json.RawMessage(tc.settings))
			var ce *notify.ConfigError
			if !errors.As(err, &ce) {
				t.Fatalf("Validate = %v, want *notify.ConfigError", err)
			}
			found := false
			for _, f := range ce.Fields {
				if f.Pointer == tc.pointer && f.MessageKey == tc.key {
					found = true
				}
			}
			if !found {
				t.Errorf("fields %+v, want {%s %s}", ce.Fields, tc.pointer, tc.key)
			}
		})
	}
	if err := n.Validate(json.RawMessage(`{` + url + `,"headers":[{"name":"X-Team","value":"sre"}],"signing":{"secret":{"value":"0123456789abcdef"}}}`)); err != nil {
		t.Errorf("valid settings: %v", err)
	}
}

func mustJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// TestWebhookSecretSlots (#600 §3.2, T18-020): the slots follow the settings' shape and never
// their content.
func TestWebhookSecretSlots(t *testing.T) {
	cases := []struct {
		name, settings string
		want           []notify.SecretSlot
	}{
		{"full", `{"url":{"value":"https://hook.example.test/x"},"headers":[{"name":"X-Team","value":"sre"},{"name":"X-Key","secretValue":{"value":"k"}}],` +
			`"auth":{"kind":"basic","username":"u","password":{"value":"p"}},"signing":{"secret":{"value":"0123456789abcdef"}}}`,
			[]notify.SecretSlot{{Pointer: "/url", Key: "url"}, {Pointer: "/headers/1/secretValue", Key: "header.x-key"},
				{Pointer: "/auth/password", Key: "auth.password"}, {Pointer: "/signing/secret", Key: "signing.secret"}}},
		{"bearer", `{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"},"auth":{"kind":"bearer","token":{"set":true}}}`,
			[]notify.SecretSlot{{Pointer: "/url", Key: "url"}, {Pointer: "/auth/token", Key: "auth.token"}}},
		{"signing null", `{"url":{"value":"https://hook.example.test/x"},"signing":null}`,
			[]notify.SecretSlot{{Pointer: "/url", Key: "url"}}},
		{"header name only", `{"headers":[{"name":"X-A"}]}`,
			[]notify.SecretSlot{{Pointer: "/url", Key: "url"}, {Pointer: "/headers/0/secretValue", Key: "header.x-a"}}},
		{"slots holding 7", `{"url":7,"auth":{"kind":"bearer","token":7},"signing":{"secret":7}}`,
			[]notify.SecretSlot{{Pointer: "/url", Key: "url"}, {Pointer: "/auth/token", Key: "auth.token"}, {Pointer: "/signing/secret", Key: "signing.secret"}}},
	}
	l, ok := any(New(Options{})).(notify.SecretLayout)
	if !ok {
		t.Fatal("the webhook notifier is not a notify.SecretLayout")
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := l.SecretSlots(json.RawMessage(tc.settings))
			if err != nil {
				t.Fatalf("SecretSlots: %v", err)
			}
			sortSlots(got)
			sortSlots(tc.want)
			if fmt.Sprint(got) != fmt.Sprint(tc.want) {
				t.Errorf("slots %v, want %v", got, tc.want)
			}
		})
	}
	if _, err := l.SecretSlots(json.RawMessage(`[1]`)); err == nil {
		t.Error("SecretSlots of a non-object: no error")
	}
}

func sortSlots(s []notify.SecretSlot) {
	sort.Slice(s, func(i, j int) bool { return s[i].Pointer < s[j].Pointer })
}

// TestWebhookExactNames (#600 review r1): a member name that is not exact (a case variant Go's
// decoder would accept and let shadow the real member, or an unknown one) is refused at its
// pointer, at any depth.
func TestWebhookExactNames(t *testing.T) {
	url := `"url":{"value":"https://hook.example.test/x"}`
	cases := map[string]string{
		`{"URL":{"value":"https://hook.example.test/x"}}`:                                                                         "/URL",
		`{` + url + `,"Auth":{"kind":"bearer","token":{"value":"t0123456789"}},"auth":{"kind":"none"}}`:                           "/Auth",
		`{` + url + `,"auth":{"kind":"bearer","Token":{"value":"t0123456789"},"token":{"value":"t2"}}}`:                           "/auth/Token",
		`{"url":{"Value":"https://hook.example.test/x"}}`:                                                                         "/url/Value",
		`{` + url + `,"headers":[{"name":"X-A","SecretValue":{"value":"v"}}]}`:                                                    "/headers/0/SecretValue",
		`{` + url + `,"signing":{"Secret":{"value":"0123456789abcdef"},"secret":{"ref":"01890000-0000-7000-8000-0000000000a1"}}}`: "/signing/Secret",
		`{` + url + `,"tls":{"caCertPem":"","x":{"deep":{"deeper":1}}}}`:                                                          "/tls/x",
	}
	n := New(Options{})
	for settings, ptr := range cases {
		err := n.Validate(json.RawMessage(settings))
		var ce *notify.ConfigError
		if !errors.As(err, &ce) {
			t.Errorf("%s: Validate = %v, want a ConfigError", settings, err)
			continue
		}
		found := false
		for _, f := range ce.Fields {
			found = found || (f.Pointer == ptr && f.MessageKey == "contact.settings.unknown")
		}
		if !found {
			t.Errorf("%s: fields %v, want %s contact.settings.unknown", settings, ce.Fields, ptr)
		}
	}
}

// TestWebhookShape (#600 review r2): explicit types and nulls, required members of a present
// object, and the header cap are checked before anything else; omitted optional members pass.
func TestWebhookShape(t *testing.T) {
	url := `"url":{"value":"https://hook.example.test/x"}`
	cases := map[string]string{
		`{` + url + `,"method":null}`:                                                 "/method contact.method.invalid",
		`{` + url + `,"maxAlerts":null}`:                                              "/maxAlerts contact.maxAlerts.invalid",
		`{` + url + `,"maxAlerts":"5"}`:                                               "/maxAlerts contact.maxAlerts.invalid",
		`{` + url + `,"auth":{}}`:                                                     "/auth/kind contact.auth.kind.invalid",
		`{` + url + `,"auth":null}`:                                                   "/auth contact.auth.invalid",
		`{` + url + `,"headers":null}`:                                                "/headers contact.headers.invalid",
		`{` + url + `,"headers":[{"secretValue":{"value":"v"}}]}`:                     "/headers/0/name contact.headers.name.invalid",
		`{` + url + `,"method":""}`:                                                   "/method contact.method.invalid",
		`{` + url + `,"method":"post"}`:                                               "/method contact.method.invalid",
		`{` + url + `,"auth":{"kind":""}}`:                                            "/auth/kind contact.auth.kind.invalid",
		`{` + url + `,"auth":{"kind":"none","token":null}}`:                           "/auth/token secret.inactive",
		`{` + url + `,"auth":{"kind":"bearer","password":null,"token":{"set":true}}}`: "/auth/password secret.inactive",
		`{` + url + `,"headers":[{"name":"X-A","value":"v","secretValue":null}]}`:     "/headers/0/secretValue secret.inactive",
		`{` + url + `,"tls":{"caCertPem":null}}`:                                      "/tls/caCertPem contact.tls.caCertPem.invalid",
		`{` + url + `,"tls":{"x":{"y":{"value":"s"}}}}`:                               "/tls/x contact.settings.unknown",
		`{` + url + `,"tls":{"ref":"01890000-0000-7000-8000-0000000000a1"}}`:          "/tls secret.inactive",
	}
	many := make([]string, 25)
	for i := range many {
		many[i] = fmt.Sprintf(`{"name":"X-H%d","value":"v"}`, i)
	}
	cases[`{`+url+`,"headers":[`+strings.Join(many, ",")+`]}`] = "/headers contact.headers.invalid"
	n := New(Options{})
	for settings, want := range cases {
		got := n.CheckShape(json.RawMessage(settings))
		if len(got) != 1 || got[0].Pointer+" "+got[0].MessageKey != want {
			t.Errorf("%.80s: %v, want [%s]", settings, got, want)
		}
	}
	for _, ok := range []string{`{` + url + `}`, `{` + url + `,"signing":null,"tls":null}`, `{"auth":{"kind":"bearer","token":{"set":true}},"signing":{"header":"X-Sig"}}`} {
		if got := n.CheckShape(json.RawMessage(ok)); len(got) != 0 {
			t.Errorf("%s: %v, want none", ok, got)
		}
	}
}
