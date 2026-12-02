// Package alertlinks is the query hash of rule links (T16-032). Stub.
package alertlinks

import "github.com/digitalis-io/pulsus-dash/server/internal/spec"

// Query is one ref of a rule or a panel.
type Query struct{ Ref, Lang, Text string }

// MissingRefError names a ref the closure needs and the queries lack.
type MissingRefError struct{ Ref string }

func (e *MissingRefError) Error() string { return "alertlinks: missing ref " + e.Ref }

// ReferencedRefs returns the refs expr names. Stub.
func ReferencedRefs(expr string) []string { return nil }

// PanelQueries returns a panel's refs. Stub.
func PanelQueries(p spec.Panel) []Query { return nil }

// Closure returns refs and the refs their expressions name. Stub.
func Closure(qs []Query, refs []string) ([]Query, error) { return nil, nil }

// Canonical returns the JCS of the closure. Stub.
func Canonical(qs []Query, refs []string) ([]byte, error) { return nil, nil }

// QueryHash returns the T16-032 hash. Stub.
func QueryHash(qs []Query, refs []string) (string, error) { return "", nil }
