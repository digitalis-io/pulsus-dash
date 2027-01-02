package core

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// AuditCopy is how the copy of the audit log goes that the servers send to a PulsusDB (ENT-019, docs/operations/audit-copy.md).
type AuditCopy struct {
	On      bool      // without it there is nothing else
	To      time.Time // everything up to this entry is sent or skipped; zero: nothing was written since it began
	Waiting int       // entries after it
	OrMore  bool      // that is as far as they were counted
	Since   time.Time // the time of the first of them
	Failing time.Time // since when nothing could be sent; zero: nothing fails
	Why     AuditCopyFault
	Entry   time.Time // the entry that holds up the rest, of AuditCopyMask alone
	Skipped int64     // entries that were never sent, as they were too old or refused
}

// AuditCopyFault is why the copy isn't sent, in a word of ours: never an address, nor a text of the source or the database.
type AuditCopyFault string

// The faults.
const (
	AuditCopyAway        AuditCopyFault = "away"        // it can't be reached
	AuditCopyCertificate AuditCopyFault = "certificate" // its certificate isn't trusted
	AuditCopySlow        AuditCopyFault = "slow"        // it doesn't answer in time
	AuditCopyBusy        AuditCopyFault = "busy"        // it says that it has too much to do, or a fault
	AuditCopyDenied      AuditCopyFault = "denied"      // it refuses the credentials
	AuditCopyAddress     AuditCopyFault = "address"     // what answers isn't a PulsusDB that takes log lines
	AuditCopyRefused     AuditCopyFault = "refused"     // it refuses the lines
	AuditCopyMask        AuditCopyFault = "mask"        // an entry can't be masked
	AuditCopyOther       AuditCopyFault = "other"       // the fault is on this side
)

// auditCopyFaults are the errors that the copy's sender and pushto give, by how they begin; the first that fits counts.
var auditCopyFaults = []struct {
	begins string
	is     AuditCopyFault
}{
	{"the source doesn't answer in time", AuditCopySlow},
	{"the source answers 401", AuditCopyDenied}, {"the source answers 403", AuditCopyDenied},
	{"the source answers 404", AuditCopyAddress}, {"the source answers 405", AuditCopyAddress}, {"the source answers 415", AuditCopyAddress},
	{"the source answers 408", AuditCopyBusy}, {"the source answers 429", AuditCopyBusy}, {"the source answers 5", AuditCopyBusy},
	{"the source answers 4", AuditCopyRefused}, {"the source took none", AuditCopyRefused},
	{"the source answers ", AuditCopyAddress}, // a redirect, or a 200 of something else
	{"the source's certificate", AuditCopyCertificate},
	{"the source", AuditCopyAway}, {"the connection to the source", AuditCopyAway},
}

// AuditCopyFaultOf reads the error that the cursor of the copy has kept; what isn't the source's is AuditCopyOther, such as a text of the database.
func AuditCopyFaultOf(kept string) AuditCopyFault {
	if kept == "" {
		return ""
	}
	for _, f := range auditCopyFaults {
		if strings.HasPrefix(kept, f.begins) {
			return f.is
		}
	}
	if !AuditCopyEntryOf(kept).IsZero() {
		return AuditCopyMask
	}
	return AuditCopyOther
}

var auditCopyEntry = regexp.MustCompile(`^the entry ([0-9]{1,18}) can't be masked`)

// AuditCopyEntryOf is the time of the entry that the error names as one that can't be masked, and zero if it names none.
func AuditCopyEntryOf(kept string) time.Time {
	m := auditCopyEntry.FindStringSubmatch(kept)
	if m == nil {
		return time.Time{}
	}
	us, _ := strconv.ParseInt(m[1], 10, 64) // digits that fit
	return time.UnixMicro(us).UTC()
}
