package dispatch

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The dispatcher's keys (ADR-0076). Each is a fixed byte layout behind a domain prefix, so a
// replica of any version computes the same key for the same input.

// The episode states and their codes in Member.Bytes.
const (
	stateFiring = "firing"
	stateNoData = "nodata"
	stateError  = "error"
)

func stateCode(s string) byte {
	switch s {
	case stateFiring:
		return 1
	case stateNoData:
		return 2
	case stateError:
		return 3
	}
	return 0
}

// Bytes is the member's identity: Key ‖ state code (1 firing, 2 nodata, 3 error) ‖ u64be(Start
// in unix ms).
func (m Member) Bytes() [33]byte {
	var b [33]byte
	copy(b[:24], m.Key[:])
	b[24] = stateCode(m.State)
	binary.BigEndian.PutUint64(b[25:], uint64(m.Start.UnixMilli())) //nolint:gosec // the bit pattern of the ms
	return b
}

// SetHash is SHA-256("s1" ‖ the members' Bytes in ascending byte order): a set's hash, independent
// of the order it was built in.
func SetHash(ms []Member) [32]byte {
	bs := make([][33]byte, len(ms))
	for i, m := range ms {
		bs[i] = m.Bytes()
	}
	slices.SortFunc(bs, func(a, b [33]byte) int { return bytes.Compare(a[:], b[:]) })
	h := sha256.New()
	h.Write([]byte("s1"))
	for i := range bs {
		h.Write(bs[i][:])
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

// GroupKey is the default route's group key of a rule (one group per rule until #575):
// `default:{rule="<uuid>"}`. The group's hash is its SHA-256.
func GroupKey(rule uuid.UUID) string { return `default:{rule="` + rule.String() + `"}` }

func groupHash(rule uuid.UUID) [32]byte { return sha256.Sum256([]byte(GroupKey(rule))) }

// NflogKey is an nflog row's key: SHA-256("n1" ‖ org ‖ lineage ‖ u64be(seq)). Lineage ids are
// random, so no key is reused; a delivery job's key is notify.JobKey(NflogKey(…), integration).
func NflogKey(org core.OrgID, lineage uuid.UUID, seq int64) [32]byte {
	b := make([]byte, 0, 2+16+16+8)
	b = append(b, "n1"...)
	b = append(b, org[:]...)
	b = append(b, lineage[:]...)
	b = binary.BigEndian.AppendUint64(b, uint64(seq)) //nolint:gosec // seq ≥ 1
	return sha256.Sum256(b)
}

// sentMember is a sent identity in nflog.firing and nflog.resolved. N is its rule's notify
// revision when it was sent (#575, R3-2), absent on rows written before routing; it is not part of
// the identity (Member.Bytes, SetHash).
type sentMember struct {
	K string `json:"k"`           // hex of the 24-byte key
	S string `json:"s"`           // state
	T int64  `json:"t"`           // start, unix ms
	N *int64 `json:"n,omitempty"` // the rule's notify_revision when sent
}

func hexKey(k [24]byte) string { return hex.EncodeToString(k[:]) }

// sentJSON is the identities of eps as stored in nflog: [] when none. rev, when not nil, gives
// each member's recorded notify revision n.
func sentJSON(eps []Episode, rev func(Episode) int64) []byte {
	out := make([]sentMember, 0, len(eps))
	for _, e := range eps {
		m := sentMember{K: hexKey(e.Key), S: e.State, T: e.Start.UnixMilli()}
		if rev != nil {
			n := rev(e)
			m.N = &n
		}
		out = append(out, m)
	}
	b, err := json.Marshal(out)
	if err != nil { // a slice of plain structs always marshals
		return []byte("[]")
	}
	return b
}

// parseSent reads nflog.firing.
func parseSent(b []byte) ([]Member, error) {
	ms, _, err := parseSentRevs(b)
	return ms, err
}

// parseSentRevs reads nflog.firing with each member's recorded notify revision (members without
// one are absent from the map).
func parseSentRevs(b []byte) ([]Member, map[[33]byte]int64, error) {
	var in []sentMember
	if err := json.Unmarshal(b, &in); err != nil {
		return nil, nil, fmt.Errorf("dispatch: nflog members: %w", err)
	}
	out := make([]Member, 0, len(in))
	revs := map[[33]byte]int64{}
	for _, s := range in {
		raw, err := hex.DecodeString(s.K)
		if err != nil || len(raw) != 24 {
			return nil, nil, fmt.Errorf("dispatch: nflog member key %q", s.K)
		}
		var m Member
		copy(m.Key[:], raw)
		m.State, m.Start = s.S, time.UnixMilli(s.T).UTC()
		out = append(out, m)
		if s.N != nil {
			revs[m.Bytes()] = *s.N
		}
	}
	return out, revs, nil
}

func membersOf(eps []Episode) []Member {
	out := make([]Member, 0, len(eps))
	for _, e := range eps {
		out = append(out, e.Member)
	}
	return out
}
