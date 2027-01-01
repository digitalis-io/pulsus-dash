package gateway

import (
	"io"
	"net/http"
	"sync"
	"sync/atomic"
)

// callCount counts the calls of a client that it waits for. A source notices a little later that somebody has gone.
type callCount struct {
	next      http.RoundTripper
	now, most atomic.Int32
}

func (c *callCount) RoundTrip(r *http.Request) (*http.Response, error) {
	n := c.now.Add(1)
	for m := c.most.Load(); n > m && !c.most.CompareAndSwap(m, n); m = c.most.Load() {
	}
	resp, err := c.next.RoundTrip(r)
	if err != nil {
		c.now.Add(-1)
		return nil, err
	}
	resp.Body = &callBody{resp.Body, sync.OnceFunc(func() { c.now.Add(-1) })}
	return resp, nil
}

type callBody struct {
	io.ReadCloser
	done func()
}

func (b *callBody) Close() error {
	defer b.done()
	return b.ReadCloser.Close()
}
