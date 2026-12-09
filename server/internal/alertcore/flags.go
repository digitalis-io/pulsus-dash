package alertcore

// The ack and the stored flag bits (#640 §3.1, T16 §4.3). alert_instances.flags holds bit 0 acked
// (the API's), 1 silenced, 2 maintenance, 3 flapping and 4 stale.

// FlagsFromDB maps the stored bits 1 to 4 to the core's flags; bit 0 (acked) is ignored.
func FlagsFromDB(bits int16) Flags {
	return 0
}

// EffectiveAck is the one definition of "acked" (#640 §4.2): the ack bit is set, the ack belongs
// to the instance's current episode, and the instance is firing, nodata or error. Every read, the
// feed and the ack write use it.
func EffectiveAck(state string, bits int16, ackedEpisode *int64, episode int64) bool {
	return false
}
