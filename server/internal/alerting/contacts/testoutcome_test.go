package contacts

import (
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// TestTestOutcomeEgressRefusal (#767, T16-028, T18-021): a test the egress policy refused keeps
// class internal and names the rule. A blocked address gives one reason, whichever address rule
// refused it, so the answers for a cluster address and any other blocked one are equal; a
// redirect or an unknown token gives none.
func TestTestOutcomeEgressRefusal(t *testing.T) {
	job := uuid.New()
	send := func(refusal, class string, code *int64) store.TestOutcome {
		return store.TestOutcome{Status: "failed", Done: true, LastError: "send failed: egress policy refused the receiver",
			Attempt: &store.TestAttempt{Status: "test", ErrorClass: &class, LatencyMs: ptr(int64(1)), ResponseCode: code, Refusal: refusal}}
	}
	token := func(reason, class string) store.TestOutcome {
		return store.TestOutcome{Status: "failed", Done: true, TokenClass: class, TokenReason: reason}
	}
	for _, tc := range []struct {
		name string
		o    store.TestOutcome
		want string // the reason, "" for none
	}{
		{"mode", send("mode", "internal", nil), "egress_mode"},
		{"scheme", send("scheme", "internal", nil), "egress_scheme"},
		{"host", send("host", "internal", nil), "egress_host"},
		{"denied address", send("denied_cidr", "internal", nil), "egress_address"},
		{"cluster address", send("cluster_cidr", "internal", nil), "egress_address"},
		{"no refusal", send("", "internal", nil), ""},
		{"unknown token", send("10.1.2.3", "internal", nil), ""},
		{"redirect", send("redirect", "http_status", ptr(int64(302))), ""},
		{"token address", token("cluster_cidr", "internal"), "egress_address"},
		{"token host", token("host", "internal"), "egress_host"},
		{"token endpoint's reason", token("invalid_client", "oauth2_token"), ""},
		{"token class with a refusal's word", token("host", "oauth2_token"), ""},
	} {
		got := testOutcome(tc.o, "a1", "webhook", job)
		reason := ""
		if got.Reason != nil {
			reason = *got.Reason
		}
		class := tc.o.TokenClass
		if tc.o.Attempt != nil {
			class = *tc.o.Attempt.ErrorClass
		}
		if got.Outcome != "failed" || got.Class == nil || *got.Class != class || reason != tc.want {
			t.Errorf("%s: %+v with reason %q, want failed %s with reason %q", tc.name, got, reason, class, tc.want)
		}
	}
	a, b := testOutcome(send("denied_cidr", "internal", nil), "a1", "webhook", job), testOutcome(send("cluster_cidr", "internal", nil), "a1", "webhook", job)
	if !reflect.DeepEqual(a, b) {
		t.Errorf("a cluster address answers %+v, another blocked one %+v; want the same", b, a)
	}
}

// TestTicketReasons (#757 §3.6): a test and the 7-day record tell a refused field and a ticket that could
// not be closed, as a reason and a field; any other stored text gives neither.
func TestTicketReasons(t *testing.T) {
	for stored, want := range map[string][2]string{"ticket_field:customfield_10042": {"ticket_field", "customfield_10042"}, "ticket_field:labels": {"ticket_field", "labels"},
		"ticket_not_closed": {"ticket_not_closed", ""}, "ticket_open": {"ticket_open", ""}, "ticket_field:x y": {}, "conflict": {}, "": {}} {
		class := "http_status"
		got := testOutcome(store.TestOutcome{Status: "failed", Done: true, Attempt: &store.TestAttempt{Status: "test", ErrorClass: &class, LatencyMs: ptr(int64(1)),
			ResponseCode: ptr(int64(400)), Refusal: stored}}, "a1", "jira", uuid.New())
		var reason, field string
		if got.Reason != nil {
			reason = *got.Reason
		}
		if got.Field != nil {
			field = *got.Field
		}
		if reason != want[0] || field != want[1] {
			t.Errorf("a test with %q: reason %q field %q, want %v", stored, reason, field, want)
		}
		w := week(store.WeekRecord{Failures: []store.LastFailure{{Integration: "a1", Kind: "jira", Class: class, Reason: stored}}}, nil)
		if w.LastFailure == nil || w.LastFailure.Reason != want[0] || w.LastFailure.Field != want[1] {
			t.Errorf("the record with %q: %+v, want %v", stored, w.LastFailure, want)
		}
	}
}
