// Package redact is the outbound redaction hook (T16-019, T18-024): every value a notification
// carries passes a Policy before it is stored or sent. A policy is the non-removable built-in
// floor plus the organisation's own document (redaction_policies, #604): protected keys, the
// phone and ip detectors, and RE2 rules. The Loader reads the document's version inside the
// caller's transaction and recompiles on change.
package redact

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Policy masks one value before it can leave in a notification. key is the label or annotation
// name ("" for other strings: receiver, generatorURL, externalURL, the reason, label names).
// Fail closed: any error aborts. A Policy is immutable and safe for concurrent use.
type Policy interface {
	Apply(key, value string) (string, error)
}

// Source reads the organisation's policy row in the caller's organisation-bound transaction
// (*store.OrgTx): the row's version, and its document only when the version differs from known.
// No row is (0, nil, nil).
type Source interface {
	RedactionPolicyIfChanged(ctx context.Context, known int64) (int64, []byte, error)
}

// Loader returns the policy of an organisation. An error wrapping ErrPolicy is an unusable
// document (fail closed); any other error is a failed read (transient). Otherwise the policy is
// not nil.
type Loader interface {
	PolicyFor(ctx context.Context, org core.OrgID, src Source) (Policy, error)
}

// ErrPolicy is the error of a notification whose redaction failed: an unusable policy or an
// Apply failure. It never carries the value.
var ErrPolicy = errors.New("redact: policy failed")
