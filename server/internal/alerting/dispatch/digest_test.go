package dispatch

import (
	"encoding/hex"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// TestComposeDigestPayload (#633 §3.4): a digest job's payload is the @digest group of its
// contact point and integration, firing when any member fires, unthreaded, with the members' full
// payloads and keys by seq, the union of their pause rules, and from/to the first and last
// coalescing times. DigestKey is SHA-256("dg1" ‖ org ‖ digest id), stable.
func TestComposeDigestPayload(t *testing.T) {
	cp, r1, r2 := uuid.New(), uuid.New(), uuid.New()
	at := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	mk := func(status string, rules ...uuid.UUID) []byte {
		n := notify.Notification{V: 1, GroupKey: "g", Status: status, RouteID: "default", Reason: "first", Thread: "ab", PauseCheckRules: &rules,
			Alerts: []notify.Alert{{Status: status, RuleID: rules[0]}}}
		b, _ := json.Marshal(n)
		return b
	}
	k1, k2 := make([]byte, 32), make([]byte, 32)
	k2[0] = 1
	dg := store.Digest{ID: uuid.New(), JobID: uuid.New(), ContactPointID: cp, IntegrationUID: "hook", Cause: "rate_limit", Host: "hooks.example.net"}
	n, err := buildDigest(dg, []store.DigestMember{{Seq: 1, IdemKey: k1, Payload: mk("resolved", r2), CoalescedAt: at},
		{Seq: 2, IdemKey: k2, Payload: mk("firing", r1, r2), CoalescedAt: at.Add(time.Minute)}})
	if err != nil {
		t.Fatal(err)
	}
	if n.GroupKey != model.DigestGroupKeyPrefix+cp.String()+"|hook" || n.Status != "firing" || n.Reason != "digest" || n.RouteID != "digest" ||
		n.Thread != "" || !slices.Equal(n.RoutePath, []string{"digest"}) {
		t.Errorf("header %+v", n)
	}
	want := []uuid.UUID{r1, r2}
	slices.SortFunc(want, func(a, b uuid.UUID) int { return slices.Compare(a[:], b[:]) })
	if n.PauseCheckRules == nil || !slices.Equal(*n.PauseCheckRules, want) {
		t.Errorf("pause rules %v, want %v", n.PauseCheckRules, want)
	}
	d := n.Digest
	if d == nil || len(d.Members) != 2 || d.Members[0].Status != "resolved" || d.Cause != "rate_limit" || d.Host != "hooks.example.net" ||
		!d.From.Equal(at) || !d.To.Equal(at.Add(time.Minute)) || !slices.Equal(d.Keys, []string{hex.EncodeToString(k1), hex.EncodeToString(k2)}) {
		t.Errorf("digest %+v", d)
	}
	org := core.OrgID(uuid.MustParse("01890000-0000-7000-8000-000000000001"))
	if a, b := DigestKey(org, dg.ID), DigestKey(org, dg.ID); a != b || a == [32]byte{} || a == DigestKey(org, uuid.New()) {
		t.Error("DigestKey is not a stable, distinct key")
	}
}
