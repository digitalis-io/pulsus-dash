package gateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// ruleBatchJSON is AlertRuleBatchCreated: the created rules in request order.
type ruleBatchJSON struct {
	Rules []ruleJSON `json:"rules"`
}

// createBatch serves POST /alerting/rules/batch (#527 §3.1, ALR-090): an AlertRuleBatch of 1 to 8
// specs created all or none, keyed as a create is. 201 with the rules in request order (no ETag or
// Location; Idempotent-Replayed on a replay), 400 (the envelope's fields, or each refused spec's
// at /rules/<i>/spec), 403, 413, 422 (the key used with another request, or live on a single
// create), 503.
func (a *ruleRoutes) createBatch(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	key, ok := ruleIdempotencyKey(w, r)
	if !ok {
		return
	}
	body, ok := readRuleBody(w, r)
	if !ok {
		return
	}
	if fields := rulespec.CheckBatchEnvelope(body); len(fields) > 0 {
		writeRuleFields(w, msgInvalidRequest, fields)
		return
	}
	var env struct {
		Rules []struct {
			Spec json.RawMessage `json:"spec"`
		} `json:"rules"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		WriteError(w, http.StatusBadRequest, api.Invalid, msgInvalidRequest)
		return
	}
	specs := make([]json.RawMessage, len(env.Rules))
	for i, it := range env.Rules {
		specs[i] = it.Spec
	}
	res, err := a.d.AlertRules.CreateRules(r.Context(), ruleRC(r.Context()), specs, key, renderRules)
	if errors.Is(err, core.ErrIdempotencyKeyReused) {
		writeKeyReused(w)
		return
	}
	if err != nil {
		a.fail(r.Context(), w, "batch", err, nil)
		return
	}
	// A replay is the first batch's answer verbatim.
	if res.Replayed {
		w.Header().Set("Idempotent-Replayed", "true")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write(res.Body)
}

// renderRules is a batch's 201 body, as writeJSON writes it: stored with an Idempotency-Key and
// replayed byte for byte.
func renderRules(rules []core.AlertRule) ([]byte, error) {
	out := ruleBatchJSON{Rules: make([]ruleJSON, len(rules))}
	for i, r := range rules {
		out.Rules[i] = toRuleJSON(r)
	}
	var b bytes.Buffer
	if err := json.NewEncoder(&b).Encode(out); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}
