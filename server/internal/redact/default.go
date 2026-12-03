package redact

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

type defaultPolicy struct{}

func (defaultPolicy) Apply(_, value string) (string, error) { return value, nil }

// Default is the built-in policy.
func Default() Policy { return defaultPolicy{} }

type defaultLoader struct{}

func (defaultLoader) PolicyFor(context.Context, core.OrgID) (Policy, error) { return Default(), nil }

// DefaultLoader returns Default() for every organisation.
func DefaultLoader() Loader { return defaultLoader{} }
