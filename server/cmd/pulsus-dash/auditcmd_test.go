package main

import (
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Of a log whose entries are all too old to be seen nothing was checked, so a hash that was kept says no more than that it is still the last one.
func TestAuditSaidHidden(t *testing.T) {
	got := strings.Join(auditSaid(core.AuditCheck{Hash: []byte{1}, Expected: time.UnixMicro(1767225600123456)}, true), "\n")
	if !strings.Contains(got, "The hash that you gave is still that of the last entry, 1767225600123456 of 1 January 2026, 00:00:00 UTC.") || strings.Contains(got, "all up to it") {
		t.Error(got)
	}
}
