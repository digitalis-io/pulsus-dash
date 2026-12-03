package secrets

import (
	"time"

	"github.com/google/uuid"
)

type dekCache struct{}

func newDEKCache(capacity int, ttl time.Duration, now func() time.Time) *dekCache { return &dekCache{} }
func (c *dekCache) get(org, id uuid.UUID) ([]byte, bool)                          { return nil, false }
func (c *dekCache) put(org, id uuid.UUID, dek []byte)                             {}

const (
	dekCacheCap = 0
	dekCacheTTL = 0
)
