package history

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The ack write (#640 §4.1, T16 §4.3, T16-026): an unfenced write of the ack columns only, from
// any API replica, in one organisation-bound transaction. It locks the instance row (waiting for a
// leader tick in flight), then writes the ack columns, a human flag transition, a flag event, the
// next ack seq with its log row and an audit event. The leader's upsert keeps bit 0 and never
// writes the ack columns, so a tick and an ack both persist, in lock order.

// The ack transaction's bounds: a statement, and the wait for the instance row (503
// query_timeout past it).
const (
	ackStatementTimeout = 2 * time.Second
	ackLockTimeout      = time.Second
)

// errNoBinding is an organisation without a tenant binding (never after bootstrap).
var errNoBinding = errors.New("history: the organisation has no tenant binding")

// ackEventBody is the outbox body of an ack or unack: the evaluator's v1 body (#569) with the
// actor and the ack. A dispatcher of this release consumes it without folding it (§4.5).
type ackEventBody struct {
	V           int               `json:"v"`
	Rule        string            `json:"rule"`
	RuleID      string            `json:"ruleId"`
	Version     int64             `json:"version"`
	Placeholder bool              `json:"placeholder"`
	Labels      map[string]string `json:"labels"`
	From        string            `json:"from"`
	To          string            `json:"to"`
	Flags       alertcore.Flags   `json:"flags"`
	Data        string            `json:"data"`
	T           string            `json:"t"`
	Value       *float64          `json:"value"`
	Severity    string            `json:"severity"`
	Actor       ackActor          `json:"actor"`
	Ack         bool              `json:"ack"`
}

type ackActor struct {
	Kind string    `json:"kind"`
	ID   uuid.UUID `json:"id"`
}

// ackIdemKey is the event's outbox key: SHA-256("ack1" ‖ org ‖ transition id).
func ackIdemKey(org core.OrgID, transition uuid.UUID) [32]byte {
	b := make([]byte, 0, 4+16+16)
	b = append(b, "ack1"...)
	b = append(b, org[:]...)
	b = append(b, transition[:]...)
	return sha256.Sum256(b)
}

// withAck sets or clears bit 0 of the stored flags.
func withAck(bits int16, ack bool) int16 {
	if ack {
		return bits | 1
	}
	return bits &^ 1
}

// finite is v when it is a finite number, else nil (the body writes NaN and ±Inf as null).
func finite(v *float64) *float64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) {
		return nil
	}
	return v
}

// SetAck implements core.AlertHistory: the ack write (#640 §4.1). An ack that is already effective,
// or an unack of an instance that is not acked, writes nothing and answers the instance. since names the
// run that is meant (#792).
func (s *Service) SetAck(ctx context.Context, rc *core.RequestCtx, ruleUID, instance string, ack bool, since *time.Time) (core.AlertInstance, error) {
	if err := fullScope(rc); err != nil {
		return core.AlertInstance{}, err
	}
	var out core.AlertInstance
	var seq int64
	err := s.inTx(ctx, rc.Org, store.TxOptions{}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, ackStatementTimeout); err != nil {
			return err
		}
		return tx.SetLockTimeout(ctx, ackLockTimeout)
	}, func(ctx context.Context, rd *reader) error {
		var err error
		out, seq, err = s.ack(ctx, rc, rd, ruleUID, instance, ack, since)
		return err
	})
	if err != nil {
		return core.AlertInstance{}, err
	}
	if seq > 0 && s.logger != nil {
		s.logger.InfoContext(ctx, "alert ack", "op", ackAction(ack), "rule", ruleUID, "instance", instance, "seq", seq, "request_id", rc.RequestID)
	}
	return out, nil
}

func ackAction(ack bool) string {
	if ack {
		return "alert.ack"
	}
	return "alert.unack"
}

// ack runs steps 2 to 8 of §4.1 in rd's transaction and returns the answer and the ack seq (0 when
// nothing was written).
func (s *Service) ack(ctx context.Context, rc *core.RequestCtx, rd *reader, ruleUID, instance string, ack bool, since *time.Time) (core.AlertInstance, int64, error) {
	tx := rd.tx
	rule, err := tx.RuleID(ctx, ruleUID)
	if err != nil {
		return core.AlertInstance{}, 0, err
	}
	lh, err := parseInstanceID(rd.k, rule, instance)
	if err != nil {
		return core.AlertInstance{}, 0, core.ErrNotFound
	}
	row, err := tx.LockInstanceForAck(ctx, rule, lh)
	if err != nil {
		return core.AlertInstance{}, 0, err
	}
	// Before anything else is answered: "already so" would be about another run (#792).
	if since != nil && (!alertcore.Ackable(row.State) || row.StateSince.UnixMilli() != since.UnixMilli()) {
		return core.AlertInstance{}, 0, core.ErrAckMoved
	}
	acked := alertcore.EffectiveAck(row.State, row.Flags, row.AckedEpisode, row.Episode)
	if ack == acked {
		inst, err := rd.answer(ctx, row.InstanceRecord)
		return inst, 0, err
	}
	if ack && !alertcore.Ackable(row.State) {
		return core.AlertInstance{}, 0, core.ErrAckNotActive
	}
	t, err := tx.ClockTimestamp(ctx)
	if err != nil {
		return core.AlertInstance{}, 0, err
	}
	var set *store.AckSet
	if ack {
		set = &store.AckSet{By: rc.Actor.ID, At: t, Episode: row.Episode}
	}
	if err := tx.SetAck(ctx, rule, lh, set); err != nil {
		return core.AlertInstance{}, 0, err
	}
	if s.afterAckWrite != nil {
		s.afterAckWrite()
	}
	binding, err := s.binding(ctx, rc, tx, rule, lh)
	if err != nil {
		return core.AlertInstance{}, 0, err
	}
	trID := uuid.New() // UUIDv4: a human row is never replayed
	before, after := withAck(row.Flags, acked), withAck(row.Flags, ack)
	state := row.State
	err = tx.InsertHumanTransition(ctx, store.HumanTransition{Actor: rc.Actor, EntityID: row.EntityID, TransitionRow: core.TransitionRow{
		At: t, ID: trID, Rule: rule, RuleVersion: row.RuleVersion, LabelsHash: lh, Kind: "flag", From: &state, To: state,
		FromSince: row.StateSince, FlagsBefore: before, FlagsAfter: after, ActiveAt: row.ActiveAt, Value: row.LastValue,
		Severity: row.Severity, Binding: binding, Labels: row.Labels, DataStatus: dataStatus(row.Data)}})
	if err != nil {
		return core.AlertInstance{}, 0, err
	}
	labels := map[string]string{}
	if len(row.Labels) > 0 {
		if err := json.Unmarshal(row.Labels, &labels); err != nil {
			return core.AlertInstance{}, 0, errBadLabels
		}
	}
	body, err := json.Marshal(ackEventBody{V: 1, Rule: ruleUID, RuleID: rule.String(), Version: row.RuleVersion, Placeholder: row.Placeholder,
		Labels: labels, From: state, To: state, Flags: alertcore.FlagsFromDB(row.Flags), Data: dataStatus(row.Data),
		T: t.UTC().Format("2006-01-02T15:04:05.000Z"), Value: finite(row.LastValue), Severity: row.Severity,
		Actor: ackActor{Kind: string(rc.Actor.Kind), ID: rc.Actor.ID}, Ack: ack})
	if err != nil {
		return core.AlertInstance{}, 0, fmt.Errorf("history: ack event body: %w", err)
	}
	if _, err := tx.InsertHumanEvent(ctx, store.HumanEvent{Rule: rule, LabelsHash: lh, IdemKey: ackIdemKey(rc.Org, trID), Body: body, Visible: t}); err != nil {
		return core.AlertInstance{}, 0, err
	}
	seq, err := tx.NextAckSeq(ctx)
	if err != nil {
		return core.AlertInstance{}, 0, err
	}
	if err := tx.InsertAckLog(ctx, store.AckLogRow{Seq: seq, At: t, Rule: rule, LabelsHash: lh, Acked: ack, Actor: rc.Actor}); err != nil {
		return core.AlertInstance{}, 0, err
	}
	diff, err := json.Marshal(map[string]any{"state": state, "seq": seq})
	if err != nil {
		return core.AlertInstance{}, 0, fmt.Errorf("history: ack audit diff: %w", err)
	}
	evID, err := core.NewID()
	if err != nil {
		return core.AlertInstance{}, 0, fmt.Errorf("history: new audit id: %w", err)
	}
	if _, err := tx.AppendAudit(ctx, core.AuditEvent{ID: evID, At: t, Actor: rc.Actor, Action: ackAction(ack), ResourceKind: "alert_instance",
		ResourceID: ruleUID + "/" + instance, RequestID: rc.RequestID, Diff: diff}); err != nil {
		return core.AlertInstance{}, 0, err
	}
	rec := row.InstanceRecord
	rec.Flags = after
	if ack {
		by, at, ep := rc.Actor.ID, t, row.Episode
		rec.AckedBy, rec.AckedByName, rec.AckedAt, rec.AckedEpisode = &by, rc.Actor.Name, &at, &ep
	} else {
		rec.AckedBy, rec.AckedByName, rec.AckedAt, rec.AckedEpisode = nil, "", nil, nil
	}
	inst, err := rd.answer(ctx, rec)
	return inst, seq, err
}

// binding is the tenant binding of the ack's transition: the instance's newest transition's, else
// the request's, else the organisation's first.
func (s *Service) binding(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, rule uuid.UUID, lh [8]byte) (uuid.UUID, error) {
	b, ok, err := tx.InstanceBinding(ctx, rule, lh)
	if err != nil || ok {
		return b, err
	}
	if rc.Tenant.Binding.ID != uuid.Nil {
		return rc.Tenant.Binding.ID, nil
	}
	bs, err := tx.TenantBindings(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	if len(bs) == 0 {
		return uuid.Nil, errNoBinding
	}
	return bs[0].ID, nil
}

// answer is the instance as the single-instance read shows it (redacted, derived ack, its last
// notification).
func (rd *reader) answer(ctx context.Context, r store.InstanceRecord) (core.AlertInstance, error) {
	labels, err := redactMap(rd.pol, r.Labels)
	if err != nil {
		return core.AlertInstance{}, err
	}
	hd, err := rd.head(r.Severity, r.RuleTitle, r.Annotations)
	if err != nil {
		return core.AlertInstance{}, err
	}
	out := rd.instance(r, labels, hd)
	n, ok, err := rd.tx.LastNotification(ctx, r.Rule, r.LabelsHash)
	if err != nil || !ok {
		return out, err
	}
	last, err := rd.notification(r.Rule, n)
	if err != nil {
		return core.AlertInstance{}, err
	}
	out.LastNotification = &last
	return out, nil
}
