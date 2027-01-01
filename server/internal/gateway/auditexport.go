package gateway

import "time"

// auditTimes are the bounds of an export: the whole of it, and taking a piece of it.
type auditTimes struct{ whole, piece time.Duration }
