//go:build unix

package main

import (
	"log/slog"
	"syscall"
)

// disableCoreDumps sets RLIMIT_CORE to 0 (T18-030); a failure is logged, not fatal.
func disableCoreDumps(logger *slog.Logger) {
	if err := syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{Cur: 0, Max: 0}); err != nil {
		logger.Warn("cannot disable core dumps", "error", err.Error())
	}
}
