package gateway

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// pushKeyRoute is GET /api/dash/v1/alerting/push/vapid-key (#662 §3.6): the organisation's VAPID
// public key, the applicationServerKey a browser subscribes with (epic #16). Hand-written like
// the other alerting routes, described in api/openapi.yaml and excluded from the generated server.
// Organisation-scoped (x-permission alert.contact.read); the local principal holds every
// permission (D12).
const pushKeyRoute = "/api/dash/v1/alerting/push/vapid-key"

// pushKeyTimeout bounds the read, the key's creation on first use included: past it the route
// answers 503.
const pushKeyTimeout = 5 * time.Second

// pushKeyLen is an uncompressed P-256 point's length.
const pushKeyLen = 65

// pushKeyRoutes serves the organisation's VAPID public key over Deps.PushKey.
type pushKeyRoutes struct{ d Deps }

func (a *pushKeyRoutes) mount(r chi.Router) { r.Get(pushKeyRoute, a.get) }

// pushVapidKeyJSON is the PushVapidKey schema: the key as unpadded base64url (87 characters).
type pushVapidKeyJSON struct {
	PublicKey string `json:"publicKey"`
}

func (a *pushKeyRoutes) get(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), pushKeyTimeout)
	defer cancel()
	if a.d.PushKey == nil || a.d.Org.IsZero() {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	key, err := a.d.PushKey(ctx, a.d.Org)
	switch {
	case errors.Is(err, secrets.ErrDisabled):
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgSecretStoreOff,
			Hint: hint("reason", "secret_store_unconfigured")})
		return
	case err == nil && len(key) != pushKeyLen:
		err = errors.New("the VAPID public key is not 65 bytes")
		fallthrough
	case err != nil:
		if !errors.Is(err, context.Canceled) {
			a.d.Logger.ErrorContext(ctx, "push vapid key", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	// A replaced key (secrets recover, #603) must reach the next subscription, so nothing is reused
	// without asking.
	w.Header().Set("Cache-Control", "private, no-cache")
	writeJSON(w, http.StatusOK, pushVapidKeyJSON{PublicKey: base64.RawURLEncoding.EncodeToString(key)})
}
