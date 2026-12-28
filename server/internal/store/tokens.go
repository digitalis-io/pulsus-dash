package store

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// Service accounts and access tokens (#60, T11 §4.2). Tokens are reached only through the auth_* definer functions of
// migration 51 (T11-027). No error carries a token or its hash.

// TokenRow is a token as a request's check reads it: whose it is, the roles of both and whether it still works. TouchDue:
// its last use should be noted.
type TokenRow struct {
	Org             core.OrgID
	ID              uuid.UUID
	Name            string
	Owner           core.Actor
	OwnerEmail      string
	OwnerRole, Role string
	Expires         time.Time
	State           core.TokenState
	TouchDue        bool
}

// ServiceAccounts lists the organisation's service accounts by name, the disabled ones too.
func (t *OrgTx) ServiceAccounts(ctx context.Context) ([]core.ServiceAccount, error) {
	rows, err := t.q.ListServiceAccounts(ctx, pgUUID(t.org))
	if err != nil {
		return nil, authErr("list service accounts", err)
	}
	out := make([]core.ServiceAccount, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.ServiceAccount{ID: uuid.UUID(r.ID.Bytes), Name: r.Name, Role: r.Role, Active: r.Active, Etag: r.Etag, CreatedAt: r.CreatedAt.Time})
	}
	return out, nil
}

// ServiceAccountForUpdate reads a service account and holds the row until COMMIT, or returns core.ErrServiceAccountNotFound.
func (t *OrgTx) ServiceAccountForUpdate(ctx context.Context, id uuid.UUID) (core.ServiceAccount, error) {
	r, err := t.q.ServiceAccountForUpdate(ctx, dbgen.ServiceAccountForUpdateParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if errors.Is(err, pgx.ErrNoRows) {
		return core.ServiceAccount{}, core.ErrServiceAccountNotFound
	}
	if err != nil {
		return core.ServiceAccount{}, authErr("service account for update", err)
	}
	return core.ServiceAccount{ID: uuid.UUID(r.ID.Bytes), Name: r.Name, Role: r.Role, Active: r.Active, Etag: r.Etag, CreatedAt: r.CreatedAt.Time}, nil
}

// ServiceAccountByKey is the service account of a name's key (auth), or core.ErrServiceAccountNotFound.
func (t *OrgTx) ServiceAccountByKey(ctx context.Context, key string) (core.ServiceAccount, error) {
	r, err := t.q.ServiceAccountByKey(ctx, dbgen.ServiceAccountByKeyParams{OrgID: pgUUID(t.org), NameKey: key})
	if errors.Is(err, pgx.ErrNoRows) {
		return core.ServiceAccount{}, core.ErrServiceAccountNotFound
	}
	if err != nil {
		return core.ServiceAccount{}, authErr("service account by name", err)
	}
	return core.ServiceAccount{ID: uuid.UUID(r.ID.Bytes), Name: r.Name, Role: r.Role, Active: r.Active, Etag: r.Etag, CreatedAt: r.CreatedAt.Time}, nil
}

func serviceAccountErr(op string, err error) error {
	if UniqueConstraint(err) == "service_accounts_name" {
		return core.ErrServiceAccountExists
	}
	return authErr(op, err)
}

// InsertServiceAccount adds an active service account and returns it as stored, or core.ErrServiceAccountExists for a name
// whose key is taken.
func (t *OrgTx) InsertServiceAccount(ctx context.Context, a core.ServiceAccount, key string) (core.ServiceAccount, error) {
	r, err := t.q.InsertServiceAccount(ctx, dbgen.InsertServiceAccountParams{OrgID: pgUUID(t.org), ID: pgUUID(a.ID), Name: a.Name, NameKey: key, Role: a.Role})
	a.Active, a.Etag, a.CreatedAt = true, r.Etag, r.CreatedAt.Time
	return a, serviceAccountErr("insert service account", err)
}

// UpdateServiceAccount writes the name with its key, the role and whether it is active, and moves the etag.
func (t *OrgTx) UpdateServiceAccount(ctx context.Context, a core.ServiceAccount, key string) error {
	n, err := t.q.UpdateServiceAccount(ctx, dbgen.UpdateServiceAccountParams{OrgID: pgUUID(t.org), ID: pgUUID(a.ID), Name: a.Name, NameKey: key, Role: a.Role, Active: a.Active})
	if err == nil && n == 0 {
		return core.ErrServiceAccountNotFound
	}
	return serviceAccountErr("update service account", err)
}

// AddToken makes a token. The refusals are core.ErrTokenOwner, ErrTokenRole, ErrTokenMany and ErrTokenPassword, with the
// rows of the owner and of the maker held from here on.
func (t *OrgTx) AddToken(ctx context.Context, n core.NewToken) error {
	var why pgtype.Text
	err := t.tx.QueryRow(ctx, "SELECT public.auth_add_token($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)", n.ID, n.Hash[:], nullUUID(n.User), nullUUID(n.ServiceAccount),
		n.Name, n.Role, n.Last4, n.Expires, string(n.By.Kind), nullUUID(n.By.ID), nullUUID(n.Maker), n.PasswordVersion).Scan(&why)
	if err != nil {
		return authErr("add token", err)
	}
	switch why.String {
	case "":
		return nil
	case "owner":
		return core.ErrTokenOwner
	case "role":
		return core.ErrTokenRole
	case "many":
		return core.ErrTokenMany
	case "password":
		return core.ErrTokenPassword
	}
	return fmt.Errorf("store: add token: refused for %q", why.String)
}

// Tokens lists the organisation's tokens by expiry, those that ended for 90 days more. The hashes stay in the database.
func (t *OrgTx) Tokens(ctx context.Context) ([]core.TokenView, error) {
	rows, err := t.tx.Query(ctx, `SELECT id, name, owner_kind, owner_id, owner_name, owner_role, role, last4, created_at, created_by_kind, created_by, created_by_name,
		expires_at, last_used_at, last_used_ip, revoked_at, state FROM public.auth_tokens()`)
	if err != nil {
		return nil, authErr("tokens", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (core.TokenView, error) {
		var v core.TokenView
		var ownerKind, byKind, state string
		var by pgtype.UUID
		var used, revoked pgtype.Timestamptz
		var ip *netip.Addr
		err := r.Scan(&v.ID, &v.Name, &ownerKind, &v.Owner.ID, &v.Owner.Name, &v.OwnerRole, &v.Role, &v.Last4, &v.CreatedAt, &byKind, &by, &v.CreatedBy.Name,
			&v.ExpiresAt, &used, &ip, &revoked, &state)
		v.Owner.Kind, v.CreatedBy.Kind, v.CreatedBy.ID = core.ActorKind(ownerKind), core.ActorKind(byKind), uuid.UUID(by.Bytes)
		v.EffectiveRole, v.State = core.LowerRole(v.OwnerRole, v.Role), core.TokenState(state)
		v.LastUsedAt, v.RevokedAt = pgUserTime(used), pgUserTime(revoked)
		if ip != nil {
			v.LastUsedIP = *ip
		}
		return v, err
	})
	return out, authErr("tokens", err)
}

// RevokeToken ends a token for good; false when there is none or it was revoked already.
func (t *OrgTx) RevokeToken(ctx context.Context, id uuid.UUID) (bool, error) {
	var n int64
	err := t.tx.QueryRow(ctx, "SELECT public.auth_revoke_token($1)", id).Scan(&n)
	return n > 0, authErr("revoke token", err)
}

// RevokeUserTokens ends every token of a user and returns how many.
func (t *OrgTx) RevokeUserTokens(ctx context.Context, user uuid.UUID) (int64, error) {
	var n int64
	err := t.tx.QueryRow(ctx, "SELECT public.auth_revoke_user_tokens($1)", user).Scan(&n)
	return n, authErr("revoke tokens", err)
}
