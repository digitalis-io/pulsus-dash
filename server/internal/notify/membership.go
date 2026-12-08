package notify

import (
	"encoding/hex"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// alertKeyLen is the length of an episode's alert key: rule id (16) ‖ labels_hash (8).
const alertKeyLen = 24

// frozenJob is what the freeze records of a notification (#576 §4.3): the log row's integration
// kind, route, reason, payload alert count and the alerts the body dropped (payload − kept), and
// one member per alert the body carries (kept, a prefix of the selection). It reports false, and
// nothing is recorded, when any payload alert lacks a well-formed key or a recorded state (a
// payload of an older dispatcher): the history never guesses an alert's identity.
//
// A digest's body (n.Digest set, #633 §4.5) carries its members' alerts in order: an alert that
// appears in more than one member (firing, then resolved) is recorded once, as the last member
// sent it.
func frozenJob(n *Notification, kept []Alert, kind string) (store.FrozenJob, bool) {
	for _, a := range n.Alerts {
		if len(a.Key) != 2*alertKeyLen {
			return store.FrozenJob{}, false
		}
	}
	truncated := len(n.Alerts) - len(kept)
	if n.Digest != nil {
		kept = dedupeAlerts(kept)
	}
	members := make([]store.FrozenMember, 0, len(kept))
	for _, a := range kept {
		key, err := hex.DecodeString(a.Key)
		if err != nil || len(key) != alertKeyLen {
			return store.FrozenJob{}, false
		}
		state := a.Labels["pulsus_state"]
		if (a.Status != "firing" && a.Status != "resolved") || (state != "firing" && state != "nodata" && state != "error") {
			return store.FrozenJob{}, false
		}
		var lh [8]byte
		copy(lh[:], key[16:])
		members = append(members, store.FrozenMember{Rule: uuid.UUID(key[:16]), LabelsHash: lh, StartsAt: a.StartsAt.UTC(),
			SentAs: a.Status, AlertState: state})
	}
	return store.FrozenJob{IntegrationKind: kind, RouteID: n.RouteID, Reason: n.Reason, Alerts: int64(len(n.Alerts)),
		Truncated: int64(truncated), Members: members}, true
}
