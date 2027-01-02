package auditlog

import (
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// names is what the entries of a page are about and by whom, as it is now.
type names struct {
	byID   map[uuid.UUID]store.AuditThing
	byUID  map[[2]string]store.AuditThing // by kind and uid
	people map[uuid.UUID]string           // and service accounts
	tokens map[uuid.UUID]string
	pol    redact.Policy // nil: none that can be used
}

// alwaysThere reports whether an organisation has the one thing of the kind, whose name is the kind itself.
func alwaysThere(kind string) bool {
	switch kind {
	case "notification_policy", "redaction_policy", "retention_policy", "organisation":
		return true
	}
	return false
}

func lookUp(ctx context.Context, tx *store.OrgTx, pol redact.Policy, rows []store.AuditRow) (names, error) {
	n := names{pol: pol, byID: map[uuid.UUID]store.AuditThing{}, byUID: map[[2]string]store.AuditThing{}, tokens: map[uuid.UUID]string{}}
	var ids []uuid.UUID
	var people []*uuid.UUID
	var incidents []int64
	uids, tokens := []string{}, false
	for i := range rows {
		r := &rows[i]
		people = append(people, &r.Actor.ID)
		tokens = tokens || r.Actor.Token != uuid.Nil || r.ResourceKind == "token"
		switch id, err := uuid.Parse(r.ResourceID); {
		case r.Subject != uuid.Nil:
			ids = append(ids, r.Subject)
		case err == nil && (r.ResourceKind == "user" || r.ResourceKind == "service_account"):
			people = append(people, &id)
		case r.ResourceKind == "incident":
			if n, ok := core.ParseIncidentID(r.ResourceID); ok {
				incidents = append(incidents, n)
			}
		default:
			uids = append(uids, r.ResourceID)
		}
	}
	things, err := tx.AuditThings(ctx, ids, uids, incidents)
	if err != nil {
		return n, err
	}
	for _, t := range things {
		n.byID[t.ID] = t
		if t.Kind != "saved_query" || !t.Deleted { // of a deleted one the uid is free, and may be another's
			n.byUID[[2]string{t.Kind, t.UID}] = t
		}
		if t.Owner != uuid.Nil {
			owner := t.Owner
			people = append(people, &owner)
		}
	}
	if n.people, err = tx.UserNames(ctx, people...); err != nil {
		return n, err
	}
	if tokens {
		ts, err := tx.Tokens(ctx)
		if err != nil {
			return n, err
		}
		for _, t := range ts {
			n.tokens[t.ID] = t.Name
		}
	}
	return n, nil
}

// of is the thing that the entry is about, and false if it is gone or nobody can tell which it was. An entry without a subject, from before migration 57 or by an
// older server, goes by the uid, if what has that now was there already; *.uid.free is about the one that has it no longer.
func (n names) of(v *core.AuditView) (store.AuditThing, bool) {
	if v.Subject != uuid.Nil {
		t, ok := n.byID[v.Subject]
		return t, ok && t.Kind == v.ResourceKind
	}
	t, ok := n.byUID[[2]string{v.ResourceKind, v.ResourceID}]
	if !ok || !core.AuditKindHasSubject(v.ResourceKind) {
		return t, ok
	}
	made, known := core.MadeAt(t.ID)
	return t, known && !made.After(v.At) && v.Action != v.ResourceKind+".uid.free"
}

// name fills in the names of an entry, and in whose Personal area the thing is now.
func (n names) name(v *core.AuditView) {
	if v.Actor.Kind == core.ActorUser || v.Actor.Kind == core.ActorServiceAccount {
		v.Actor.Name = n.people[v.Actor.ID]
	}
	v.Actor.TokenName = n.tokens[v.Actor.Token]
	id, _ := uuid.Parse(v.ResourceID)
	there := false
	switch kind := v.ResourceKind; {
	case v.ResourceID == "": // refusals of what nobody knows, or of several
		return
	case kind == "user" || kind == "service_account":
		v.Name, there = n.people[id], n.people[id] != ""
	case kind == "token":
		v.Name, there = n.tokens[id], n.tokens[id] != ""
	case kind == "annotation" || kind == "secret" || kind == "data_key" || kind == "alert_instance": // no statement asks for them
		return
	case alwaysThere(kind):
		there = true
	default:
		t, ok := n.of(v)
		if !ok && v.Subject == uuid.Nil && core.AuditKindHasSubject(kind) {
			return // nobody can tell which it was
		}
		if ok {
			v.Name, there = t.Name, !t.Deleted
			if t.Owner != uuid.Nil {
				v.Owner = &core.AuditOwner{ID: t.Owner, Name: n.people[t.Owner]}
				if t.Owner == core.LocalPrincipalID {
					v.Owner.Name = core.LocalPrincipal.Name
				}
			}
			if masked(kind) {
				v.Name = maskName(n.pol, t.Name)
			}
		}
	}
	v.Exists = &there
}
