package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/user"
	"strings"
	"text/tabwriter"
	"time"

	"golang.org/x/term"
	"golang.org/x/text/unicode/norm"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"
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
	cfg, src, err := loadConfig(e, path)
	if err != nil {
		return nil, usageErr(err.Error())
	}
	if err := cfg.Require(config.CommandUsers); err != nil {
		return nil, usageErr(err.Error())
	}
	logger, err := telemetry.NewLogger(cfg.Log.Level, cfg.Log.Format, e.Stderr)
	if err != nil {
		return nil, usageErr(err.Error())
	}
	db, err := openRef(ctx, e, cfg, src, logger, "postgres.owner_url_ref", cfg.Postgres.OwnerURLRef)
	if err != nil {
		return nil, err
	}
	install, err := db.InstallState(ctx)
	if err != nil {
		db.Close()
		return nil, err
	}
	svc, err := auth.New(auth.Options{DB: db, Org: install.BootstrapOrg, Logger: logger})
	if err != nil {
		db.Close()
		return nil, err
	}
	return &usersEnv{db: db, svc: svc}, nil
}

// commandActor is the author of a command's writes: the system, by the name of the account that ran it.
func commandActor() core.Actor {
	a := core.Actor{Kind: core.ActorSystem}
	if u, err := user.Current(); err == nil {
		a.Name = truncate(u.Username, 100)
	}
	return a
}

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
	fd := int(t.in.Fd()) // #nosec G115 -- a file descriptor
	if !term.IsTerminal(fd) {
		return "", false, nil
	}
	state, err := term.GetState(fd)
	if err != nil {
		return "", true, fmt.Errorf("terminal: %w", err)
	}
	_, _ = fmt.Fprint(t.out, prompt)
	type line struct {
		b   []byte
		err error
	}
	done := make(chan line, 1)
	go func() {
		b, err := term.ReadPassword(fd)
		done <- line{b, err}
	}()
	select {
	case l := <-done:
		_, _ = fmt.Fprintln(t.out)
		if l.err != nil {
			return "", true, errors.New("could not read the password from the terminal")
		}
		return string(l.b), true, nil
	case <-ctx.Done():
		_ = term.Restore(fd, state)
		_, _ = fmt.Fprintln(t.out)
		return "", true, ctx.Err()
	}
}

// maxPasswordLine bounds what is read from standard input.
const maxPasswordLine = 4 << 10

// newPassword gets a new password: with stdin the first line of standard input, else asked for twice.
func newPassword(ctx context.Context, e runEnv, stdin bool) (string, error) {
	if stdin {
		in := e.Stdin
		if in == nil {
			in = os.Stdin
		}
		s, err := bufio.NewReader(io.LimitReader(in, maxPasswordLine)).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return "", errors.New("could not read the password from standard input")
		}
		return strings.TrimRight(s, "\r\n"), nil
	}
	ask := e.Passwords
	if ask == nil {
		ask = terminal{in: os.Stdin, out: e.Stderr}
	}
	first, ok, err := ask.Ask(ctx, "New password: ")
	if err != nil {
		return "", stopped(err)
	}
	if !ok {
		return "", usageErr("there is no terminal to ask for the password; use --password-stdin")
	}
	second, _, err := ask.Ask(ctx, "The same again: ")
	if err != nil {
		return "", stopped(err)
	}
	if norm.NFC.String(first) != norm.NFC.String(second) { // the form that is hashed
		return "", errors.New("the two passwords are not the same; nothing was changed")
	}
	return first, nil
}

// stopped words an end by Ctrl-C.
func stopped(err error) error {
	if errors.Is(err, context.Canceled) {
		return errors.New("stopped; nothing was changed")
	}
	return err
}

// usersErr words a refusal for the person at the terminal.
func usersErr(err error) error {
	var weak *auth.WeakError
	switch {
	case errors.As(err, &weak):
		return errors.New(weak.Text() + "; nothing was changed")
	case errors.Is(err, core.ErrLastAdmin):
		return errors.New("refused: no other active administrator has a password of their own; nothing was changed")
	}
	return err
}

func cmdUsers(ctx context.Context, e runEnv, name string, args []string) int {
	fs := newFlags(e, "users "+name)
	path := fs.String("config", "", "configuration file")
	var email, display, role *string
	var stdin *bool
	if name != "list" {
		email = fs.String("email", "", "the user's e-mail; nothing is sent to it")
	}
	if name == "add" {
		display = fs.String("name", "", "the user's name")
	}
	if name == "add" || name == "set-role" {
		role = fs.String("role", "", "one of "+strings.Join(core.Roles, ", "))
	}
	if name == "add" || name == "set-password" {
		stdin = fs.Bool("password-stdin", false, "read the password from the first line of standard input")
	}
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	if email != nil && *email == "" {
		return fail(e, exitUsage, "--email is required")
	}
	var add auth.NewUser
	if name == "add" {
		add = auth.NewUser{Email: *email, Name: *display, Role: *role}
		if _, err := add.Check(); err != nil {
			return fail(e, exitUsage, err.Error())
		}
	}
	u, err := openUsers(ctx, e, *path)
	if err != nil {
		return failErr(e, err)
	}
	defer u.db.Close()
	switch name {
	case "add":
		err = u.add(ctx, e, add, *stdin)
	case "set-password":
		err = u.setPassword(ctx, e, *email, *stdin)
	case "set-role":
		err = u.setRole(ctx, e, *email, *role)
	case "list":
		err = u.list(ctx, e)
	}
	if err != nil {
		return failErr(e, usersErr(err))
	}
	return exitOK
}

func (u *usersEnv) add(ctx context.Context, e runEnv, n auth.NewUser, stdin bool) error {
	if n.Role == core.RoleAdmin {
		if err := u.firstAdmin(ctx); err != nil {
			return err
		}
	}
	var err error
	if n.Password, err = newPassword(ctx, e, stdin); err != nil {
		return err
	}
	added, err := u.svc.AddUser(ctx, commandActor(), n, "")
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintf(e.Stdout, "added %s (%s)\n", added.Email, added.Role)
	return nil
}

// firstAdmin refuses the first administrator where sign-in is already required while a live node could not let
// them in: its server.trusted_proxies isn't set.
func (u *usersEnv) firstAdmin(ctx context.Context) error {
	on, err := u.db.SignInOn(ctx)
	if err != nil || !on {
		return err
	}
	if ready, err := u.svc.Ready(ctx); err != nil || ready {
		return err
	}
	nodes, err := auth.NodesWithoutProxies(ctx, u.db)
	if err != nil {
		return err
	}
	if len(nodes) > 0 {
		return fmt.Errorf("refused: server.trusted_proxies is not set on %s; set it there (an empty list means that no proxy is in front) and restart", strings.Join(nodes, ", "))
	}
	return nil
}

func (u *usersEnv) setPassword(ctx context.Context, e runEnv, email string, stdin bool) error {
	who, err := u.svc.UserByEmail(ctx, email)
	if err != nil {
		return err
	}
	password, err := newPassword(ctx, e, stdin)
	if err != nil {
		return err
	}
	if err := u.svc.SetPassword(ctx, commandActor(), who, password, ""); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(e.Stdout, "set the password of %s and ended their sessions\n", who.Email)
	if !who.Active {
		_, _ = fmt.Fprintln(e.Stdout, "the user is disabled and still can't sign in")
	}
	return nil
}

func (u *usersEnv) setRole(ctx context.Context, e runEnv, email, role string) error {
	who, err := u.svc.UserByEmail(ctx, email)
	if err != nil {
		return err
	}
	if err := u.svc.SetRole(ctx, commandActor(), who.ID, role, ""); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(e.Stdout, "%s is now %s\n", who.Email, role)
	return nil
}

func (u *usersEnv) list(ctx context.Context, e runEnv) error {
	us, own, err := u.svc.Users(ctx)
	if err != nil {
		return err
	}
	w := tabwriter.NewWriter(e.Stdout, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(w, "E-MAIL\tNAME\tROLE\tSTATE\tPASSWORD\tLAST SIGN-IN")
	for _, x := range us {
		state, password, last := "active", "own", "never"
		if !x.Active {
			state = "disabled"
		}
		if !own[x.ID] {
			password = "temporary or none"
		}
		if x.LastSignInAt != nil {
			last = x.LastSignInAt.UTC().Format(time.RFC3339)
		}
		_, _ = fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\n", x.Email, x.Name, x.Role, state, password, last)
	}
	return w.Flush()
}

// cmdSignInStatus prints whether sign-in is required and what stands in its way. It changes nothing.
func cmdSignInStatus(ctx context.Context, e runEnv, args []string) int {
	fs := newFlags(e, "sign-in status")
	path := fs.String("config", "", "configuration file")
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	u, err := openUsers(ctx, e, *path)
	if err != nil {
		return failErr(e, err)
	}
	defer u.db.Close()
	on, err := u.db.SignInOn(ctx)
	if err != nil {
		return failErr(e, err)
	}
	us, own, err := u.svc.Users(ctx)
	if err != nil {
		return failErr(e, err)
	}
	nodes, err := auth.NodesWithoutProxies(ctx, u.db)
	if err != nil {
		return failErr(e, err)
	}
	admins := 0
	for _, x := range us {
		if x.Active && x.Role == core.RoleAdmin && own[x.ID] {
			admins++
		}
	}
	out := func(format string, a ...any) { _, _ = fmt.Fprintf(e.Stdout, format+"\n", a...) }
	if on {
		out("sign-in is on")
	} else {
		out("sign-in is off: everyone who reaches the server is the local administrator")
	}
	out("active administrators with a password of their own: %d", admins)
	mismatch, err := auth.NodesWithHostMismatch(ctx, u.db)
	if err != nil {
		return failErr(e, err)
	}
	if len(mismatch) > 0 {
		out("live nodes that got requests whose Origin isn't their Host in the last 24 hours, which sign-in would refuse: %s; the reverse proxy must pass on Host", strings.Join(mismatch, ", "))
	}
	if len(nodes) > 0 {
		out("live nodes without server.trusted_proxies, where nobody could sign in: %s", strings.Join(nodes, ", "))
	}
	return exitOK
}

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
