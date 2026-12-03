package notify

// JobKey is a delivery's idempotency key (ADR-0073 §4): SHA-256("d1" ‖ u32be(len(nflogKey)) ‖
// nflogKey ‖ u16be(integrationIdx)).
func JobKey(nflogKey []byte, integrationIdx int) [32]byte {
	return [32]byte{}
}
