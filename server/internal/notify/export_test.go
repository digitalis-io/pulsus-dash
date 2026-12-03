package notify

import "time"

// Test access to the worker's hooks (worker_itest_test.go, claim_itest_test.go).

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
)

// SetHooks installs the test hooks on o.
func SetHooks(o *Options, at func(HookPoint, *HookInfo) bool, finalised func(*HookInfo, int64)) {
	o.hooks = hooks{at: at, finalised: finalised}
}

// SetStatsEvery sets the stats loop's interval on o.
func SetStatsEvery(o *Options, d time.Duration) { o.statsEvery = d }
