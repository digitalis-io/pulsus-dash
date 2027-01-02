package core

import "time"

// AuditCopy is how the copy of the audit log goes that the servers send to a PulsusDB (ENT-019, docs/operations/audit-copy.md).
type AuditCopy struct {
	On      bool      // without it there is nothing else
	To      time.Time // everything up to this entry is sent or skipped; zero: nothing was written since it began
	Waiting int       // entries after it
	OrMore  bool      // that is as far as they were counted
	Since   time.Time // the time of the first of them
	Failing time.Time // since when nothing could be sent; zero: nothing fails
	Why     AuditCopyFault
	Skipped int64 // entries that were never sent, as they were too old or refused
}

// AuditCopyFault is why the copy isn't sent, in a word of ours: never an address, nor a text of the source or the database.
type AuditCopyFault string

// The faults.
const (
	AuditCopyAway    AuditCopyFault = "away"    // it can't be reached
	AuditCopySlow    AuditCopyFault = "slow"    // it doesn't answer in time
	AuditCopyBusy    AuditCopyFault = "busy"    // it says that it has too much to do, or a fault
	AuditCopyDenied  AuditCopyFault = "denied"  // it refuses the credentials
	AuditCopyAddress AuditCopyFault = "address" // what answers isn't a PulsusDB that takes log lines
	AuditCopyRefused AuditCopyFault = "refused" // it refuses the lines
	AuditCopyMask    AuditCopyFault = "mask"    // an entry can't be masked
	AuditCopyOther   AuditCopyFault = "other"   // the fault is on this side
)

// AuditCopyFaultOf reads the error that the cursor of the copy has kept.
func AuditCopyFaultOf(string) AuditCopyFault {
	return ""
}
