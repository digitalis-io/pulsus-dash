package dispatch

import (
	"crypto/sha256"
	"encoding/hex"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

var (
	ruleR = uuid.MustParse("11111111-1111-1111-1111-111111111111")
	orgO  = core.OrgID(uuid.MustParse("00000000-0000-0000-0000-000000000001"))
)

// key is rule ‖ labels_hash with the labels hash's last byte lh.
func key(rule uuid.UUID, lh byte) [24]byte {
	var k [24]byte
	copy(k[:16], rule[:])
	k[23] = lh
	return k
}

// TestKeysGolden (ADR-0076): the nflog, group, set and job keys are fixed byte layouts.
func TestKeysGolden(t *testing.T) {
	lineage := uuid.MustParse("00000000-0000-0000-0000-0000000000aa")
	m1 := Member{Key: key(ruleR, 1), State: "firing", Start: time.UnixMilli(1780000000000)}
	m2 := Member{Key: key(ruleR, 2), State: "nodata", Start: time.UnixMilli(1780000030000)}
	n1, n2 := NflogKey(orgO, lineage, 1), NflogKey(orgO, lineage, 2)
	gh := sha256.Sum256([]byte(GroupKey(ruleR)))
	jk := notify.JobKey(n1[:], 0)
	for _, c := range []struct {
		name string
		got  []byte
		want string
	}{
		{"nflog 1", n1[:], "51bea1a97932d94e92579425d89079ce7fe434807e6c5f6235d3703c46ce3f2c"},
		{"nflog 2", n2[:], "3c85d14f5e4538893762daf5a7fe69aaac26fa900569282fac31d9403472687a"},
		{"group", gh[:], "bb7ae2b1ccc1da8747ecff240c9fb74888d9370815cadd5c7dd472649ab2a14e"},
		{"set {}", sh(nil), "e8bc163c82eee18733288c7d4ac636db3a6deb013ef2d37b68322be20edc45cc"},
		{"set {m1}", sh([]Member{m1}), "ee02efcdf51d61fca8f1077658766dd869f2cfd1428f8279ec61c86c98143f9f"},
		{"set {m2,m1}", sh([]Member{m2, m1}), "41198f7912b80dcc1767397f37343431c9259e0233b79104d2a2a1d686651a06"},
		{"job", jk[:], "5bc8f33b8de0bab3d7a2c6f2f49945082189d687f8ea6eaa829b86f37bd4c166"},
	} {
		if got := hex.EncodeToString(c.got); got != c.want {
			t.Errorf("%s = %s, want %s", c.name, got, c.want)
		}
	}
	if got := GroupKey(ruleR); got != `default:{rule="11111111-1111-1111-1111-111111111111"}` {
		t.Errorf("GroupKey = %q", got)
	}
	b := m1.Bytes()
	if hex.EncodeToString(b[24:]) != "01"+"0000019e70448800" {
		t.Errorf("m1 bytes tail %x", b[24:])
	}
}

func sh(ms []Member) []byte {
	h := SetHash(ms)
	return h[:]
}
