// Package redact is the outbound redaction hook (T16-019, T18-024): every value a notification
// carries passes a Policy before it is stored or sent. #572 ships the built-in default policy;
// the tenant-configurable policy is #604, which replaces DefaultLoader.
package redact

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Policy masks one value before it can leave in a notification. key is the label or annotation
// name ("" for other strings: groupKey, receiver, generatorURL). Fail closed: any error aborts.
type Policy interface {
	Apply(key, value string) (string, error)
}

// Loader returns the policy of an organisation.
type Loader interface {
	PolicyFor(ctx context.Context, org core.OrgID) (Policy, error)
}

// ErrPolicy is the error of a notification whose redaction failed. It never carries the value.
var ErrPolicy = errors.New("redact: policy failed")
