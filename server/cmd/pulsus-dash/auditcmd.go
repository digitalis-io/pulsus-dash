package main

import (
	"context"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

const auditUsage = "usage: pulsus-dash audit check [flags]"

// cmdAuditCheck follows the chain of the audit log from the oldest entry to the newest (docs/operations/audit-log.md): 0 if it is unbroken, 1 if it isn't or no entry has the hash of --expect, 2 if it
// couldn't be read, 3 if it is unbroken but has entries to look at.
func cmdAuditCheck(ctx context.Context, e runEnv, args []string) int {
	fs := newFlags(e, "audit check")
	path := fs.String("config", "", "configuration file")
	kept := fs.String("expect", "", "a hash that this command gave before: does an entry still have it?")
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	given := false // an empty one is a mistake too, such as of a file that is gone
	fs.Visit(func(f *flag.Flag) { given = given || f.Name == "expect" })
	expect, err := hex.DecodeString(*kept)
	if err != nil || given && len(expect) != 32 {
		return fail(e, exitUsage, "--expect is a hash as this command prints it: 64 digits in hex")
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
		all, err = auditlog.New(u.db, nil).AuditCheckAll(ctx, &core.RequestCtx{Org: install.BootstrapOrg, Actor: commandActor()}, expect)
	}
	if errors.Is(err, core.ErrAuditAfter) {
		return fail(e, exitUsage, "an entry went while the audit log was checked; check it again")
	}
	if err != nil {
		return fail(e, exitUsage, "the audit log couldn't be checked: "+err.Error())
	}
	out := printer(e.Stdout)
	for _, line := range auditSaid(all, given) {
		out("%s", line)
	}
	switch {
	case all.Broken != nil || given && all.Expected.IsZero():
		return exitRuntime
	case all.Unclear.Count+all.Late.Count > 0:
		return exitUnclear
	}
	return exitOK
}

// auditSaid is the outcome in plain words; expect says whether a hash was asked for.
func auditSaid(c core.AuditCheck, expect bool) []string {
	var out []string
	at := func(t time.Time) string { return t.UTC().Format("2 January 2006, 15:04:05 UTC") }
	entry := func(t time.Time) string { return fmt.Sprintf("the entry %d of %s", t.UnixMicro(), at(t)) }
	entries := func(n int) string {
		if n == 1 {
			return "1 entry"
		}
		return counted(n) + " entries"
	}
	ids := func(s core.AuditSome) string {
		var b strings.Builder
		for i, t := range s.At {
			if i > 0 {
				b.WriteString(", ")
			}
			b.WriteString(strconv.FormatInt(t.UnixMicro(), 10))
		}
		if more := s.Count - len(s.At); more > 0 {
			b.WriteString(" and " + counted(more) + " more")
		}
		return b.String()
	}
	but := ""
	if c.Unclear.Count+c.Late.Count > 0 {
		but = ", but for what follows"
	}
	switch b := c.Broken; {
	case b != nil:
		switch {
		case b.Why == core.AuditChanged:
			out = append(out, "Broken: "+entry(b.At)+" isn't as it was written.")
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
			out = append(out, "Before that it is unbroken from "+at(c.From)+" to "+at(c.To)+", "+entries(c.Checked)+but+". What comes after wasn't looked at.")
		}
	case c.Checked > 0:
		start := " It begins with the very first entry."
		if c.Start == core.AuditContinues {
			start = " It goes on from older ones that aren't kept any more."
		}
		out = append(out, "Unbroken from "+at(c.From)+" to "+at(c.To)+", "+entries(c.Checked)+but+"."+start)
	case c.Hash == nil:
		out = append(out, "The log is empty: there is no entry, and no sign of an earlier one.")
	default:
		out = append(out, "Unbroken: no entry is as new as the log is kept, and the last one that was written is accounted for.")
	}
	if n := c.Unclear.Count; n > 0 {
		whether := "whether it is as it was written"
		if n > 1 {
			whether = "whether they are as they were written"
		}
		out = append(out, "Of "+entries(n)+" of an earlier release nobody can tell "+whether+": "+ids(c.Unclear)+".")
	}
	if n := c.Late.Count; n > 0 {
		have := " has"
		if n > 1 {
			have = " have"
		}
		out = append(out, entries(n)+have+" a hash as an earlier release wrote it, long after this one began to write: "+ids(c.Late)+". That is right only if a server of that release ran then.")
	}
	switch {
	case !expect:
	case c.Checked == 0 && c.Broken == nil && !c.Expected.IsZero():
		out = append(out, fmt.Sprintf("The hash that you gave is still that of the last entry, %d of %s.", c.Expected.UnixMicro(), at(c.Expected)))
	case !c.Expected.IsZero() && but == "":
		out = append(out, "The hash that you gave is that of "+entry(c.Expected)+": all up to it is as it was then.")
	case !c.Expected.IsZero():
		out = append(out, "The hash that you gave is that of "+entry(c.Expected)+": no other hash up to it has changed since.")
	case c.Broken != nil:
		out = append(out, "Up to there no entry has the hash that you gave.")
	default:
		out = append(out, "No entry has the hash that you gave. Its entry is too old by now, or the log was cut off or written anew.")
	}
	switch {
	case c.Broken != nil: // its last hash isn't the log's
		out = append(out, "Read on in docs/operations/audit-log.md.")
	case c.Checked > 0:
		out = append(out, fmt.Sprintf("Last hash: %x, of %s", c.Hash, entry(c.To)))
	case c.Hash != nil:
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
