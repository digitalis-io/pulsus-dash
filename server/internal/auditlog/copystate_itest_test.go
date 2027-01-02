//go:build itest

package auditlog

import (
	"context"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-copy-state (ENT-019): what an administrator is told of the copy while it is off, has just begun, has sent everything, can't send, goes on, and has skipped something.
func TestAuditCopyState(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		s := New(e.db, e.pol)
		state := func() core.AuditCopy {
			t.Helper()
			c, err := s.AuditCopy(context.Background(), &core.RequestCtx{Org: e.org})
			if err != nil {
				t.Fatal(err)
			}
			return c
		}
		is := func(what string, want core.AuditCopy) {
			t.Helper()
			if got := state(); got != want {
				t.Errorf("%s: %+v, want %+v", what, got, want)
			}
		}
		now := time.Now().UTC().Truncate(time.Microsecond)
		e.write(3, now.Add(-time.Hour)) // from before: never sent, so it isn't said to be
		is("off", core.AuditCopy{})
		s.CopyOn = true
		is("before its first look", core.AuditCopy{On: true})
		c := e.copier(24 * time.Hour)
		is("begun", core.AuditCopy{On: true})

		first := now.Add(-10 * time.Minute)
		e.many(5, first, time.Second)
		e.until("five lines", e.has(5))
		e.until("the mark", func() bool { return state().Waiting == 0 })
		is("all sent", core.AuditCopy{On: true, To: first.Add(4 * time.Second)})

		e.says(&pulsusfake.LogsAnswer{Status: 401})
		next := now.Add(-5 * time.Minute)
		e.many(7, next, time.Second)
		e.until("the failure", func() bool { return !state().Failing.IsZero() })
		got := state()
		if age := time.Since(got.Failing); age < 0 || age > time.Minute {
			t.Errorf("it fails since %v", got.Failing)
		}
		got.Failing = time.Time{}
		if want := (core.AuditCopy{On: true, To: first.Add(4 * time.Second), Waiting: 7, Since: next, Why: core.AuditCopyDenied}); got != want {
			t.Errorf("while it fails: %+v, want %+v", got, want)
		}
		e.many(1000, next.Add(time.Minute), time.Millisecond)
		if got := state(); got.Waiting != 1000 || !got.OrMore {
			t.Errorf("of 1007 %d wait, or more: %v", got.Waiting, got.OrMore)
		}
		c.stop()
		s.CopyOn = false
		is("turned off while it failed", core.AuditCopy{})
		s.CopyOn = true

		e.says(nil)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_export_cursors SET retry_at = NULL, skipped = 12")
		e.copier(24 * time.Hour)
		e.until("the rest", func() bool { return state().Waiting == 0 })
		is("it went on", core.AuditCopy{On: true, To: next.Add(time.Minute + 999*time.Millisecond), Skipped: 12})
	})
}

// itest:audit-copy-state-clocks (ENT-019): which entries were sent goes by where the copy began, and by no clock: begun after an entry of a clock that is ahead it has sent nothing, and the first entry of
// one that is behind is told.
func TestAuditCopyStateClocks(t *testing.T) {
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		s := New(e.db, e.pol)
		s.CopyOn = true
		is := func(what string, want core.AuditCopy) {
			t.Helper()
			if got, err := s.AuditCopy(context.Background(), &core.RequestCtx{Org: e.org}); err != nil || got != want {
				t.Errorf("%s: %+v %v, want %+v", what, got, err, want)
			}
		}
		now := time.Now().UTC().Truncate(time.Microsecond)
		c := e.copier(24 * time.Hour) // of an empty log
		is("begun", core.AuditCopy{On: true})
		c.stop()
		behind := e.write(0, now.Add(-time.Minute))
		e.copier(24 * time.Hour)
		e.until("the line", e.has(1))
		e.until("the mark", func() bool { return e.cursor("last_at") != "-infinity" })
		is("an entry of a clock that is behind", core.AuditCopy{On: true, To: behind})
	})
	copyClusters(t, func(t *testing.T, e *copyEnv) {
		s := New(e.db, e.pol)
		s.CopyOn = true
		e.write(0, time.Now().Add(2*time.Hour))
		e.copier(24 * time.Hour)
		if got, err := s.AuditCopy(context.Background(), &core.RequestCtx{Org: e.org}); err != nil || got != (core.AuditCopy{On: true}) {
			t.Errorf("begun after an entry of a clock that is ahead: %+v %v", got, err)
		}
	})
}
