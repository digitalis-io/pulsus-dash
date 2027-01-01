package eval

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"math"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// keyBytes is the input of the outbox key and the transition id (plan #569 §3.4): prefix ‖ org ‖
// rule ‖ labels_hash ‖ len(from) ‖ from ‖ len(to) ‖ to ‖ tick (unix ms, big-endian).
func keyBytes(prefix string, org core.OrgID, rule uuid.UUID, lh [8]byte, from, to alertcore.State, tickMs int64) []byte {
	b := make([]byte, 0, len(prefix)+16+16+8+2+len(from)+len(to)+8)
	b = append(b, prefix...)
	b = append(b, org[:]...)
	b = append(b, rule[:]...)
	b = append(b, lh[:]...)
	b = append(b, byte(len(from))) //nolint:gosec // state names are under 16 bytes
	b = append(b, from...)
	b = append(b, byte(len(to))) //nolint:gosec // state names are under 16 bytes
	b = append(b, to...)
	return binary.BigEndian.AppendUint64(b, uint64(tickMs)) //nolint:gosec // the bit pattern of the ms
}

// idemKey is the outbox idempotency key of ADR-0073 §4: SHA-256 of the "t1" key bytes. A
// re-run of the same tick, or an ambiguous commit retried, produces the same key.
func idemKey(org core.OrgID, rule uuid.UUID, lh [8]byte, from, to alertcore.State, tickMs int64) [32]byte {
	return sha256.Sum256(keyBytes("t1", org, rule, lh, from, to, tickMs))
}

// transitionID is the deterministic id of a transitions row: the first 16 bytes of SHA-256 of the
// "h1" key bytes, as a UUIDv8 (version nibble 8, variant 10).
func transitionID(org core.OrgID, rule uuid.UUID, lh [8]byte, from, to alertcore.State, tickMs int64) uuid.UUID {
	h := sha256.Sum256(keyBytes("h1", org, rule, lh, from, to, tickMs))
	var u uuid.UUID
	copy(u[:], h[:16])
	u[6] = u[6]&0x0f | 0x80
	u[8] = u[8]&0x3f | 0x80
	return u
}

// eventBody is the outbox body, version 1 (the dispatcher's input, #572).
type eventBody struct {
	V           int               `json:"v"`
	Rule        string            `json:"rule"`
	RuleID      string            `json:"ruleId"`
	Version     int64             `json:"version"`
	Placeholder bool              `json:"placeholder"`
	Labels      map[string]string `json:"labels"`
	From        string            `json:"from"`
	To          string            `json:"to"`
	Flags       alertcore.Flags   `json:"flags"`
	Data        string            `json:"data"`
	T           string            `json:"t"`
	Value       *float64          `json:"value"`
	Severity    string            `json:"severity"`
	Notify      bool              `json:"notify"`
	// QuietEnd are the states whose open alert this event ends without a message (T16-003).
	QuietEnd []string `json:"quietEnd,omitempty"`
}

// finite returns v when it is a finite number, else nil (NaN and ±Inf are written as null).
func finite(v *float64) *float64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) {
		return nil
	}
	return v
}

// quietEnd are the states whose open alert rec ends without a message (T16-003): Firing when its data is gone, and
// NoData when the rule doesn't tell of missing data. An alert may have been open since before a pause: with no data after that either
// ends so.
func quietEnd(r *Rule, rec alertcore.Transition) []string {
	switch {
	case rec.Gone && rec.From == alertcore.Paused:
		return []string{string(alertcore.Firing), string(alertcore.NoData)}
	case rec.Gone:
		return []string{string(alertcore.Firing)}
	case !r.Core.NoDataAlert && (rec.From == alertcore.NoData || rec.From == alertcore.Paused) && rec.To != rec.From:
		return []string{string(alertcore.NoData)}
	}
	return nil
}

// marshalBody writes an event body; the labels map is never nil.
func marshalBody(r *Rule, placeholder bool, labels map[string]string, rec alertcore.Transition, tick time.Time, value *float64) ([]byte, error) {
	if labels == nil {
		labels = map[string]string{}
	}
	return json.Marshal(eventBody{V: 1, Rule: r.UID, RuleID: r.ID.String(), Version: r.Version, Placeholder: placeholder, Labels: labels,
		From: string(rec.From), To: string(rec.To), Flags: rec.Flags, Data: string(rec.Data),
		T: tick.UTC().Format("2006-01-02T15:04:05.000Z"), Value: finite(value), Severity: string(r.Core.Severity), Notify: r.Notify, QuietEnd: quietEnd(r, rec)})
}

// carryID is the deterministic id of a carry row (#666 §4.1): the first 16 bytes of SHA-256 of
// "c1" ‖ org ‖ rule ‖ labels_hash ‖ tick (unix ms, big-endian), as a UUIDv8. A re-run of the tick
// inserts nothing.
func carryID(org core.OrgID, rule uuid.UUID, lh [8]byte, tickMs int64) uuid.UUID {
	b := make([]byte, 0, 2+16+16+8+8)
	b = append(b, "c1"...)
	b = append(b, org[:]...)
	b = append(b, rule[:]...)
	b = append(b, lh[:]...)
	b = binary.BigEndian.AppendUint64(b, uint64(tickMs)) //nolint:gosec // the bit pattern of the ms
	h := sha256.Sum256(b)
	var u uuid.UUID
	copy(u[:], h[:16])
	u[6] = u[6]&0x0f | 0x80
	u[8] = u[8]&0x3f | 0x80
	return u
}
