package auditlog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// What the API of silences, rules and incidents masks by the organisation's redaction policy, the log masks too: by the policy of now, for everybody, and in old entries as in new ones.
// Without a policy that can be used none of it is told.

// masked reports whether the policy has a say in entries about the kind.
func masked(kind string) bool { return kind == "silence" || kind == "alert_rule" || kind == "incident" }

// policy is the redaction policy for the entries; nil if none of them needs it or the stored one can't be used. A failed read is an error.
func (s *Service) policy(ctx context.Context, tx *store.OrgTx, rows []store.AuditRow) (redact.Policy, error) {
	for _, r := range rows {
		if !masked(r.ResourceKind) {
			continue
		}
		p, err := s.pol.PolicyFor(ctx, tx.OrgID(), tx)
		if errors.Is(err, redact.ErrPolicy) {
			return nil, nil //nolint:nilnil // the loader has logged it; what needs the policy is withheld
		}
		return p, err
	}
	return nil, nil //nolint:nilnil // none is needed
}

// maskName is the name of a rule or an incident as the lists of them have it, "" if the policy can't say.
func maskName(p redact.Policy, name string) string {
	if p == nil {
		return ""
	}
	out, err := p.Apply("", name)
	if err != nil {
		return ""
	}
	return out
}

// maskSilence is the diff of a silence with its scope as the API of silences shows it. An alert that it names is stored as a hash over the
// alert's labels, which a guess could confirm, so that is masked whatever the policy says.
func maskSilence(p redact.Policy, diff []byte) ([]byte, error) {
	if p == nil {
		return nil, redact.ErrPolicy
	}
	if diff == nil {
		return nil, nil
	}
	var d map[string]json.RawMessage
	if err := json.Unmarshal(diff, &d); err != nil {
		return nil, fmt.Errorf("auditlog: diff of a silence: %w", err)
	}
	if raw, ok := d["scope"]; ok {
		scope, err := silences.ParseScope(raw)
		if err != nil {
			return nil, err
		}
		if scope, err = scope.Masked(p); err != nil {
			return nil, err
		}
		for i := range scope.Alerts {
			scope.Alerts[i].Instance = core.MaskedHash
		}
		if d["scope"], err = json.Marshal(scope); err != nil {
			return nil, err
		}
	}
	return json.Marshal(d)
}
