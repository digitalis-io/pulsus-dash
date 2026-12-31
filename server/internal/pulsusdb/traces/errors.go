package traces

import "net/http"

// PlanErrorKind classifies a planning refusal.
type PlanErrorKind int

// The planning refusals.
const (
	ErrInput           PlanErrorKind = iota + 1 // a request member out of range or malformed, or a value that cannot be written
	ErrVariableMissing                          // a referenced variable without a value
	ErrProcessingCap                            // the substituted text would exceed MaxExpandedBytes
	ErrSentTooLarge                             // the URL-encoded planned text exceeds MaxEncodedBytes
)

// FieldError is one field of a refusal: a JSON pointer into the request and a message key.
type FieldError struct{ Pointer, MessageKey string }

// PlanError is a planning refusal. It never carries the query text or a variable value.
type PlanError struct {
	Kind    PlanErrorKind
	Message string
	Fields  []FieldError
	// Planned is set on every ErrSentTooLarge (the full plan) and nil otherwise.
	Planned *Planned
}

func (e *PlanError) Error() string { return "traces: plan: " + e.Message }

// Status is the HTTP status of the refusal: 413 for the two size refusals, else 400.
func (e *PlanError) Status() int {
	if e.Kind == ErrProcessingCap || e.Kind == ErrSentTooLarge {
		return http.StatusRequestEntityTooLarge
	}
	return http.StatusBadRequest
}
