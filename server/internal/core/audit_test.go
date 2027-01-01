package core

import (
	"strings"
	"testing"
)

// unit:audit-mask (T11-017): the addresses of a contact point go by their place, whatever their form and however the patch is cut; in every
// other diff an address goes by its look, and nothing else changes.
func TestMaskAuditDiff(t *testing.T) {
	const m = `"[redacted-email]"`
	for _, tc := range []struct{ name, kind, in, want string }{
		{"a whole contact point", "contact_point",
			`[{"op":"add","path":"","value":{"integrations":[{"kind":"email","settings":{"auth":{"password":{"set":true},"username":"root"},"cc":["\"Ada Lovelace\" <ada@example.test>"],"from":"ops@[192.0.2.1]","port":25,"to":["root@mailhost","\"a b\"@example.test"]},"uid":"m"}],"name":"Mail"}}]`,
			`[{"op":"add","path":"","value":{"integrations":[{"kind":"email","settings":{"auth":{"password":{"set":true},"username":` + m + `},"cc":[` + m + `],"from":` + m + `,"port":25,"to":[` + m + `,` + m + `]},"uid":"m"}],"name":"Mail"}}]`},
		{"an integration replaced", "contact_point", `[{"op":"replace","path":"/integrations/0","value":{"settings":{"email":"root@jira","url":"https://jira.example.test"}}}]`,
			`[{"op":"replace","path":"/integrations/0","value":{"settings":{"email":` + m + `,"url":"https://jira.example.test"}}}]`},
		{"one address", "contact_point", `[{"op":"test","path":"/integrations/0/settings/to/1","value":"root@old"},{"op":"replace","path":"/integrations/0/settings/to/1","value":"root@new"}]`,
			`[{"op":"test","path":"/integrations/0/settings/to/1","value":` + m + `},{"op":"replace","path":"/integrations/0/settings/to/1","value":` + m + `}]`},
		{"the account alone, without an @", "contact_point", `[{"op":"replace","path":"/integrations/2/settings/auth/username","value":"ada"}]`,
			`[{"op":"replace","path":"/integrations/2/settings/auth/username","value":` + m + `}]`},
		{"what a secret is bound to", "contact_point",
			`[{"op":"add","path":"","value":{"integrations":[{"settings":{"auth":{"relay":"v2:0a","username":"ada"}}},{"settings":{"binding":"v1:0b"}}]}},{"op":"replace","path":"/integrations/0/settings/auth/relay","value":"v2:0c"},{"op":"remove","path":"/integrations/1/settings/binding"}]`,
			`[{"op":"add","path":"","value":{"integrations":[{"settings":{"auth":{"relay":"[redacted-hash]","username":` + m + `}}},{"settings":{"binding":"[redacted-hash]"}}]}},{"op":"replace","path":"/integrations/0/settings/auth/relay","value":"[redacted-hash]"},{"op":"remove","path":"/integrations/1/settings/binding"}]`},
		{"the same names elsewhere", "contact_point", `[{"op":"replace","path":"/name","value":"to"},{"op":"add","path":"/templates/from","value":"x"},{"op":"remove","path":"/integrations/0/settings/to/1"}]`, ""},
		{"a test message", "contact_point", `{"integration":"to","job":"j","kind":"email"}`, ""},
		{"the same place in another kind", "board", `[{"op":"add","path":"/integrations/0/settings/to","value":"ada"}]`, ""},
		{"by its look", "board", `[{"op":"add","path":"/panels/0/title","value":"ask ada@example.test, or ben.b+1@mail.example.test"}]`,
			`[{"op":"add","path":"/panels/0/title","value":"ask [redacted-email], or [redacted-email]"}]`},
		{"in a path and a name", "board", `[{"op":"add","path":"/x/ada@example.test","value":{"ada@example.test":1,"ben@example.test":2}}]`,
			`[{"op":"add","path":"/x/[redacted-email]","value":{"[redacted-email]":1,"[redacted-email] 2":2}}]`},
		{"escaped", "board", `[{"op":"add","path":"/t","value":"ada\u0040example.test"}]`, `[{"op":"add","path":"/t","value":` + m + `}]`},
		{"queries and numbers", "board", `[{"op":"add","path":"/q","value":{"a":"rate(x[5m] @ end()) < 1 && up @ 1609746000.5","max":1.0,"n":12345678901234567890}}]`, ""},
		{"nothing", "board", "", ""},
	} {
		if tc.want == "" {
			tc.want = tc.in
		}
		got, err := MaskAuditDiff(tc.kind, []byte(tc.in))
		if err != nil || string(got) != tc.want {
			t.Errorf("%s:\n%s, %v\nwant\n%s", tc.name, got, err, tc.want)
		}
		if again, err := MaskAuditDiff(tc.kind, got); err != nil || string(again) != string(got) {
			t.Errorf("%s, masked again: %s, %v", tc.name, again, err)
		}
	}
	if got, err := MaskAuditDiff("board", nil); got != nil || err != nil {
		t.Errorf("no diff: %q, %v", got, err)
	}
	if got, err := MaskAuditDiff("board", []byte(`{"a":"ada@example.test"`)); err == nil {
		t.Errorf("half a document: %s", got)
	}
}

// AuditActions has each action once, with a kind of resource and a kind of change.
func TestAuditActionsList(t *testing.T) {
	changes := map[AuditChange]int{}
	seen := map[string]bool{}
	for _, a := range AuditActions {
		if seen[a.Name] || a.Resource == "" || strings.HasPrefix(a.Name, "test") {
			t.Errorf("%+v", a)
		}
		seen[a.Name] = true
		changes[a.Change]++
	}
	for _, c := range []AuditChange{"create", "change", "delete", "restore", "alert", "access", "system"} {
		if changes[c] == 0 {
			t.Errorf("no action of %s", c)
		}
	}
	if len(changes) != 7 {
		t.Errorf("changes: %v", changes)
	}
}
