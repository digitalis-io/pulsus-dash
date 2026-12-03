package notify

import (
	"crypto/sha256"
	"encoding/binary"
)

// JobKey is a delivery's idempotency key (ADR-0073 §4): SHA-256("d1" ‖ u32be(len(nflogKey)) ‖
// nflogKey ‖ u16be(integrationIdx)). The same notification and integration always get the same
// key, which the webhook sends as its Idempotency-Key.
func JobKey(nflogKey []byte, integrationIdx int) [32]byte {
	h := sha256.New()
	h.Write([]byte("d1"))
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(len(nflogKey))) // #nosec G115 -- an nflog key is 32 bytes
	h.Write(n[:])
	h.Write(nflogKey)
	var i [2]byte
	binary.BigEndian.PutUint16(i[:], uint16(integrationIdx)) // #nosec G115 -- an integration index is small
	h.Write(i[:])
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}
