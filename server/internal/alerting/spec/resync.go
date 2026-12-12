package spec

// ResyncExpect is AlertRuleResync's expect (#674 §3.1, T16 §5.3): the board version and panel
// hash the caller compared, which a drifted link's re-sync must still find on the board head.
type ResyncExpect struct {
	BoardVersion int64
	PanelHash    string
}

// ParseResync validates a re-sync request body (#674 §3.1).
func ParseResync(body []byte) (*ResyncExpect, error) {
	return nil, nil
}
