//go:build !unix

package main

import "log/slog"

// disableCoreDumps is a no-op where RLIMIT_CORE does not exist.
func disableCoreDumps(*slog.Logger) {}
