package policy

import (
	"container/list"
	"sync"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// cacheSize is the most compiled versions a Cache keeps.
const cacheSize = 256

type cacheKey struct {
	org     core.OrgID
	version int64
}

type cacheEntry struct {
	key cacheKey
	c   *Compiled
}

// Cache keeps the most recently used compiled versions (LRU, 256 entries, by organisation and
// version). A version never changes once written, so an entry never goes stale.
type Cache struct {
	mu    sync.Mutex
	order *list.List
	byKey map[cacheKey]*list.Element
}

// NewCache returns an empty cache.
func NewCache() *Cache { return &Cache{order: list.New(), byKey: map[cacheKey]*list.Element{}} }

// Get returns the organisation's compiled version, calling load (outside the lock) on a miss.
func (c *Cache) Get(org core.OrgID, version int64, load func() (*Compiled, error)) (*Compiled, error) {
	k := cacheKey{org, version}
	c.mu.Lock()
	if el, ok := c.byKey[k]; ok {
		c.order.MoveToFront(el)
		v := el.Value.(*cacheEntry).c //nolint:forcetypeassert // the list holds cache entries only
		c.mu.Unlock()
		return v, nil
	}
	c.mu.Unlock()
	v, err := load()
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.byKey[k]; ok {
		c.order.MoveToFront(el)
		return el.Value.(*cacheEntry).c, nil //nolint:forcetypeassert // the list holds cache entries only
	}
	c.byKey[k] = c.order.PushFront(&cacheEntry{key: k, c: v})
	for c.order.Len() > cacheSize {
		last := c.order.Back()
		c.order.Remove(last)
		delete(c.byKey, last.Value.(*cacheEntry).key) //nolint:forcetypeassert // the list holds cache entries only
	}
	return v, nil
}
