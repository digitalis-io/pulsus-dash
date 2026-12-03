package notify

import "time"

// TestNotification is the payload of a test send (T16-028). Stub until #600 lands.
func TestNotification(cpUID, cpName string, now time.Time) Notification { return Notification{} }

// TestReason maps a test job's last_error to its reason. Stub until #600 lands.
func TestReason(lastErr string) string { return "" }
