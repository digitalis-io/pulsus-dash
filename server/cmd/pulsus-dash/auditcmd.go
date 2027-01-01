package main

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

const auditUsage = "usage: pulsus-dash audit check [flags]"

// cmdAuditCheck follows the chain of the audit log from the oldest entry to the newest (docs/operations/audit-log.md): 0 if it is unbroken, 1 if it isn't, 2 if it couldn't be read.
func cmdAuditCheck(ctx context.Context, e runEnv, args []string) int {
	fs := newFlags(e, "audit check")
	path := fs.String("config", "", "configuration file")
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	u, err := openUsers(ctx, e, *path)
	if err != nil {
		_ = failErr(e, err)
		return exitUsage
	}
	defer u.db.Close()
	var all core.AuditCheck
	install, err := u.db.InstallState(ctx)
	if err == nil {
		all, err = auditlog.New(u.db, nil).AuditCheckAll(ctx, &core.RequestCtx{Org: install.BootstrapOrg, Actor: commandActor()}, nil)
	}
	if errors.Is(err, core.ErrAuditAfter) {
		return fail(e, exitUsage, "an entry went while the audit log was checked; check it again")
	}
	if err != nil {
		return fail(e, exitUsage, "the audit log couldn't be checked: "+err.Error())
	}
	out := printer(e.Stdout)
	for _, line := range auditSaid(all) {
		out("%s", line)
	}
	if all.Broken != nil {
		return exitRuntime
	}
	return exitOK
}

// auditSaid is the outcome in plain words.
func auditSaid(c core.AuditCheck) []string {
	var out []string
	at := func(t time.Time) string { return t.UTC().Format("2 January 2006, 15:04:05 UTC") }
	entry := func(t time.Time) string { return fmt.Sprintf("the entry %d of %s", t.UnixMicro(), at(t)) }
	entries := counted(c.Checked) + " entries"
	if c.Checked == 1 {
		entries = "1 entry"
	}
	if b := c.Broken; b != nil {
		switch {
		case b.Why == core.AuditChanged:
			out = append(out, "Broken: "+entry(b.At)+" isn't as it was written. Somebody has changed it in the database.")
		case b.Why == core.AuditEnd && b.At.IsZero():
			out = append(out, "Broken: entries were written, and none of them is there.")
		case b.Why == core.AuditEnd:
			out = append(out, "Broken: the log doesn't end with what was written last. After "+entry(b.At)+" some are missing, or the last ones were put in.")
		case b.After.IsZero():
			out = append(out, "Broken: what came before "+entry(b.At)+", the oldest, is missing, or that one was put in.")
		default:
			out = append(out, "Broken: between "+entry(b.After)+" and "+entry(b.At)+" something is missing, or one of the two was put in.")
		}
		if c.Checked > 0 {
			out = append(out, "Before that it is unbroken from "+at(c.From)+" to "+at(c.To)+", "+entries+". What comes after wasn't looked at.")
		}
	} else if c.Checked == 0 {
		if c.Hash == nil {
			return []string{"Unbroken: nothing was ever written."}
		}
		out = append(out, "Unbroken: no entry is as new as the log is kept, and the last one that was written is accounted for.")
	} else {
		start := " It begins with the very first entry."
		if c.Start == core.AuditContinues {
			start = " It goes on from older ones that aren't kept any more."
		}
		out = append(out, "Unbroken from "+at(c.From)+" to "+at(c.To)+", "+entries+"."+start)
	}
	if c.Hash != nil {
		out = append(out, fmt.Sprintf("Last hash: %x", c.Hash))
	}
	return out
}

// counted is a number with commas.
func counted(n int) string {
	s := strconv.Itoa(n)
	for i := len(s) - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}
