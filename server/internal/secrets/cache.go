package secrets

import (
	"container/list"
	"fmt"
	"sync"
	"time"

	"github.com/google/uuid"
)

// The DEK cache bounds (T18-019, #571 §4.3).
const (
	dekCacheCap = 4096
	dekCacheTTL = time.Hour
)

type dekKey struct{ org, id uuid.UUID }

type dekEntry struct {
	key dekKey
	dek []byte
	at  time.Time
}

// dekCache holds unwrapped DEKs: key (org, dek_id), TTL from the unwrap, LRU at capacity. Expired
// and evicted bytes are overwritten with zeros (best effort: Go may have copied them). There is no
// plaintext cache.
type dekCache struct {
	mu    sync.Mutex
	cap   int
	ttl   time.Duration
	now   func() time.Time
	lru   *list.List // front = most recently used
	items map[dekKey]*list.Element
}

func newDEKCache(capacity int, ttl time.Duration, now func() time.Time) *dekCache {
	return &dekCache{cap: capacity, ttl: ttl, now: now, lru: list.New(), items: map[dekKey]*list.Element{}}
}

func (c *dekCache) drop(el *list.Element) {
	e := c.lru.Remove(el).(*dekEntry) //nolint:forcetypeassert // the list holds only *dekEntry
	clear(e.dek)
	delete(c.items, e.key)
}

// get returns a copy of the DEK (the caller zeroes it after use), or false.
func (c *dekCache) get(org, id uuid.UUID) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.items[dekKey{org, id}]
	if !ok {
		return nil, false
	}
	e := el.Value.(*dekEntry) //nolint:forcetypeassert // the list holds only *dekEntry
	if c.now().Sub(e.at) > c.ttl {
		c.drop(el)
		return nil, false
	}
	c.lru.MoveToFront(el)
	return append([]byte(nil), e.dek...), true
}

// put takes ownership of dek and stores it, evicting the least recently used entry at capacity.
func (c *dekCache) put(org, id uuid.UUID, dek []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	k := dekKey{org, id}
	if el, ok := c.items[k]; ok {
		c.drop(el)
	}
	for c.lru.Len() >= c.cap {
		c.drop(c.lru.Back())
	}
	c.items[k] = c.lru.PushFront(&dekEntry{key: k, dek: dek, at: c.now()})
}

// Format prints the entry count only: the cache never prints a key.
func (c *dekCache) Format(f fmt.State, _ rune) {
	c.mu.Lock()
	n := c.lru.Len()
	c.mu.Unlock()
	_, _ = fmt.Fprintf(f, "secrets.dekCache{entries:%d}", n)
}
