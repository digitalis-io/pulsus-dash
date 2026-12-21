package contacts

import (
	"context"
	"strconv"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The webhook_auth_v1 roll-out (#602 §4, ADR-0085): settings with a client certificate or OAuth2
// are saved only while every live member has the capability (its activation read FOR SHARE until
// COMMIT, so a non-capable heartbeat waits for the save, then deactivates), and the save marks the
// integration's pending jobs, so an older worker never claims them. The save holds the contact point
// FOR UPDATE first; the delivery job insert trigger reads it FOR SHARE.

// authIssue is a gated integration's pointer: auth.kind for OAuth2, tls.clientCert for a client
// certificate; "" when the integration needs no capability.
func authIssue(i int, in integ) string {
	if in.Kind != "webhook" {
		return ""
	}
	s, _ := in.Settings.(map[string]any)
	base := "/integrations/" + strconv.Itoa(i) + "/settings"
	if a, _ := s["auth"].(map[string]any); a != nil && a["kind"] == "oauth2" {
		return base + "/auth/kind"
	}
	if t, _ := s["tls"].(map[string]any); t != nil && t["clientCert"] != nil {
		return base + "/tls/clientCert"
	}
	return ""
}

// gateWebhookAuth refuses the save while webhook_auth_v1 is not active, when any integration
// needs it (contact.webhook.rollout_pending at each such integration). It returns the uids of
// the integrations that need it.
func (s *Service) gateWebhookAuth(ctx context.Context, tx *store.OrgTx, p *prepared) ([]string, error) {
	var uids []string
	var issues []core.FieldIssue
	for i, in := range p.Integrations {
		if ptr := authIssue(i, in); ptr != "" {
			uids = append(uids, in.UID)
			issues = append(issues, core.FieldIssue{Pointer: ptr, Key: "contact.webhook.rollout_pending"})
		}
	}
	if len(uids) == 0 {
		return nil, nil
	}
	active, err := tx.CapActive(ctx, core.CapWebhookAuthV1)
	if err != nil {
		return nil, err
	}
	call(s.hooks.afterGate)
	if !active {
		return nil, &core.FieldsError{Fields: issues}
	}
	return uids, nil
}

// hideAuthJobs marks the pending jobs of the gated integrations of the contact point (held FOR
// UPDATE) as needing webhook_auth_v1.
func hideAuthJobs(ctx context.Context, tx *store.OrgTx, id uuid.UUID, uids []string) error {
	if len(uids) == 0 {
		return nil
	}
	_, err := tx.HideAuthJobs(ctx, id, uids)
	return err
}
