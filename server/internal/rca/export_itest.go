//go:build itest

package rca

import "context"

// SweepForTest runs one sweep of r through w, a writer other than the leader's (itests only).
func SweepForTest(ctx context.Context, r *Runner, w Writer) error { return r.sweep(ctx, w) }
