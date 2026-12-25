//go:build itest

package notify

import "time"

// Itest access to the worker's hooks (this package's itests and the contact-point itests);
// compiled only with -tags itest.

// HookPoint is a point of a run where the test hook is called.
type HookPoint = hookPoint

// The hook points.
const (
	HookClaimed     = hookClaimed
	HookBeforeCheck = hookBeforeCheck
	HookBeforeMark  = hookBeforeMark
	HookAfterMark   = hookAfterMark
	HookAfterSend   = hookAfterSend
	HookFinalise    = hookFinalise
	HookInMark      = hookInMark
	HookClaimStart  = hookClaimStart
	HookLoadSecrets = hookLoadSecrets
	HookBeforeSend  = hookBeforeSend
	HookLimits      = hookLimits
	HookBuckets     = hookBuckets
	HookBeforeSeq   = hookBeforeSeq
	// The render's load transaction, before and after its contact point and library read (#628).
	HookLoadTemplates      = hookLoadTemplates
	HookAfterLoadTemplates = hookAfterLoadTemplates
	// The mark transaction of an owner job, its lineage read FOR SHARE and live (#703).
	HookGated = hookGated
	// After a token request's result, before its outcome is written or the mark (#602).
	HookAfterToken = hookAfterToken
	// The transaction of the new alerts' lookup, before its statement (#783).
	HookNewLookup = hookNewLookup
)

// FinaliseLimit is the finalise's minimum budget, the old flat one (#716).
const FinaliseLimit = finaliseLimit

// SetHooks installs the test hooks on o.
func SetHooks(o *Options, at func(HookPoint, *HookInfo) bool, finalised func(*HookInfo, int64)) {
	o.hooks = hooks{at: at, finalised: finalised}
}

// SetPauseRecheck sets how long a job of a paused rule is deferred on o.
func SetPauseRecheck(o *Options, d time.Duration) { o.pauseRecheck = d }

// SetTicketSettle sets how long a create without an answer holds the messages of its ticket on o (#757).
func SetTicketSettle(o *Options, d time.Duration) { o.ticketSettle = d }
