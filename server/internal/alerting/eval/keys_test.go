package eval_test

import (
	"encoding/hex"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestIdemKeyGolden pins the ADR-0073 §4 outbox key and the transition id (plan #569 §3.4).
func TestIdemKeyGolden(t *testing.T) {
	org := core.OrgID(uuid.MustParse("00000000-0000-0000-0000-000000000001"))
	rule := uuid.MustParse("00000000-0000-0000-0000-000000000002")
	lh := [8]byte{1, 2, 3, 4, 5, 6, 7, 8}
	const tick = 1764633600000
	k := eval.IdemKey(org, rule, lh, alertcore.Normal, alertcore.Firing, tick)
	if got := hex.EncodeToString(k[:]); got != "361e48637e399e4744fb4979f7244cf745d4b418396bbd892fe46428048c88d0" {
		t.Errorf("normal→firing key %s", got)
	}
	k = eval.IdemKey(org, rule, lh, alertcore.Firing, alertcore.Firing, tick)
	if got := hex.EncodeToString(k[:]); got != "6e6042fc17bee334492f32e2544edecb07690a50e97caed97052b60715dd7857" {
		t.Errorf("firing→firing key %s", got)
	}
	if got := eval.TransitionID(org, rule, lh, alertcore.Normal, alertcore.Firing, tick).String(); got != "f889a92c-6cbd-8cf1-b27d-4c413d24dd50" {
		t.Errorf("transition id %s", got)
	}
	p := eval.PlaceholderHash(rule)
	if p == ([8]byte{}) || p == eval.PlaceholderHash(uuid.UUID(org)) {
		t.Errorf("placeholder hash %x: want set and distinct per rule", p)
	}
}
