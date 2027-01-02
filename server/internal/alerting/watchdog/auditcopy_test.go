package watchdog

import (
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// unit:watchdog-audit-copy (ENT-019, T19-011): one warning once the copy has waited for more than an hour and gets nowhere, which says since when and why, and ends with the waiting or as soon as
// it moves. A server that hasn't looked for long doesn't begin one, nor end that of another.
func TestDetectAuditCopy(t *testing.T) {
	key := Key{core.PipelineAuditCopyBehind, subjectOrg}
	in := healthy()
	for _, c := range []struct {
		since time.Time
		want  bool
	}{{time.Time{}, false}, {t0.Add(-time.Hour), false}, {t0.Add(-time.Hour - time.Second), true}} {
		in.Copy = CopyInput{Since: c.since, Why: core.AuditCopyDenied, Stands: true}
		got := Detect(in)
		if (len(got) == 1) != c.want {
			t.Fatalf("waiting since %v: %+v", c.since, got)
		}
		if c.want && (got[0].Key != key || len(got[0].Detail) != 2 || got[0].Detail["since"] != stamp(c.since) || got[0].Detail["reason"] != "denied") {
			t.Errorf("it says %+v", got[0])
		}
	}
	old := t0.Add(-2 * time.Hour)
	for _, c := range []struct {
		stands, moved, firing, want bool
	}{{false, false, false, false}, {false, true, false, false}, {false, false, true, true}, {false, true, true, false}, {true, false, false, true}, {true, false, true, true}} {
		look := healthy()
		look.Copy, look.Firing = CopyInput{Since: old, Stands: c.stands, Moved: c.moved}, map[Key]bool{key: c.firing}
		if got := Detect(look); (len(got) == 1) != c.want {
			t.Errorf("%+v: %+v", c, got)
		}
	}
	rows := Reconcile(nil, Detect(in), t0)
	m := Member{Key: rows[0].Key, Detail: rows[0].Detail}
	if l := memberLabels(m); l["severity"] != "warning" || l["pulsus_meta"] != "audit_copy_behind" {
		t.Errorf("its labels are %v", l)
	}
	if got := summary(m); got != "the copy of the audit log isn't sent" {
		t.Errorf("its summary is %q", got)
	}
	in.Copy = CopyInput{}
	if rows = Reconcile(rows, Detect(in), t0.Add(time.Minute)); len(rows) != 1 || rows[0].State != StateResolved {
		t.Errorf("after it went on: %+v", rows)
	}
}
