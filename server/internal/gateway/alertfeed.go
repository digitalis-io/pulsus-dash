package gateway

import "time"

// feedReadTimeout closes a socket that sent nothing for this long (1008).
var feedReadTimeout = 60 * time.Second
