package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The commands for service accounts and their access tokens (#60, docs/operations/access-tokens.md). They connect as the owner, like
// those for users. A token is printed once, alone on standard output, so that it can be piped into a store of secrets.

var (
	accountCommands = []string{"add", "list", "disable", "enable", "set-role"}
	tokenCommands   = []string{"add", "list", "revoke"}
)

const tokensUsage = "usage: pulsus-dash <service-accounts add|list|disable|enable|set-role, tokens add|list|revoke> [flags]" // #nosec G101 -- no credential

func tokenErr(err error) error {
	var old *auth.OldNodesError
	switch {
	case errors.As(err, &old):
		return fmt.Errorf("refused: %w. While sign-in is off such a node takes everybody for an administrator, whatever their token says. Update it first; one that was stopped counts for a minute. Nothing was changed", err)
	case errors.Is(err, core.ErrServiceAccountNotFound), errors.Is(err, core.ErrServiceAccountExists), errors.Is(err, core.ErrServiceAccountMany),
		errors.Is(err, core.ErrTokenOwner), errors.Is(err, core.ErrTokenRole), errors.Is(err, core.ErrTokenMany), errors.Is(err, core.ErrTokenNotFound):
		return errors.New(err.Error() + "; nothing was changed")
	}
	return err
}

func cmdServiceAccounts(ctx context.Context, e runEnv, name string, args []string) int {
	fs := newFlags(e, "service-accounts "+name)
	path := fs.String("config", "", "configuration file")
	var account, role *string
	if name != "list" {
		account = fs.String("name", "", "the service account's name")
	}
	if name == "add" || name == "set-role" {
		role = fs.String("role", "", "one of "+strings.Join(core.Roles, ", ")+": the most that its tokens may do")
	}
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	if account != nil && *account == "" {
		return fail(e, exitUsage, "--name is required")
	}
	return withUsers(ctx, e, *path, func(u *usersEnv) error {
		switch name {
		case "add":
			a, err := u.svc.AddServiceAccount(ctx, commandActor(), *account, *role, "")
			if err != nil {
				return err
			}
			_, _ = fmt.Fprintf(e.Stdout, "added %s (%s), id %s\n", a.Name, a.Role, a.ID)
			return nil
		case "list":
			return u.listAccounts(ctx, e)
		}
		a, err := u.svc.ServiceAccountByName(ctx, commandActor(), *account)
		if err != nil {
			return err
		}
		edit := auth.AccountEdit{Role: role}
		if name != "set-role" {
			active := name == "enable"
			edit.Active = &active
		}
		if a, err = u.svc.EditServiceAccount(ctx, commandActor(), nil, a.ID, nil, edit, ""); err != nil {
			return err
		}
		switch name {
		case "set-role":
			_, _ = fmt.Fprintf(e.Stdout, "%s is now %s\n", a.Name, a.Role)
		case "enable":
			_, _ = fmt.Fprintf(e.Stdout, "enabled %s; the tokens it had before stay revoked, make new ones\n", a.Name)
		default:
			_, _ = fmt.Fprintf(e.Stdout, "disabled %s and revoked its tokens; that holds on every server within 2 seconds\n", a.Name)
		}
		return nil
	})
}

// withUsers runs f and words its error.
func withUsers(ctx context.Context, e runEnv, path string, f func(u *usersEnv) error) int {
	u, err := openUsers(ctx, e, path)
	if err != nil {
		return failErr(e, err)
	}
	defer u.db.Close()
	if err := f(u); err != nil {
		return failErr(e, tokenErr(err))
	}
	return exitOK
}

func when(t *time.Time) string {
	if t == nil {
		return "never"
	}
	return t.UTC().Format(time.RFC3339)
}

func (u *usersEnv) listAccounts(ctx context.Context, e runEnv) error {
	as, err := u.svc.ServiceAccounts(ctx, commandActor())
	if err != nil {
		return err
	}
	ts, err := u.svc.Tokens(ctx, commandActor())
	if err != nil {
		return err
	}
	w := tabwriter.NewWriter(e.Stdout, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(w, "NAME\tROLE\tSTATE\tLIVE TOKENS\tLAST USED\tID")
	for _, a := range as {
		state, live := "active", 0
		if !a.Active {
			state = "disabled"
		}
		var used *time.Time
		for _, t := range ts {
			if t.Owner.ID != a.ID {
				continue
			}
			if t.State == core.TokenLive {
				live++
			}
			if t.LastUsedAt != nil && (used == nil || t.LastUsedAt.After(*used)) {
				used = t.LastUsedAt
			}
		}
		_, _ = fmt.Fprintf(w, "%s\t%s\t%s\t%d\t%s\t%s\n", a.Name, a.Role, state, live, when(used), a.ID)
	}
	return w.Flush()
}

// days reads a length such as 90d.
func days(s string) (int, error) {
	n, ok := strings.CutSuffix(s, "d")
	d, err := strconv.Atoi(n)
	if !ok || err != nil || d < 1 || d > core.TokenMaxDays {
		return 0, fmt.Errorf("--expires-in is a number of days from 1d to %dd, such as 90d", core.TokenMaxDays)
	}
	return d, nil
}

func cmdTokens(ctx context.Context, e runEnv, name string, args []string) int {
	fs := newFlags(e, "tokens "+name)
	path := fs.String("config", "", "configuration file")
	var account, token, role, expires, id *string
	switch name {
	case "add":
		account = fs.String("service-account", "", "the name of the service account that the token acts as")
		token = fs.String("name", "", "the token's name: where it is used")
		role = fs.String("role", core.RoleViewer, "the most the token may do, one of "+strings.Join(core.Roles, ", "))
		expires = fs.String("expires-in", strconv.Itoa(core.TokenDefaultDays)+"d", fmt.Sprintf("how long it is valid, in days; at most %dd", core.TokenMaxDays))
	case "revoke":
		id = fs.String("id", "", "the token's id, from tokens list")
	}
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	var n int
	var revoke uuid.UUID
	var err error
	switch name {
	case "add":
		if *account == "" || *token == "" {
			return fail(e, exitUsage, "--service-account and --name are required")
		}
		if n, err = days(*expires); err != nil {
			return fail(e, exitUsage, err.Error())
		}
		if nowhere(e.Stdout) {
			return fail(e, exitUsage, "standard output is closed or goes to "+os.DevNull+", so nobody would get the token; nothing was changed")
		}
		// Writing into a pipe that nobody reads would end the program. It has to go on, to revoke the token.
		signal.Ignore(syscall.SIGPIPE)
	case "revoke":
		if revoke, err = uuid.Parse(*id); err != nil {
			return fail(e, exitUsage, "--id is the id of a token, from \"pulsus-dash tokens list\"")
		}
	}
	return withUsers(ctx, e, *path, func(u *usersEnv) error {
		switch name {
		case "add":
			return u.addToken(ctx, e, *account, *token, *role, n)
		case "revoke":
			now, err := u.svc.RevokeToken(ctx, commandActor(), revoke, "")
			switch {
			case err != nil:
				return err
			case now:
				_, _ = fmt.Fprintln(e.Stdout, "revoked; that holds on every server within 2 seconds")
			default:
				_, _ = fmt.Fprintln(e.Stdout, "it was revoked already")
			}
			return nil
		}
		return u.listTokens(ctx, e)
	})
}

// nowhere reports an output that keeps nothing. A closed one is that too: Go opens the null device in its place.
func nowhere(w io.Writer) bool {
	f, ok := w.(*os.File)
	if !ok {
		return false
	}
	out, err := f.Stat()
	null, nerr := os.Stat(os.DevNull)
	return err != nil || nerr == nil && os.SameFile(out, null)
}

func (u *usersEnv) addToken(ctx context.Context, e runEnv, account, name, role string, n int) error {
	a, err := u.svc.ServiceAccountByName(ctx, commandActor(), account)
	if err != nil {
		return err
	}
	text, v, err := u.svc.AddServiceAccountToken(ctx, commandActor(), nil, a.ID, auth.NewToken{Name: name, Role: role, Days: n}, "")
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintln(e.Stdout, text); err != nil { // nobody will ever have it
		if _, rerr := u.svc.RevokeToken(context.WithoutCancel(ctx), commandActor(), v.ID, ""); rerr != nil {
			return fmt.Errorf("the token couldn't be printed, and it still exists: revoke %s", v.ID)
		}
		return errors.New("the token couldn't be printed, so it was revoked")
	}
	_, _ = fmt.Fprintf(e.Stderr, "Shown this once. Valid until %s. Send X-Pulsus-User: %s\n", v.ExpiresAt.UTC().Format("2 January 2006"), a.ID)
	return nil
}

// owner of a token as the list shows it.
func tokenOwner(v core.TokenView) string {
	if v.Owner.Kind == core.ActorUser {
		return v.Owner.Name + " (person)"
	}
	return v.Owner.Name
}

func (u *usersEnv) listTokens(ctx context.Context, e runEnv) error {
	ts, err := u.svc.Tokens(ctx, commandActor())
	if err != nil {
		return err
	}
	w := tabwriter.NewWriter(e.Stdout, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(w, "OWNER\tNAME\tENDS WITH\tROLE\tMAY NOW\tSTATE\tVALID UNTIL\tLAST USED\tFROM\tID")
	for _, v := range ts {
		from, now := "-", v.EffectiveRole
		if v.LastUsedIP.IsValid() {
			from = v.LastUsedIP.String()
		}
		if v.State != core.TokenLive || now == "" {
			now = "nothing"
		}
		_, _ = fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", tokenOwner(v), v.Name, v.Last4, v.Role, now, v.State, v.ExpiresAt.UTC().Format(time.RFC3339), when(v.LastUsedAt), from, v.ID)
	}
	return w.Flush()
}

// tokensMadeBy prints the live tokens for service accounts that a person made. A new password doesn't end them, and whoever
// knew the old one may have them.
func (u *usersEnv) tokensMadeBy(ctx context.Context, e runEnv, who core.User) error {
	all, err := u.svc.Tokens(ctx, commandActor())
	if err != nil {
		return fmt.Errorf("the password is set; the tokens that %s made couldn't be read: %w", who.Email, err)
	}
	made := auth.MadeFor(all, who.ID)
	if len(made) == 0 {
		return nil
	}
	_, _ = fmt.Fprintf(e.Stdout, "%s made these tokens for service accounts, and they still work. If somebody else knew the password, revoke them:\n", who.Email)
	for _, v := range made {
		_, _ = fmt.Fprintf(e.Stdout, "- %s, %s, %s: pulsus-dash tokens revoke --id %s\n", v.Owner.Name, v.Name, v.Role, v.ID)
	}
	return nil
}
