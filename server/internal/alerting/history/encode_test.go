package history

import (
	"bytes"
	"math"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// encodeStrings are the texts the generator draws from: plain, HTML, line separators, control
// bytes and invalid UTF-8.
var encodeStrings = []string{"", "a", "firing", "host-1.example.net:9100", "<b>&amp;</b>", "a b c", "tab\there", "nl\n",
	"\x00\x01\x1f\x7f", "\xff\xfe", "é 東京", `quote " and \ back`, "[redacted-email]", "j99999", " ", "a/b", "#2"}

func randString(r *rand.Rand) string {
	if r.IntN(4) == 0 {
		b := make([]byte, r.IntN(12))
		for i := range b {
			b[i] = byte(r.UintN(256)) //nolint:gosec // < 256
		}
		return string(b)
	}
	return encodeStrings[r.IntN(len(encodeStrings))]
}

func randTime(r *rand.Rand) time.Time {
	return time.UnixMilli(r.Int64N(1<<42) - 1<<40).Add(time.Duration(r.IntN(1e6))).UTC()
}

func randTimePtr(r *rand.Rand) *time.Time {
	if r.IntN(2) == 0 {
		return nil
	}
	t := randTime(r)
	return &t
}

func randUUIDPtr(r *rand.Rand) *uuid.UUID {
	if r.IntN(2) == 0 {
		return nil
	}
	var u uuid.UUID
	for i := range u {
		u[i] = byte(r.UintN(256)) //nolint:gosec // < 256
	}
	return &u
}

// randInstance is a random feed instance: nil and set pointers, nil and empty flags and labels.
func randInstance(r *rand.Rand) core.AlertInstance {
	i := core.AlertInstance{Rule: randString(r), Instance: randString(r), IsPlaceholder: r.IntN(2) == 0, State: randString(r),
		Since: randTime(r), ActiveAt: randTimePtr(r), FiredAt: randTimePtr(r), ResolvedAt: randTimePtr(r), LastEvalAt: randTimePtr(r),
		DataStatus: randString(r), Severity: randString(r), EntityID: randUUIDPtr(r), AckedBy: randUUIDPtr(r), AckedAt: randTimePtr(r)}
	switch r.IntN(6) {
	case 0:
	case 1:
		v := math.Inf(1 - 2*r.IntN(2))
		i.Value = &v
	case 2:
		v := math.NaN()
		i.Value = &v
	default:
		v := r.NormFloat64() * math.Pow(10, float64(r.IntN(40)-20))
		i.Value = &v
	}
	switch r.IntN(3) {
	case 0:
	case 1:
		i.Flags = []string{}
	default:
		for range 1 + r.IntN(3) {
			i.Flags = append(i.Flags, randString(r))
		}
	}
	switch r.IntN(3) {
	case 0:
	case 1:
		i.Labels = map[string]string{}
	default:
		i.Labels = map[string]string{}
		for range 1 + r.IntN(6) {
			i.Labels[randString(r)] = randString(r)
		}
	}
	if r.IntN(2) == 0 {
		i.Incident = core.IncidentID(int64(1 + r.IntN(1000))) // #695: the row's incident
	}
	return i
}

func sameRow(t *testing.T, i core.AlertInstance) {
	t.Helper()
	want, err := refFeedRow(i)
	if err != nil {
		t.Fatalf("reference: %v", err)
	}
	if got := appendFeedRow(nil, i); !bytes.Equal(got, want) {
		t.Fatalf("appendFeedRow(%+v)\n got %s\nwant %s", i, got, want)
	}
	if got, err := EncodeFeedRow(i); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("EncodeFeedRow(%+v) = %s, %v; want %s", i, got, err, want)
	}
}

// TestAppendFeedRowSame (#670, wire unchanged): appendFeedRow is byte-identical to json.Marshal of
// the AlertFeedRow image for 20 000 random instances.
func TestAppendFeedRowSame(t *testing.T) {
	r := rand.New(rand.NewPCG(670, 1)) //nolint:gosec // seeded test data, not a secret
	for range 20000 {
		sameRow(t, randInstance(r))
	}
}

// FuzzAppendFeedRow (#670): the same for fuzzed strings, times and values.
func FuzzAppendFeedRow(f *testing.F) {
	f.Add("rule", "0123", "firing", "job", "j1", int64(1733212345678), 1.5, uint8(0))
	f.Add("<r>", " ", "\xff", "a&b", "\x00", int64(-1), math.Inf(1), uint8(7))
	f.Fuzz(func(t *testing.T, rule, inst, state, k, v string, ms int64, val float64, mode uint8) {
		i := core.AlertInstance{Rule: rule, Instance: inst, State: state, Since: time.UnixMilli(ms).UTC(), DataStatus: k, Severity: v,
			IsPlaceholder: mode&1 != 0}
		if mode&2 != 0 {
			i.Value = &val
			at := time.UnixMilli(ms / 2)
			i.ActiveAt, i.AckedAt = &at, &at
			u := uuid.UUID{byte(mode)}
			i.EntityID = &u
		}
		if mode&4 != 0 {
			i.Flags = []string{k, v}
			i.Labels = map[string]string{k: v, v: k, rule: state}
		} else if mode&8 != 0 {
			i.Flags, i.Labels = []string{}, map[string]string{}
		}
		sameRow(t, i)
	})
}
