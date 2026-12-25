package jira

import (
	"encoding/json"
	"errors"
	"maps"
	"strconv"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

const (
	siteURL   = "https://your-site.example.test"
	testToken = "ATATT-0123456789+/=abc"
)

var (
	ref   = map[string]any{"ref": "01890000-0000-7000-8000-0000000000aa"}
	typed = map[string]any{"value": testToken}
)

// with is a valid Cloud integration's settings with changes; a nil value takes a member out.
func with(changes map[string]any) map[string]any {
	m := map[string]any{"deployment": "cloud", "url": siteURL, "email": "alerts@example.test", "token": ref, "project": "OPS", "issueType": "Task", "resolvedStatus": "Done"}
	maps.Copy(m, changes)
	maps.DeleteFunc(m, func(_ string, v any) bool { return v == nil })
	return m
}

func raw(m map[string]any) json.RawMessage {
	b, _ := json.Marshal(m)
	return b
}

func fields(t *testing.T, o Options, m map[string]any) []notify.FieldError {
	t.Helper()
	err := New(o).Validate(raw(m))
	if err == nil {
		return nil
	}
	var ce *notify.ConfigError
	if !errors.As(err, &ce) {
		t.Fatalf("Validate(%.200s) = %v, want *notify.ConfigError", raw(m), err)
	}
	return ce.Fields
}

func extra(k, v string) []any { return []any{map[string]any{"key": k, "value": v}} }

// TestJiraSettings (ALR-062, T18-021, #757 §3.4): every rule, valid and invalid, at its own pointer; http
// only when the egress policy takes it.
func TestJiraSettings(t *testing.T) {
	many := func(n int) []any {
		var out []any
		for i := range n {
			out = append(out, map[string]any{"key": "customfield_" + strconv.Itoa(i), "value": "x"})
		}
		return out
	}
	for name, c := range map[string]map[string]any{
		"cloud": nil, "deployment left out": {"deployment": nil}, "typed token": {"token": typed},
		"scoped token's URL": {"url": "https://api.atlassian.com/ex/jira/11111111-2222-3333-4444-555555555555"},
		"data center":        {"deployment": "datacenter", "email": nil, "url": "https://jira.example.test/jira/"},
		"priority":           {"priority": "auto"}, "own priority": {"priority": "none", "extraFields": extra("priority", `{"name":"P1"}`)},
		"extra": {"extraFields": extra("customfield_10042", `{"value":"Platform"}`)}, "twenty": {"extraFields": many(20)},
		"longest names": {"issueType": strings.Repeat("é", 255), "resolvedStatus": strings.Repeat("s", 255), "token": map[string]any{"value": strings.Repeat("~", 1024)}},
	} {
		if f := fields(t, Options{}, with(c)); f != nil {
			t.Errorf("%s: %+v, want valid", name, f)
		}
	}
	type bad struct {
		change  map[string]any
		pointer string
		key     string
	}
	var cases []bad
	add := func(pointer, key string, vs ...any) {
		for _, v := range vs {
			cases = append(cases, bad{map[string]any{pointer[1:]: v}, pointer, "contact." + key + ".invalid"})
		}
	}
	add("/deployment", "deployment", "server", "", 5)
	add("/url", "url", nil, "", "http://your-site.example.test", "your-site.example.test", "https://", "https://u:p@a.test", siteURL+" ", siteURL+"?x=1", siteURL+"?",
		siteURL+"#x", siteURL+"#", "https://a.test/"+strings.Repeat("a", 2048))
	add("/email", "email", nil, "", "a", "a@b@c", "a:b@c", "a\n@c", "@", strings.Repeat("a", 250)+"@b.cc")
	for _, v := range []string{"", "a b", "é", "a\nb", strings.Repeat("a", 1025)} {
		add("/token", "token", map[string]any{"value": v})
	}
	add("/token", "token", nil)
	add("/project", "project", nil, "", "ops", "O", "1OPS", "OPS-1", "O"+strings.Repeat("P", 255))
	add("/priority", "priority", "high", "")
	add("/issueType", "issueType", nil, "", "a\nb", strings.Repeat("é", 256))
	add("/resolvedStatus", "resolvedStatus", nil, "", "a\tb", strings.Repeat("s", 256))
	add("/extraFields", "extraFields", many(21))
	cases = append(cases, bad{map[string]any{"deployment": "datacenter"}, "/email", "contact.email.invalid"})
	for _, k := range []string{"", "customfield_", "customfield_12345678901", "a b", "a1", strings.Repeat("a", 65), "project", "issuetype", "summary", "description", "labels", "priority"} {
		cases = append(cases, bad{map[string]any{"extraFields": extra(k, "x")}, "/extraFields/0/key", "contact.extraFields.key.invalid"})
	}
	cases = append(cases, bad{map[string]any{"extraFields": append(extra("duedate", "x"), extra("duedate", "y")...)}, "/extraFields/1/key", "contact.extraFields.key.invalid"},
		bad{map[string]any{"extraFields": extra("duedate", "")}, "/extraFields/0/value", "contact.extraFields.value.invalid"},
		bad{map[string]any{"extraFields": extra("duedate", strings.Repeat("a", 1025))}, "/extraFields/0/value", "contact.extraFields.value.invalid"})
	for _, c := range cases {
		if f := fields(t, Options{}, with(c.change)); len(f) != 1 || f[0] != (notify.FieldError{Pointer: c.pointer, MessageKey: c.key}) {
			t.Errorf("%.120v: %+v, want %s at %s", c.change, f, c.key, c.pointer)
		}
	}
	plain := with(map[string]any{"url": "http://jira.example.test"})
	if f := fields(t, Options{AllowHTTP: true}, plain); f != nil {
		t.Errorf("http with AllowHTTP: %+v, want valid", f)
	}
	n := New(Options{})
	for _, s := range []string{`{"URL":"x"}`, string(raw(with(map[string]any{"labels": "x"}))), string(raw(with(map[string]any{"url": ref}))), `null`, `[]`} {
		if n.Validate(json.RawMessage(s)) == nil {
			t.Errorf("%.80s: valid, want its shape refused", s)
		}
	}
	slots, err := n.SecretSlots(raw(with(nil)))
	if err != nil || len(slots) != 1 || slots[0] != (notify.SecretSlot{Pointer: "/token", Key: "token"}) {
		t.Errorf("slots %+v, %v; want [{/token token}]", slots, err)
	}
	if refs, err := n.SecretRefs(raw(with(nil))); err != nil || len(refs) != 1 || refs["token"].String() != ref["ref"] {
		t.Errorf("refs %v, %v", refs, err)
	}
	if _, err := n.SecretRefs(raw(with(map[string]any{"token": typed}))); err == nil {
		t.Error("refs of an unsealed token, want an error")
	}
	if n.IncidentKeyPrefix() != "jira" || !n.Caps().Resolve {
		t.Errorf("prefix %q, caps %+v; want jira, and that it resolves", n.IncidentKeyPrefix(), n.Caps())
	}
	if h := n.HostOf(raw(with(map[string]any{"url": "https://Your-Site.example.test:8443/x"})), nil); h != "your-site.example.test" {
		t.Errorf("host %q", h)
	}
}

// TestJiraBind (T18-030, #757 §3.4): a token belongs to its URL, deployment and email. A kept one is refused
// when one of them changed, however the URL is written; stored settings that were changed elsewhere are not
// bound; a client's own binding is never kept.
func TestJiraBind(t *testing.T) {
	n := New(Options{})
	stored := with(nil)
	stored["token"] = typed
	if bad := n.BindSecrets(stored, nil); len(bad) > 0 || stored["binding"] == nil {
		t.Fatalf("a typed token: %+v, binding %v; want one recorded", bad, stored["binding"])
	}
	stored["token"] = ref
	for name, c := range map[string]struct {
		change map[string]any
		bad    bool
	}{
		"same": {nil, false}, "another project": {map[string]any{"project": "X1"}, false}, "deployment left out": {map[string]any{"deployment": nil}, false},
		"the URL written otherwise": {map[string]any{"url": "HTTPS://Your-Site.example.test/"}, false},
		"another URL":               {map[string]any{"url": "https://other.example.test"}, true}, "another path": {map[string]any{"url": siteURL + "/x"}, true},
		"another email": {map[string]any{"email": "b@example.test"}, true}, "another deployment": {map[string]any{"deployment": "datacenter", "email": nil}, true},
		"another URL, typed": {map[string]any{"url": "https://other.example.test", "token": typed}, false},
	} {
		in := with(c.change)
		in["binding"] = "v1:mine"
		bad := n.BindSecrets(in, stored)
		if (len(bad) != 0) != c.bad || c.bad && bad[0] != (notify.FieldError{Pointer: "/token", MessageKey: "contact.secret.rebind_required"}) {
			t.Errorf("%s: %+v, want refused %v", name, bad, c.bad)
		}
		if in["binding"] == "v1:mine" {
			t.Errorf("%s: a client's binding is kept", name)
		}
		if !c.bad && !n.SecretsBound(raw(in)) {
			t.Errorf("%s: saved, but not bound", name)
		}
	}
	if bad := n.BindSecrets(with(nil), with(nil)); len(bad) == 0 {
		t.Error("a token kept without a stored binding, want it refused")
	}
	moved := maps.Clone(stored)
	moved["url"] = "https://other.example.test"
	if !n.SecretsBound(raw(stored)) || n.SecretsBound(raw(moved)) {
		t.Error("stored settings: want them bound, and not after the URL moved")
	}
	place := func(u string) string { return n.TicketPlace(raw(with(map[string]any{"url": u}))) }
	if a := place("https://A.test/"); a == "" || a != place("https://a.test") || a == place("https://b.test") || a == place("https://a.test/jira") ||
		place("https://a.test/Jira") == place("https://a.test/jira") {
		t.Errorf("places %q, %q, %q", a, place("https://a.test"), place("https://a.test/jira"))
	}
}
