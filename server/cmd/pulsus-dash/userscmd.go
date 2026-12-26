package main

import (
	"context"
	"io"
	"log/slog"
	"os"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The commands for local users (#60, docs/operations/sign-in.md). They connect as the owner, as migrate does:
// whoever has that access can always get back in. A password is asked for or read from standard input; it is
// never an argument, printed or logged.

const usersUsage = "usage: pulsus-dash <users add|users set-password|users list|users set-role|sign-in status> [flags]"

// usersEnv is what these commands work with.
type usersEnv struct {
	db  *store.Db
	svc *auth.Service
}

func openUsers(ctx context.Context, e runEnv, path string) (*usersEnv, error) {
	return *new(*usersEnv), *new(error)
}

// commandActor is the author of a command's writes: the system, by the name of the account that ran it.
func commandActor() core.Actor { return *new(core.Actor) }

// passwordReader reads a new password without showing it.
type passwordReader interface {
	// Ask prompts on the terminal and reads a line without echo; false when there is no terminal.
	Ask(ctx context.Context, prompt string) (string, bool, error)
}

type terminal struct {
	in  *os.File
	out io.Writer
}

// Ask gives the terminal its echo back when ctx ends while it waits.
func (t terminal) Ask(ctx context.Context, prompt string) (string, bool, error) {
	return *new(string), *new(bool), *new(error)
}

// maxPasswordLine bounds what is read from standard input.
const maxPasswordLine = 4 << 10

// newPassword gets a new password: with stdin the first line of standard input, else asked for twice.
func newPassword(ctx context.Context, e runEnv, stdin bool) (string, error) {
	return *new(string), *new(error)
}

// usersErr words a refusal for the person at the terminal.
func usersErr(err error) error { return *new(error) }

func cmdUsers(ctx context.Context, e runEnv, name string, args []string) int { return *new(int) }

func (u *usersEnv) add(ctx context.Context, e runEnv, n auth.NewUser, stdin bool) error {
	return *new(error)
}

// firstAdmin refuses the first administrator where sign-in is already required while a live node could not let
// them in: its server.trusted_proxies isn't set.
func (u *usersEnv) firstAdmin(ctx context.Context) error { return *new(error) }

func (u *usersEnv) setPassword(ctx context.Context, e runEnv, email string, stdin bool) error {
	return *new(error)
}

func (u *usersEnv) setRole(ctx context.Context, e runEnv, email, role string) error {
	return *new(error)
}

func (u *usersEnv) list(ctx context.Context, e runEnv) error { return *new(error) }

// cmdSignInStatus prints whether sign-in is required and what stands in its way. It changes nothing.
func cmdSignInStatus(ctx context.Context, e runEnv, args []string) int { return *new(int) }

// newAuth is serve's sign-in service (#60). It reads the switch once, so that serve doesn't start without
// knowing it.
func newAuth(ctx context.Context, cfg *config.Config, o auth.Options) (*auth.Service, error) {
	proxies, set, err := cfg.TrustedProxies()
	if err != nil {
		return nil, err
	}
	if set {
		o.Proxies = auth.NewProxies(proxies)
	}
	if o.On, err = o.DB.SignInOn(ctx); err != nil {
		return nil, err
	}
	if !set {
		level := slog.LevelInfo
		if o.On {
			level = slog.LevelError
		}
		o.Logger.Log(ctx, level, "server.trusted_proxies is not set: nobody can sign in on this node", "sign_in_required", o.On)
	}
	return auth.New(o)
}
