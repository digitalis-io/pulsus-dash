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

// unit:audit-line (ENT-019): each field of a line, none that is empty, and no e-mail address, also where the page doesn't mask one.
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
		s, err := copyLine(v, core.OrgID(id(9)), []byte{0xa5, 0xd1}, false)
		if text := string(s); err != nil || json.Unmarshal(s, &out) != nil || strings.Index(text, "\n") != len(text)-1 || len(text) > 15<<10 || strings.Contains(text, "@") || strings.Contains(text, "diff\"}") {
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
	same(line(v), `{"id":"1798362000123456","time":"2026-12-27T09:00:00.123456Z","level":"INFO","msg":"audit","org":"`+u(9)+`","action":"board.delete","change":"delete","text":"Deleted the board Checkout","who":"Ada <[redacted-email]>","who_kind":"user","who_id":"`+u(2)+`",
		"token":"ci","token_id":"`+u(3)+`","address":"192.0.2.7","kind":"board","name":"Checkout","resource":"checkout","subject":"`+u(4)+`","owner":"Ben","version":12,"values":{"a":"[redacted-email]"},
		"facts":{"items":[{"what":"panel","did":"change","name":"0"}],"more":1},"has_diff":true,"request_id":"r-1","hash":"a5d1"}`)
	same(line(core.AuditView{AuditEvent: core.AuditEvent{At: at.Truncate(time.Second), Action: "sign_in.refused", Actor: core.Actor{Kind: core.ActorNobody}}, Change: core.AuditAccess, Values: []byte(`{"count":31}`)}),
		`{"id":"1798362000000000","time":"2026-12-27T09:00:00.000000Z","level":"INFO","msg":"audit","org":"`+u(9)+`","action":"sign_in.refused","change":"access","text":"31 sign-ins with an unknown e-mail were refused","who_kind":"nobody","values":{"count":31},"count":31,"hash":"a5d1"}`)
	v.Facts = facts(60)
	if got := line(v); len(got["facts"].(map[string]any)["items"].([]any)) != 50 || got["facts"].(map[string]any)["more"] != 11.0 || got["left_out"] != nil {
		t.Errorf("60 facts: %v", got["facts"])
	}
	v.Facts = []byte(`{"items":[{"what":"title","did":"change","to":"` + strings.Repeat("x", 4096) + `"}],"more":0}`)
	if got := line(v); got["facts"] != nil || got["left_out"] != true {
		t.Errorf("large facts: %v", got)
	}
	// Whoever reads the raw line has what matters first, also when something of it is masked.
	v.Name = "Checkout of ben@example.org"
	if s, err := copyLine(v, core.OrgID(id(9)), nil, false); err != nil || !strings.HasPrefix(string(s), `{"time":"2026-12-27T09:00:00.123456Z","who":"Ada <[redacted-email]>","text":"Deleted the board Checkout of [redacted-email]","owner":"Ben","level":"INFO","msg":"audit","action":"board.delete",`) {
		t.Errorf("%v: %s", err, s)
	}
	// The same as logfmt, as the server's other lines are then.
	if s, err := copyLine(v, core.OrgID(id(9)), []byte{0xa5}, true); err != nil || !strings.HasPrefix(string(s), `time=2026-12-27T09:00:00.123456Z who="Ada <[redacted-email]>" text="Deleted the board Checkout of [redacted-email]" owner=Ben level=INFO msg=audit action=board.delete `) ||
		!strings.Contains(string(s), ` version=12 values="{\"a\":\"[redacted-email]\"}" left_out=true has_diff=true request_id=r-1 `) || !strings.HasSuffix(string(s), " hash=a5\n") {
		t.Errorf("%v: %s", err, s)
	}
	// Never so long that it is cut on its way: first what is large goes, then the texts are cut.
	v.Name, v.Facts, v.Values = "Checkout", facts(1), []byte(`{"count":7,"list":"`+strings.Repeat("x", 20<<10)+`"}`)
	if got := line(v); got["values"] != nil || got["facts"] != nil || got["left_out"] != true || got["count"] != 7.0 || got["name"] != "Checkout" {
		t.Errorf("large values: %v", got)
	}
	v.Name, v.Actor.Name = strings.Repeat("ü", 20<<10), strings.Repeat("\x01\"", 20<<10)
	if got := line(v); got["left_out"] != true || got["id"] != "1798362000123456" || !strings.HasPrefix(got["text"].(string), "Deleted the board üüü") || !strings.HasSuffix(got["name"].(string), "ü…") {
		t.Errorf("large names: %v", got)
	}
	if s, err := copyLine(v, core.OrgID(id(9)), nil, true); err != nil || len(s) > 15<<10 {
		t.Errorf("large names as logfmt: %v, %d bytes", err, len(s))
	}
	// What looks like a credential in a name, a value or a fact goes as in the server's other lines, and is a credential before it is an e-mail address.
	v.Actor.Name, v.Name = "Ada", "Kitchen pulsus_pat_abc123 https://ada:hunter2@example.org/x"
	v.Values, v.Facts = []byte(`{"n":1.50,"list":["password=hunter2"]}`), []byte(`{"items":[{"what":"title","did":"change","to":"Bearer hunter2"}],"more":0}`)
	if s, err := copyLine(v, core.OrgID(id(9)), nil, false); err != nil || strings.Contains(string(s), "hunter2") || strings.Contains(string(s), "abc123") || !strings.Contains(string(s), `"n":1.50`) ||
		strings.Count(string(s), "https://[redacted]@example.org/x") != 2 || !strings.Contains(string(s), `"password=[redacted]"`) || !strings.Contains(string(s), `"to":"Bearer [redacted]"`) {
		t.Errorf("%v: %s", err, s)
	}
	// By a person who is gone, by nobody, and by the server.
	for kind, who := range map[core.ActorKind]any{core.ActorLocal: "Local user", core.ActorSystem: "System", core.ActorUser: nil} {
		if got := line(core.AuditView{AuditEvent: core.AuditEvent{At: at, Actor: core.Actor{Kind: kind}}}); got["who"] != who {
			t.Errorf("who is %v of a %s, want %v", got["who"], kind, who)
		}
	}
}
