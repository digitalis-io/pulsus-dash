package auditlog

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// unit:audit-copy-line (ENT-019): each field of a line, none that is empty, and no e-mail address, also where the page doesn't mask one.
func TestCopyLineFields(t *testing.T) {
	id := func(n byte) uuid.UUID { return uuid.UUID{15: n} }
	yes := true
	at := time.Date(2026, 12, 27, 9, 0, 0, 123456000, time.UTC)
	facts := func(n int) []byte {
		items := make([]string, n)
		for i := range items {
			items[i] = fmt.Sprintf(`{"what":"panel","did":"change","name":"%d"}`, i)
		}
		return []byte(`{"items":[` + strings.Join(items, ",") + `],"more":1}`)
	}
	v := core.AuditView{AuditEvent: core.AuditEvent{ID: id(1), At: at, Action: "board.delete", ResourceKind: "board", ResourceID: "checkout", RequestID: "r-1", Subject: id(4), Version: 12, Diff: []byte(`{"secret":"diff"}`),
		Actor: core.Actor{Kind: core.ActorUser, ID: id(2), Name: "Ada <ada@example.org>", Token: id(3), TokenName: "ci", Address: netip.MustParseAddr("192.0.2.7")}},
		Change: core.AuditDelete, Name: "Checkout", Exists: &yes, Owner: &core.AuditOwner{ID: id(5), Name: "Ben"}, HasDiff: true, Facts: facts(1), Values: []byte(`{"a":"x@example.org"}`)}
	u := func(n int) string { return fmt.Sprintf("00000000-0000-0000-0000-%012d", n) }
	line := func(v core.AuditView) (out map[string]any) {
		t.Helper()
		s, err := copyLine(v, core.OrgID(id(9)), []byte{0xa5, 0xd1})
		if err != nil || json.Unmarshal([]byte(s), &out) != nil || strings.ContainsAny(s, "\n") || strings.Contains(s, "@") || strings.Contains(s, "diff\"}") {
			t.Fatalf("%v: %s", err, s)
		}
		return out
	}
	same := func(got map[string]any, want string) {
		t.Helper()
		g, _ := json.Marshal(got)
		var w any
		if err := json.Unmarshal([]byte(want), &w); err != nil {
			t.Fatal(err)
		}
		if b, _ := json.Marshal(w); string(g) != string(b) {
			t.Errorf("a line\n%s, want\n%s", g, b)
		}
	}
	same(line(v), `{"id":"1798362000123456","at":"2026-12-27T09:00:00.123456Z","org":"`+u(9)+`","action":"board.delete","change":"delete","text":"Deleted the board Checkout","who":"Ada <[redacted-email]>","who_kind":"user","who_id":"`+u(2)+`",
		"token":"ci","token_id":"`+u(3)+`","address":"192.0.2.7","kind":"board","name":"Checkout","resource":"checkout","subject":"`+u(4)+`","owner":"Ben","version":12,"values":{"a":"[redacted-email]"},
		"facts":{"items":[{"what":"panel","did":"change","name":"0"}],"more":1},"has_diff":true,"request_id":"r-1","hash":"a5d1"}`)
	same(line(core.AuditView{AuditEvent: core.AuditEvent{At: at.Truncate(time.Second), Action: "sign_in.refused", Actor: core.Actor{Kind: core.ActorNobody}}, Change: core.AuditAccess, Values: []byte(`{"count":31}`)}),
		`{"id":"1798362000000000","at":"2026-12-27T09:00:00.000000Z","org":"`+u(9)+`","action":"sign_in.refused","change":"access","text":"31 sign-ins with an unknown e-mail were refused","who_kind":"nobody","values":{"count":31},"count":31,"hash":"a5d1"}`)
	v.Facts = facts(60)
	if got := line(v); len(got["facts"].(map[string]any)["items"].([]any)) != 50 || got["facts"].(map[string]any)["more"] != 11.0 || got["facts_left_out"] != nil {
		t.Errorf("60 facts: %v", got["facts"])
	}
	v.Facts = []byte(`{"items":[{"what":"title","did":"change","to":"` + strings.Repeat("x", 4096) + `"}],"more":0}`)
	if got := line(v); got["facts"] != nil || got["facts_left_out"] != true {
		t.Errorf("large facts: %v", got)
	}
	// Whoever reads the raw line has what matters first, also when something of it is masked.
	v.Name = "Checkout of ben@example.org"
	if s, err := copyLine(v, core.OrgID(id(9)), nil); err != nil || !strings.HasPrefix(s, `{"at":"2026-12-27T09:00:00.123456Z","who":"Ada <[redacted-email]>","text":"Deleted the board Checkout of [redacted-email]","owner":"Ben","action":"board.delete",`) {
		t.Errorf("%v: %s", err, s)
	}
	// By a person who is gone, by nobody, and by the server.
	for kind, who := range map[core.ActorKind]any{core.ActorLocal: "Local user", core.ActorSystem: "System", core.ActorUser: nil} {
		if got := line(core.AuditView{AuditEvent: core.AuditEvent{At: at, Actor: core.Actor{Kind: kind}}}); got["who"] != who {
			t.Errorf("who is %v of a %s, want %v", got["who"], kind, who)
		}
	}
}
