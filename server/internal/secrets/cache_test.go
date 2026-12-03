package secrets

import (
	"bytes"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestDEKCacheBounds(t *testing.T) {
	now := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	c := newDEKCache(dekCacheCap, dekCacheTTL, clock)
	org := uuid.New()
	first := uuid.New()
	dek := bytes.Repeat([]byte{9}, 32)
	c.put(org, first, dek)
	if got, ok := c.get(org, first); !ok || !bytes.Equal(got, bytes.Repeat([]byte{9}, 32)) {
		t.Fatal("fresh entry missing")
	}
	now = now.Add(time.Hour)
	if _, ok := c.get(org, first); !ok {
		t.Fatal("entry gone at exactly 1 h")
	}
	now = now.Add(time.Nanosecond)
	if _, ok := c.get(org, first); ok {
		t.Fatal("entry present at 1 h + 1 ns")
	}
	if !bytes.Equal(dek, make([]byte, 32)) {
		t.Error("expired bytes not zeroed")
	}

	// LRU: fill to capacity, touch the oldest, insert one more: the second oldest goes.
	ids := make([]uuid.UUID, dekCacheCap)
	keys := make([][]byte, dekCacheCap)
	for i := range ids {
		ids[i] = uuid.New()
		keys[i] = bytes.Repeat([]byte{1}, 32)
		c.put(org, ids[i], keys[i])
	}
	if _, ok := c.get(org, ids[0]); !ok {
		t.Fatal("oldest entry missing before overflow")
	}
	c.put(org, uuid.New(), bytes.Repeat([]byte{2}, 32))
	if _, ok := c.get(org, ids[1]); ok {
		t.Error("the 4097th insert did not evict the least recently used entry")
	}
	if !bytes.Equal(keys[1], make([]byte, 32)) {
		t.Error("evicted bytes not zeroed")
	}
	if _, ok := c.get(org, ids[0]); !ok {
		t.Error("a recently used entry was evicted")
	}
	if dekCacheCap != 4096 || dekCacheTTL != time.Hour {
		t.Errorf("bounds %d, %v, want 4096, 1h", dekCacheCap, dekCacheTTL)
	}
}
