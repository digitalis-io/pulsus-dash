package silences

import (
	"errors"
	"fmt"
	"maps"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

func code(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return fmt.Sprint(err)
}

func scope(t *testing.T, raw string) Scope {
	t.Helper()
	s, err := ParseScope([]byte(raw))
	if err != nil {
		t.Fatalf("ParseScope(%s): %v", raw, err)
	}
	return s
}

var (
	ruleA = uuid.MustParse("00000000-0000-0000-0000-00000000000a")
	hashA = [8]byte{0xde, 0xad, 0xbe, 0xef, 0, 0, 0, 1}
)

const alertsA = `{"alerts": [{"rule": "disk", "instance": "deadbeef00000001"}]}`

func alertA() Alert {
	return Alert{Key: AlertKey(ruleA, hashA), RuleUID: "disk", FolderPath: "/infra/db/", Boards: []string{"b1", "b2"},
		Labels: map[string]string{"host": "db-1", "zone": "eu", "empty": ""}}
}

// Every part that is given must hold; in a part any entry will do; every condition must hold.
func TestScopeMatch(t *testing.T) {
	keys := []Key{AlertKey(ruleA, hashA)}
	for _, c := range []struct {
		raw  string
		want bool
	}{
		{`{"everything": true}`, true},
		{alertsA, true},
		{`{"rules": ["cpu", "disk"]}`, true},
		{`{"rules": ["cpu"]}`, false},
		{`{"folders": ["db"]}`, true},
		{`{"folders": ["infra"]}`, true},
		{`{"folders": ["root"]}`, true},
		{`{"folders": ["inf", "d"]}`, false},
		{`{"boards": ["b2", "b9"]}`, true},
		{`{"boards": ["b9"]}`, false},
		{`{"conditions": [{"label": "host", "op": "is", "values": ["db-2", "db-1"]}]}`, true},
		{`{"conditions": [{"label": "host", "op": "is", "values": ["db-"]}]}`, false},
		{`{"conditions": [{"label": "host", "op": "is", "values": ["DB-1"]}]}`, false},
		{`{"conditions": [{"label": "host", "op": "isNot", "values": ["db-2", "db-3"]}]}`, true},
		{`{"conditions": [{"label": "host", "op": "isNot", "values": ["db-2", "db-1"]}]}`, false},
		{`{"conditions": [{"label": "host", "op": "startsWith", "values": ["web", "db-"]}]}`, true},
		{`{"conditions": [{"label": "host", "op": "startsWith", "values": ["b-1"]}]}`, false},
		{`{"conditions": [{"label": "host", "op": "is", "values": ["db-1"]}, {"label": "zone", "op": "is", "values": ["eu"]}]}`, true},
		{`{"conditions": [{"label": "host", "op": "is", "values": ["db-1"]}, {"label": "zone", "op": "is", "values": ["us"]}]}`, false},
		{`{"rules": ["disk"], "folders": ["infra"], "boards": ["b1"]}`, true},
		{`{"rules": ["disk"], "folders": ["web"]}`, false},
		{`{"rules": ["disk"], "conditions": [{"label": "zone", "op": "is", "values": ["us"]}]}`, false},
		{`{"alerts": [{"rule": "disk", "instance": "deadbeef00000001"}], "boards": ["b9"]}`, false},
	} {
		if got := scope(t, c.raw).Matcher(keys).Match(alertA()); got != c.want {
			t.Errorf("%s: match %v, want %v", c.raw, got, c.want)
		}
	}
	other := alertA()
	other.Key = AlertKey(ruleA, [8]byte{1})
	if scope(t, alertsA).Matcher(keys).Match(other) {
		t.Error("another instance of the rule matches")
	}
	if scope(t, `{"folders": ["db"]}`).Matcher(nil).Match(Alert{FolderPath: "/"}) {
		t.Error("a rule in the root matches a folder")
	}
	if (Matcher{}).Match(alertA()) {
		t.Error("a scope without a part matches")
	}
}

// A label that the alert lacks, or has empty, never matches, not even isNot: in doubt the alert is sent.
func TestScopeMissingLabel(t *testing.T) {
	for _, label := range []string{"absent", "empty"} {
		for _, op := range []Op{OpIs, OpIsNot, OpStartsWith} {
			s := scope(t, fmt.Sprintf(`{"conditions": [{"label": %q, "op": %q, "values": ["x"]}]}`, label, op))
			if s.Matcher(nil).Match(alertA()) {
				t.Errorf("%s %s matches", label, op)
			}
			both := scope(t, fmt.Sprintf(`{"rules": ["disk"], "conditions": [{"label": %q, "op": %q, "values": ["x"]}]}`, label, op))
			if both.Matcher(nil).Match(alertA()) {
				t.Errorf("%s %s beside the rule matches", label, op)
			}
		}
	}
	// The rule-level NoData alert has no label of a server.
	if scope(t, `{"conditions": [{"label": "host", "op": "isNot", "values": ["db-1"]}]}`).Matcher(nil).Match(Alert{RuleUID: "disk", Labels: nil}) {
		t.Error("an alert without labels matches")
	}
}

func TestScopeEmptyRefused(t *testing.T) {
	many := func(n int, s string) string { return strings.TrimSuffix(strings.Repeat(s+",", n), ",") }
	cond := `{"label": "l", "op": "is", "values": ["v"]}`
	for raw, want := range map[string]string{
		`{}`:                              CodeEmpty,
		`{"everything": false}`:           CodeEmpty,
		`{"rules": []}`:                   CodeEmpty,
		`{"rules": ["a"], "folders": []}`: CodeEmpty,
		`{"conditions": []}`:              CodeEmpty,
		`{"conditions": [{"label": "l", "op": "is", "values": []}]}`:                                 CodeEmpty,
		`{"conditions": [{"label": "l", "op": "is"}]}`:                                               CodeEmpty,
		`{"everything": true, "rules": ["a"]}`:                                                       CodeSchema,
		`{"everything": true, "rules": []}`:                                                          CodeSchema,
		`{"rules": ["a"], "folders": null}`:                                                          CodeSchema, // null must not widen it
		`{"Rules": ["a"]}`:                                                                           CodeSchema,
		`{"rules": ["a"], "rules": ["b"]}`:                                                           CodeSchema,
		`{"rules": ["a"], "segment": "x"}`:                                                           CodeSchema,
		`{"rules": [""]}`:                                                                            CodeSchema,
		`{"rules": ["a\u0000"]}`:                                                                     CodeSchema,
		`{"rules": "a"}`:                                                                             CodeSchema,
		`{"alerts": [{"rule": "a", "instance": "xyz"}]}`:                                             CodeSchema,
		`{"alerts": [{"instance": "deadbeef00000001"}]}`:                                             CodeSchema,
		`{"conditions": [{"label": "", "op": "is", "values": ["v"]}]}`:                               CodeSchema,
		`{"conditions": [{"label": "l", "op": "matches", "values": ["v"]}]}`:                         CodeSchema,
		`{"conditions": [{"label": "l", "op": "startsWith", "values": [""]}]}`:                       CodeSchema,
		`{"rules": [` + many(MaxEntries+1, `"a"`) + `]}`:                                             CodeSchema,
		`{"conditions": [` + many(MaxConditions+1, cond) + `]}`:                                      CodeSchema,
		`{"conditions": [{"label": "l", "op": "is", "values": [` + many(MaxValues+1, `"v"`) + `]}]}`: CodeSchema,
		`null`: CodeSchema, `[]`: CodeSchema, `"all"`: CodeSchema, ``: CodeSchema, `{"rules": ["a"]} {}`: CodeSchema,
	} {
		if _, err := ParseScope([]byte(raw)); code(err) != want {
			t.Errorf("ParseScope(%.80s) = %v, want %s", raw, err, want)
		}
	}
	scope(t, `{"rules": [`+many(MaxEntries, `"a"`)+`], "conditions": [`+many(MaxConditions, cond)+`]}`)
}

// No label name means anything to the code: whatever the labels are called, the answer is the same.
func TestScopeNoBuiltInLabel(t *testing.T) {
	names := []string{"host", "alertname", "severity", "pulsus_state", "alertstate", "instance", "rule", "folder", "everything", "label", "x y/z", "é"}
	for _, a := range names {
		for _, b := range names {
			if a == b {
				continue
			}
			labels := map[string]string{a: "v1", b: "v2"}
			for _, c := range []struct {
				label, op, value string
				want             bool
			}{{a, "is", "v1", true}, {a, "is", "v2", false}, {b, "isNot", "v1", true}, {b, "startsWith", "v", true}, {"other", "isNot", "v1", false}} {
				s := scope(t, fmt.Sprintf(`{"conditions": [{"label": %q, "op": %q, "values": [%q]}]}`, c.label, c.op, c.value))
				if got := s.Matcher(nil).Match(Alert{RuleUID: "disk", FolderPath: "/f/", Labels: labels}); got != c.want {
					t.Errorf("%v: %s %s %s: match %v, want %v", labels, c.label, c.op, c.value, got, c.want)
				}
			}
		}
	}
}

// A label that masking changes can't be used in a condition, whatever is asked, so nothing tells what is behind the mask.
// The alert itself can be silenced, and then its real labels don't matter.
func TestScopeMaskedLabel(t *testing.T) {
	doc := redact.DefaultDoc()
	doc.ProtectedKeys = []string{"customer"}
	p, err := redact.Compile(doc)
	if err != nil {
		t.Fatal(err)
	}
	raw := map[string]string{"customer": "acme", "owner": "sam@example.org", "host": "db-1"}
	live := []map[string]string{{"host": "db-2", "owner": "team"}, raw}
	shown, err := redact.Map(p, raw)
	if err != nil {
		t.Fatal(err)
	}
	if shown["customer"] == raw["customer"] || shown["owner"] == raw["owner"] || shown["host"] != raw["host"] {
		t.Fatalf("the masks of this test: %v", shown)
	}
	for _, c := range []struct{ label, op, value, want string }{
		// No alert has the label now: the mask is no value all the same.
		{"token", "isNot", redact.MaskValue, CodeMasked},
		{"zone", "isNot", redact.MaskValue, CodeMasked + " values"},
		{"zone", "startsWith", "a [redacted-card] b", CodeMasked + " values"},
		{redact.MaskEmail, "is", "x", CodeMasked},
		{"zone", "is", "[redact", "<nil>"},
		{"customer", "startsWith", "a", CodeMasked},
		{"customer", "startsWith", "z", CodeMasked}, // the same answer for a wrong guess
		{"customer", "is", shown["customer"], CodeMasked},
		{"owner", "startsWith", "s", CodeMasked}, // one alert's value is masked, another's isn't
		{"owner", "is", "team", CodeMasked},
		{"mail", "is", "sam@example.org", CodeMasked}, // no alert has it now
		{"sam@example.org", "is", "x", CodeMasked},
		{"host", "startsWith", "db", "<nil>"},
		{"unknown", "is", "x", "<nil>"},
	} {
		s := scope(t, fmt.Sprintf(`{"rules": ["disk"], "conditions": [{"label": "host", "op": "isNot", "values": ["x"]}, {"label": %q, "op": %q, "values": [%q]}]}`, c.label, c.op, c.value))
		err := s.CheckMasked(live, p)
		want, atValues := strings.CutSuffix(c.want, " values")
		if code(err) != want {
			t.Errorf("%s %s %q: %v, want %s", c.label, c.op, c.value, err, want)
		}
		at := "/conditions/1/label"
		if atValues {
			at = "/conditions/1/values/0"
		}
		var e *Error
		if errors.As(err, &e) && e.Pointer != at {
			t.Errorf("%s: pointer %q", c.label, e.Pointer)
		}
	}
	a := alertA()
	a.Labels = maps.Clone(raw)
	if !scope(t, alertsA).Matcher([]Key{a.Key}).Match(a) {
		t.Error("the alert with masked labels isn't silenced by its name")
	}
	// A masked text is never what an alert is compared by.
	if scope(t, fmt.Sprintf(`{"conditions": [{"label": "customer", "op": "is", "values": [%q]}]}`, shown["customer"])).Matcher(nil).Match(a) {
		t.Error("the mask matches")
	}
}

type brokenPolicy struct{ redact.Policy }

func (brokenPolicy) Apply(string, string) (string, error) { return "", redact.ErrPolicy }

func TestScopeMaskedPolicyFails(t *testing.T) {
	if err := scope(t, `{"conditions": [{"label": "l", "op": "is", "values": ["v"]}]}`).CheckMasked(nil, brokenPolicy{}); !errors.Is(err, redact.ErrPolicy) {
		t.Errorf("CheckMasked = %v, want the policy's error", err)
	}
}

func row(uid, sc, sched string, end time.Time, keys ...[]byte) store.ActiveSilence {
	return store.ActiveSilence{ID: uuid.New(), UID: uid, Etag: 3, Scope: []byte(sc), Schedule: []byte(sched), AlertKeys: keys, End: end}
}

// One stored silence that can't be read mutes nothing and is reported; all the others work.
func TestLoadUnreadable(t *testing.T) {
	end := time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC)
	const until, rules = `{"until": 1777600000000}`, `{"rules": ["disk"]}`
	k := AlertKey(ruleA, hashA)
	bad := []store.ActiveSilence{
		row("later-op", `{"conditions": [{"label": "host", "op": "matches", "values": ["db"]}]}`, until, end),
		row("later-part", `{"rules": ["disk"], "teams": ["x"]}`, until, end),
		row("empty", `{}`, until, end),
		row("null", `null`, until, end),
		row("schedule", `{"everything": true}`, `{"cron": "* * * * *"}`, end),
		row("no-keys", alertsA, until, end),
		row("short-key", alertsA, until, end, k[:8]),
		row("null-key", alertsA, until, end, nil),
		row("keys-too-many", rules, until, end, k[:]),
	}
	rows := append([]store.ActiveSilence{row("first", rules, until, end)}, bad...)
	rows = append(rows, row("last", alertsA, until, end.Add(time.Hour), k[:]))
	active, unread := Load(rows)
	if len(active) != 2 || active[0].UID != "first" || active[1].UID != "last" {
		t.Fatalf("active %v", active)
	}
	if len(unread) != len(bad) {
		t.Errorf("%d unreadable, want %d", len(unread), len(bad))
	}
	for i, u := range unread {
		if u.UID != bad[i].UID || u.Etag != 3 || u.ID != bad[i].ID || u.Err == nil {
			t.Errorf("unreadable %d: %+v", i, u)
		}
	}
	if s, ok := Covering(active, alertA()); !ok || s.UID != "last" {
		t.Errorf("covered by %q, %v", s.UID, ok)
	}
	if active, _ := Load(bad); len(active) != 0 {
		t.Errorf("the unreadable ones alone mute: %v", active)
	}
}

// Of several the one that ends last counts, then the lowest uid.
func TestCovering(t *testing.T) {
	end := time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC)
	const until = `{"until": 1777600000000}`
	active, bad := Load([]store.ActiveSilence{
		row("c", `{"rules": ["disk"]}`, until, end), row("b", `{"folders": ["db"]}`, until, end), row("d", `{"everything": true}`, until, end.Add(-time.Hour)),
		row("a", `{"rules": ["cpu"]}`, until, end.Add(time.Hour)),
	})
	if len(bad) != 0 {
		t.Fatal(bad)
	}
	if s, ok := Covering(active, alertA()); !ok || s.UID != "b" || !s.End.Equal(end) {
		t.Errorf("covered by %q until %v, %v; want b", s.UID, s.End, ok)
	}
	if _, ok := Covering(active[:2], Alert{RuleUID: "x", FolderPath: "/"}); ok {
		t.Error("an alert out of every scope is covered")
	}
	if active[0].NeedsPlaces() || !active[1].NeedsPlaces() || active[2].NeedsPlaces() {
		t.Error("NeedsPlaces: only the one with a folder")
	}
}
