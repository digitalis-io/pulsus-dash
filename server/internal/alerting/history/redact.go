package history

import (
	"encoding/json"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Display redaction (#576 §4.5, T16-019): the values a user controls pass the organisation's
// notification policy before they are shown: label and annotation keys and values (redact.Map),
// the rule title, the contact point name and an attempt's reason (Apply with no key). Uids,
// states, times, counts, opaque ids, routeId, errorClass and outcome are exempt. Any failure is
// errRedaction (503 redaction_policy_failed): fail closed, nothing is shown unmasked.

// errRedaction is a policy that failed on a value.
var errRedaction = &core.HistoryUnavailable{Reason: core.ReasonRedactionFailed, Err: redact.ErrPolicy}

// errBadLabels is a stored label or annotation object that is not a map of strings.
var errBadLabels = errors.New("history: stored labels are not an object of strings")

// redactMap decodes a stored JSON object of strings and redacts it.
func redactMap(p redact.Policy, raw []byte) (map[string]string, error) {
	m := map[string]string{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, errBadLabels
		}
	}
	out, err := redact.Map(p, m)
	if err != nil {
		return nil, errRedaction
	}
	return out, nil
}

// redactText redacts one value shown without a key.
func redactText(p redact.Policy, s string) (string, error) {
	if s == "" {
		return "", nil
	}
	out, err := p.Apply("", s)
	if err != nil {
		return "", errRedaction
	}
	return out, nil
}

// matches reports whether redacted labels satisfy every matcher (on the masks).
func matches(labels map[string]string, ms []core.LabelMatcher) bool {
	for _, m := range ms {
		v, ok := labels[m.Name]
		if m.Negate == (ok && v == m.Value) {
			return false
		}
	}
	return true
}
