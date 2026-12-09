package core

// The live alert feed (#640, T16 §4.15): every instance write NOTIFYs dash_alert_feed with
// "<org>:<rule id>:<labels_hash hex>" (a trigger, migration 23), so every writer, any release,
// reaches every replica's sockets.

// NotifyAlertFeed is the channel of instance changes.
const NotifyAlertFeed NotifyChannel = "dash_alert_feed"

// Notice is one notification received on a LISTEN connection: its channel and payload.
type Notice struct {
	Channel NotifyChannel
	Payload string
}
