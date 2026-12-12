//go:build itest

package rules

import (
	"errors"
	"fmt"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-managed-lock (#672 §5, T11-019): a rule managed from its source refuses every write
// of the rule API, after the read, write and ETag checks, and writes nothing.

// manage sets the rule's managed_by as Git sync would (M-UI6).
func (e *env) manage(t *testing.T, uid, by string) {
	t.Helper()
	storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET managed_by = $2 WHERE uid = $1", uid, by)
}

// ruleRow is what a refused write must leave as it was: the rule's head, ETag, pause flag and
// deletion, its versions, link rows and pause spans, and every audit event.
func (e *env) ruleRow(t *testing.T, uid string) string {
	t.Helper()
	q := func(sql string) string { return fmt.Sprint(storetest.QueryRows(t, e.db.SuperURL, sql, uid)) }
	return q(`SELECT head_version::text, etag::text, paused::text, (deleted_at IS NULL)::text FROM alert_rules WHERE uid = $1`) +
		q(`SELECT count(*)::text FROM alert_rule_versions v JOIN alert_rules r ON r.id = v.rule_id WHERE r.uid = $1`) +
		q(`SELECT l.board_uid || '/' || l.panel_id || '/' || l.link_state FROM alert_rule_links l JOIN alert_rules r ON r.id = l.rule_id
			WHERE r.uid = $1 ORDER BY 1`) +
		q(`SELECT count(*)::text || '/' || count(s.resumed_at)::text FROM rule_pause_spans s JOIN alert_rules r ON r.id = s.rule_id WHERE r.uid = $1`) +
		fmt.Sprint(storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM audit_events"))
}

func TestManagedRefusesSave(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			v1 := specMap(t, nil)
			uid := e.createRule(t, e.org, v1)
			e.manage(t, uid, "git:ops")
			before := e.ruleRow(t, uid)
			v2 := specMap(t, func(m map[string]any) { m["title"] = "Renamed in the UI" })
			if _, err := e.svc.SaveRule(itestCtx(t), e.rc(e.org), uid, 1, v2); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("save a new title: %v, want ErrRuleManaged", err)
			}
			if _, err := e.svc.SaveRule(itestCtx(t), e.rc(e.org), uid, 1, v1); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("save the same spec: %v, want ErrRuleManaged", err)
			}
			if got := e.headOf(t, uid); got != "1/1" {
				t.Errorf("head %s, want 1/1", got)
			}
			if after := e.ruleRow(t, uid); after != before {
				t.Errorf("refused saves wrote: %s, want %s", after, before)
			}
		})
	}
}

func TestManagedRefusesDelete(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			b := e.boardAt(t, e.org, 42)
			uid := e.linkedRule(t, b, nil)
			e.manage(t, uid, "git:ops")
			before := e.ruleRow(t, uid)
			if err := e.svc.DeleteRule(itestCtx(t), e.rc(e.org), uid, 1); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("delete: %v, want ErrRuleManaged", err)
			}
			if after := e.ruleRow(t, uid); after != before {
				t.Errorf("refused delete wrote: %s, want %s", after, before)
			}
		})
	}
}

func TestManagedRefusesPauseResume(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			uid := e.createRule(t, e.org, specMap(t, nil))
			e.manage(t, uid, "terraform")
			before := e.ruleRow(t, uid)
			if _, err := e.svc.SetPaused(itestCtx(t), e.rc(e.org), uid, 1, core.PauseOn); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("pause: %v, want ErrRuleManaged", err)
			}
			if after := e.ruleRow(t, uid); after != before {
				t.Errorf("refused pause wrote: %s, want %s", after, before)
			}
			// Paused by its source: a resume from the API is refused too.
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET paused = true WHERE uid = $1", uid)
			before = e.ruleRow(t, uid)
			if _, err := e.svc.SetPaused(itestCtx(t), e.rc(e.org), uid, 1, core.PauseOff); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("resume: %v, want ErrRuleManaged", err)
			}
			// Already in that state: still refused, before the no-op.
			if _, err := e.svc.SetPaused(itestCtx(t), e.rc(e.org), uid, 1, core.PauseOn); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("pause a paused rule: %v, want ErrRuleManaged", err)
			}
			if after := e.ruleRow(t, uid); after != before {
				t.Errorf("refused resume wrote: %s, want %s", after, before)
			}
		})
	}
}

// TestManagedRefusesLinkWrites guards #579's and #530's refusals: pin, detach and re-sync.
func TestManagedRefusesLinkWrites(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			b, uid := drifted(t, e)
			other := e.boardAt(t, e.org, 1)
			e.manage(t, uid, "git:ops")
			before := e.writes(t)
			ctx, rc := itestCtx(t), e.rc(e.org)
			if _, err := e.svc.PinLink(ctx, rc, uid, 1, core.RulePin{Board: other, Panel: "p-1", Refs: []string{"A"}}); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("pin: %v, want ErrRuleManaged", err)
			}
			if _, err := e.svc.DetachLink(ctx, rc, uid, b, "p-1", 1); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("detach: %v, want ErrRuleManaged", err)
			}
			if _, err := e.svc.ResyncLink(ctx, rc, uid, b, "p-1", 1, nil); !errors.Is(err, core.ErrRuleManaged) {
				t.Errorf("re-sync: %v, want ErrRuleManaged", err)
			}
			if after := e.writes(t); after != before {
				t.Errorf("refused link writes wrote: %s, want %s", after, before)
			}
		})
	}
}

// TestManagedStaleETagIsConflict: the ETag is checked before managed_by (§4.1).
func TestManagedStaleETagIsConflict(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			uid := e.createRule(t, e.org, specMap(t, nil))
			e.manage(t, uid, "git:ops")
			var ce *core.RuleConflictError
			v2 := specMap(t, func(m map[string]any) { m["title"] = "Renamed" })
			if _, err := e.svc.SaveRule(itestCtx(t), e.rc(e.org), uid, 7, v2); !errors.As(err, &ce) {
				t.Errorf("save with a stale ETag: %v, want a RuleConflictError", err)
			}
			if err := e.svc.DeleteRule(itestCtx(t), e.rc(e.org), uid, 7); !errors.As(err, &ce) {
				t.Errorf("delete with a stale ETag: %v, want a RuleConflictError", err)
			}
			if _, err := e.svc.SetPaused(itestCtx(t), e.rc(e.org), uid, 7, core.PauseOn); !errors.As(err, &ce) {
				t.Errorf("pause with a stale ETag: %v, want a RuleConflictError", err)
			}
		})
	}
}

// TestManagedHiddenFromNonReader (T16-036): a caller who cannot read the rule learns nothing,
// managed or not.
func TestManagedHiddenFromNonReader(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			uid := e.createRule(t, e.org, specMap(t, nil))
			e.manage(t, uid, "git:ops")
			a := &testAuthz{t: t, superURL: e.db.SuperURL, readTeams: map[string]bool{"someone-else": true}}
			svc := NewWith(e.app, nil, Options{Authz: a})
			ctx, rc := itestCtx(t), e.rc(e.org)
			if _, err := svc.SaveRule(ctx, rc, uid, 1, specMap(t, nil)); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("save: %v, want ErrNotFound", err)
			}
			if err := svc.DeleteRule(ctx, rc, uid, 1); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("delete: %v, want ErrNotFound", err)
			}
			if _, err := svc.SetPaused(ctx, rc, uid, 1, core.PauseOn); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("pause: %v, want ErrNotFound", err)
			}
		})
	}
}
