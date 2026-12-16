package pulsusdb

import (
	"context"
	"time"
)

// onHeadersKey carries the header hook of WithOnHeaders.
type onHeadersKey struct{}

// WithOnHeaders returns ctx carrying fn (#593, ADR-0073 §8): every attempt of a call made under
// the returned ctx calls fn(now) synchronously when its HTTP response headers arrive, before the
// body is read, whatever happens to the call afterwards (a body error, a cancellation). now is the
// client's Options.Now (the wall clock in production). fn must not block.
func WithOnHeaders(ctx context.Context, fn func(at time.Time)) context.Context {
	return context.WithValue(ctx, onHeadersKey{}, fn)
}

// OnHeaders is the hook WithOnHeaders put in ctx, or nil. Fakes of the client call it.
func OnHeaders(ctx context.Context) func(time.Time) {
	fn, _ := ctx.Value(onHeadersKey{}).(func(time.Time))
	return fn
}
