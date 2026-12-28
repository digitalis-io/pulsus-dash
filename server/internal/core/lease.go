package core

import (
	"errors"
	"time"

	"github.com/google/uuid"
)

// The leases the migration seeds in job_leases (ADR-0073 §1, §3).
const (
	JobAlertingLeader   = "alerting/leader"
	JobAlertingWatchdog = "alerting/watchdog"
)

// ErrFenced is returned by a fenced transaction whose guard found no row: another holder, or a
// newer token, owns the lease (ADR-0073 §2, T11-011). The writer steps down.
var ErrFenced = errors.New("lease: fenced: another holder or a newer token owns the lease")

// ErrNeedsSession is returned when a lease connection is not session-affine: two transactions on
// it reported different backends, or another role than the main pool's (ADR-0073 §1).
var ErrNeedsSession = errors.New("lease: the lease connection is not session-affine (transaction-mode pooler?)")

// Fence identifies one leadership term: the lease, its holder and the token of the acquisition.
type Fence struct {
	JobKey string
	Holder uuid.UUID
	Token  int64
}

// LeaseRow is a job_leases row as an acquire attempt saw it. PGNow is the transaction's now();
// Live reports expires_at > PGNow. '-infinity' reads as the zero time.
type LeaseRow struct {
	Holder                       uuid.UUID
	Fencing                      int64
	AcquiredAt, ExpiresAt, PGNow time.Time
	Live                         bool
}

// AcquireResult is the outcome of one acquire attempt: Acquired, and the row after it. Adopted
// means the live lease was already this holder's (committed by an earlier attempt whose outcome
// was not recorded): it is taken over unchanged, with its token and expiry.
type AcquireResult struct {
	Acquired bool
	Adopted  bool
	Row      LeaseRow
}

// Member is a live serve process (members row, T11 §4.6). Stats is the JSON of members.stats (nil
// is NULL), built per heartbeat: "querySourceWedged": true after the evaluator abdicated (#569),
// "pulsusdb": {"okAtMs", "failingSinceMs"}, the prober's object, while candidacy lasts (#593), and
// what sign-in needs to know of the process (#60, auth.Service.Stats).
type Member struct {
	Instance             uuid.UUID
	Name, Version        string
	Roles                []string
	StartedAt, Heartbeat time.Time
	Stats                []byte
	// Capabilities are the features this binary obeys (members.capabilities, #633): written on
	// every heartbeat; a binary of an earlier release writes none.
	Capabilities []string
}

// CapRateLimitsV1 is the capability of a binary that obeys notification rate limits, host limits
// and email digest mode (#633, T16-015): they are enforced only while every live member has it.
const CapRateLimitsV1 = "rate_limits_v1"

// CapWebhookAuthV1 is the capability of a binary that sends webhooks with client certificates and
// OAuth2 client credentials (#602, ADR-0085): such settings are saved only while every live member
// has it, and their jobs are visible only to a session that declares it (pulsus.caps).
const CapWebhookAuthV1 = "webhook_auth_v1" // #nosec G101 -- a capability name, not a credential

// CapSessionsV1 is the capability of a binary that knows sign-in (#60): while sign-in is on, only a process
// that declares it may take or renew a job lease (the job_leases_sign_in_bar trigger).
const CapSessionsV1 = "sessions_v1"

// CapSignInV1 is the capability of a binary that keeps Personal boards to their owner in the database too, and knows
// what the day of sign-in does (#60 part E, migration 50): sign-in is only turned on while every live member has it.
const CapSignInV1 = "sign_in_v1"

// CapTrustedProxies is the capability of a process whose server.trusted_proxies is set, an empty list
// included (#60): it can tell clients apart by address, and without that sign-in doesn't run.
const CapTrustedProxies = "trusted_proxies"

// CapTokensV1 is the capability of a binary that checks access tokens (#60, migration 51): none is made while a live
// member lacks it, because an older one ignores them, and while sign-in is off it takes everybody for the local administrator.
const CapTokensV1 = "api_tokens_v1" // #nosec G101 -- a capability name, not a credential
