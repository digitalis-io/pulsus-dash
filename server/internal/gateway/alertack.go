package gateway

import (
	"errors"
	"io"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The ack and unack routes (#640 §3.2, T16-026): hand-written POSTs over Deps.AlertHistory,
// described in api/openapi.yaml and excluded from the generated server; x-permission alert.ack
// (the local principal holds it, D12). No body; the answer is the instance as the single-instance
// read shows it.

// ackRoutes serves POST …/instances/{instance}/ack and …/unack.
type ackRoutes struct{ h *historyRoutes }

func (a *ackRoutes) mount(r chi.Router) {
	r.Post(rulesRoute+"/{uid}/instances/{instance}/ack", func(w http.ResponseWriter, r *http.Request) { a.set(w, r, true) })
	r.Post(rulesRoute+"/{uid}/instances/{instance}/unack", func(w http.ResponseWriter, r *http.Request) { a.set(w, r, false) })
}

// set answers an ack (ack true) or an unack: 404 for a malformed uid or instance id, 400
// alerts.ack.body.invalid for a body, then the service's answer (409 alerts.ack.notActive and the
// part A refusals).
func (a *ackRoutes) set(w http.ResponseWriter, r *http.Request, ack bool) {
	if !a.h.available(w) {
		return
	}
	uid, ok := ruleUID(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "instance")
	if !instanceIDPattern.MatchString(id) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgHistoryNotFound)
		return
	}
	var one [1]byte
	if n, _ := io.ReadFull(r.Body, one[:]); n > 0 {
		writeReqError(w, fieldError("", "alerts.ack.body.invalid", "an ack takes no body"))
		return
	}
	since, ok := timeParam(r.URL.Query(), "since")
	if !ok {
		writeReqError(w, queryFail("since"))
		return
	}
	ctx := r.Context()
	inst, err := a.h.d.AlertHistory.SetAck(ctx, ruleRC(ctx), uid, id, ack, since)
	if err != nil {
		if errors.Is(err, core.ErrAckNotActive) {
			WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: "the instance is not firing, nodata or error",
				Hint: hint("reason", "alerts.ack.notActive")})
			return
		}
		if errors.Is(err, core.ErrAckMoved) {
			WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: "the instance is in another run",
				Hint: hint("reason", "alerts.ack.moved")})
			return
		}
		op := "unack"
		if ack {
			op = "ack"
		}
		a.h.fail(ctx, w, op, err)
		return
	}
	b, err := history.EncodeInstance(inst)
	if err != nil {
		a.h.encodeFailed(ctx, w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b) // #nosec G705 -- JSON the service encoded, served as application/json
	_, _ = w.Write([]byte("\n"))
}
