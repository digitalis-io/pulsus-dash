package gateway

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

const (
	maxAuditCheckBody = 1 << 10
	checkRetryAfter   = 3 * time.Second
)

// check follows the chain of the audit log for one part (#992, T11-017). One at a time for each server, as each works for up to 2 s.
func (a *auditRoutes) check(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	body, ok := readLimited(w, r, maxAuditCheckBody)
	if !ok {
		return
	}
	var req api.AuditCheckRequest
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	// Nothing at all: from the beginning.
	if err := dec.Decode(&req); err != nil && !errors.Is(err, io.EOF) || dec.More() {
		writeReqError(w, fieldError("", "audit.check.invalid", msgInvalidRequest))
		return
	}
	var after time.Time
	if req.After != nil {
		if after, ok = auditTime(*req.After); !ok {
			writeReqError(w, errAuditAfter)
			return
		}
	}
	if !a.checking.CompareAndSwap(false, true) {
		writeReqError(w, tokenRefusal(http.StatusTooManyRequests, api.Unavailable, "another check of the audit log is running", "audit.check.busy", checkRetryAfter))
		return
	}
	defer a.checking.Store(false)
	ctx := r.Context()
	c, err := a.d.AuditLog.AuditCheck(ctx, rcFrom(ctx), core.AuditCheckQuery{After: after})
	if errors.Is(err, core.ErrAuditAfter) {
		writeReqError(w, errAuditAfter)
		return
	}
	if err != nil {
		a.fail(ctx, w, "check", err)
		return
	}
	id := func(t time.Time) *string {
		if t.IsZero() {
			return nil
		}
		return new(auditID(t))
	}
	out := api.AuditCheck{From: present(c.From), To: present(c.To), Checked: int64(c.Checked), Next: id(c.Next), Start: present(api.AuditCheckStart(c.Start)), Hash: present(hex.EncodeToString(c.Hash))}
	if b := c.Broken; b != nil {
		out.Broken = &api.AuditBreak{Why: api.AuditBreakWhy(b.Why), Id: id(b.At), At: present(b.At), After: id(b.After)}
		a.d.Logger.ErrorContext(ctx, "audit_chain_broken", "why", string(b.Why), "entry", orEmpty(out.Broken.Id), "after", orEmpty(out.Broken.After), "request_id", rcFrom(ctx).RequestID)
	}
	writeJSON(w, http.StatusOK, out)
}

var errAuditAfter = fieldError("/after", "audit.after.invalid", "no entry has this id; check from the beginning")
