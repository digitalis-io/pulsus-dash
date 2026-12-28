//go:build itest

package auth

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// AddUserTokenForTest makes a person's own token, for the itests of other packages: no command and no route does it yet.
func (s *Service) AddUserTokenForTest(ctx context.Context, user uuid.UUID, name, role string, expires time.Time) (string, uuid.UUID, error) {
	text, x, err := newSecret(core.ActorUser)
	if err != nil {
		return "", uuid.Nil, err
	}
	n := core.NewToken{ID: uuid.New(), Hash: x.hash, User: user, Name: name, Role: role, Last4: text[len(text)-4:], Expires: expires, By: core.SystemActor()}
	return text, n.ID, s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error { return tx.AddToken(ctx, n) })
}
