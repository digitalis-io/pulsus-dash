package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"golang.org/x/term"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The switch of sign-in (#60 part E, docs/operations/sign-in.md). The database holds it, so one command on any host turns it
// for every node. It says what will happen and asks before it does anything.

func cmdSignIn(ctx context.Context, e runEnv, name string, args []string) int {
	fs := newFlags(e, "sign-in "+name)
	path := fs.String("config", "", "configuration file")
	var yes, despite *bool
	var confirm *string
	switch name {
	case "on":
		yes = fs.Bool("yes", false, "don't ask; for scripts")
		despite = fs.Bool("despite-warnings", false, "with --yes: turn it on although there are warnings about a proxy")
	case "off":
		confirm = fs.String("confirm", "", "the organisation's slug, instead of asking for it; for scripts")
	}
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	u, err := openUsers(ctx, e, *path)
	if err != nil {
		return failErr(e, err)
	}
	defer u.db.Close()
	switch name {
	case "status":
		err = u.signInStatus(ctx, e)
	case "on":
		err = u.signInOn(ctx, e, *yes, *despite)
	case "off":
		err = u.signInOff(ctx, e, *confirm)
	}
	if err != nil {
		return failErr(e, err)
	}
	return exitOK
}

func boardsText(n int64) string {
	if n == 1 {
		return "1 board"
	}
	return fmt.Sprintf("%d boards", n)
}

func printer(w io.Writer) func(format string, a ...any) {
	return func(format string, a ...any) { _, _ = fmt.Fprintf(w, format+"\n", a...) }
}

// signInStatus prints whether sign-in is required and what stands in its way. It changes nothing.
func (u *usersEnv) signInStatus(ctx context.Context, e runEnv) error {
	p, err := u.svc.SwitchPlan(ctx)
	if err != nil {
		return err
	}
	out := printer(e.Stdout)
	if p.Since != nil {
		out("sign-in is on, since %s", p.Since.UTC().Format(time.RFC3339))
	} else {
		out("sign-in is off: everyone who reaches the server is the local administrator")
	}
	out("active administrators with a password of their own: %d", p.Admins)
	if p.Since != nil {
		out("live access tokens of service accounts: %d", p.AccountTokens)
	} else {
		out("live access tokens of service accounts: %d; programs without one stop when sign-in is turned on", p.AccountTokens)
	}
	for _, w := range p.Warnings {
		out("%s", w)
	}
	switch {
	case p.Since == nil && len(p.Faults) == 0:
		out("nothing stands in the way of \"pulsus-dash sign-in on\"")
	case p.Since == nil:
		out("sign-in can't be turned on yet:")
	case len(p.Faults) > 0:
		out("sign-in is on, but people may be kept out:")
	}
	for _, f := range p.Faults {
		out("- %s", f)
	}
	return nil
}

// answer reads one line that shows as it is typed; false when there is no terminal.
func answer(ctx context.Context, e runEnv, prompt string) (string, bool, error) {
	if e.Answers != nil {
		return e.Answers(prompt)
	}
	if !term.IsTerminal(int(os.Stdin.Fd())) { // #nosec G115 -- a file descriptor
		return "", false, nil
	}
	_, _ = fmt.Fprint(e.Stdout, prompt)
	type line struct {
		s   string
		err error
	}
	done := make(chan line, 1)
	go func() {
		s, err := bufio.NewReader(os.Stdin).ReadString('\n')
		done <- line{s, err}
	}()
	select {
	case l := <-done:
		if l.err != nil {
			return "", true, errors.New("no answer; nothing was changed")
		}
		return strings.TrimSpace(l.s), true, nil
	case <-ctx.Done():
		_, _ = fmt.Fprintln(e.Stdout)
		return "", true, errors.New("stopped; nothing was changed")
	}
}

func (u *usersEnv) signInOn(ctx context.Context, e runEnv, yes, despite bool) error {
	p, err := u.svc.SwitchPlan(ctx)
	if err != nil {
		return err
	}
	out := printer(e.Stdout)
	if p.Since != nil {
		out("sign-in is on already, since %s; nothing was changed", p.Since.UTC().Format(time.RFC3339))
		return nil
	}
	if len(p.Faults) > 0 {
		return &auth.RefusedError{Faults: p.Faults}
	}
	out("Turning sign-in on for the organisation %q (%s) does this, on every node within 2 seconds:", p.Org.Name, p.Org.Slug)
	out("- Everyone has to sign in. People who can: %d. Administrators among them, with a password of their own: %d.", p.People, p.Admins)
	if !p.HTTPS {
		out("- People have to open the site with https://. Over plain http:// browsers don't keep them signed in, except on localhost.")
	}
	out("- Pages that are open now ask for it too, and keep their unsaved changes.")
	if p.LocalBoards > 0 {
		out("- The Personal area that everybody shares now (%s) becomes a folder in Shared, \"Personal, before sign-in\".", boardsText(p.LocalBoards))
		out("  Everybody still sees those boards, their earlier versions included, and can move their own to their new Personal area.")
	}
	if p.LocalQueries > 0 {
		out("- Saved queries in Personal become Shared: %d. Everybody still sees them, and links to them hold.", p.LocalQueries)
	}
	out("- From then on each person has a Personal area that nobody else can open.")
	out("  Administrators can't open it either, but they can give somebody a new password and sign in as them, or disable them and share their boards. Both are in the audit log.")
	if p.Personal > 0 {
		out("- %s that people had in Personal when sign-in was on before are theirs again.", boardsText(p.Personal))
	}
	out("- Starred and recent boards start empty for everybody.")
	out("- Scripts and programs that call the API without an access token stop. Live tokens of service accounts, which go on: %d.", p.AccountTokens)
	out("- Alert rules and notifications go on as before.")
	out("\"pulsus-dash sign-in off\" takes it back; no board, user or password is lost by either.")
	for _, w := range p.Warnings {
		out("WARNING: %s", w)
	}
	switch {
	case !yes:
		got, ok, err := answer(ctx, e, "Turn sign-in on? Type yes: ")
		if err != nil {
			return err
		}
		if !ok {
			return usageErr("there is no terminal to ask on; use --yes. Nothing was changed")
		}
		if !strings.EqualFold(got, "yes") {
			return errors.New("not confirmed; nothing was changed")
		}
	case len(p.Warnings) > 0 && !despite:
		return errors.New("not turned on, because of the warnings above: put the proxy right, or, when you know that they don't matter, add --despite-warnings. Nothing was changed")
	}
	a, err := u.svc.TurnOn(ctx, commandActor(), boards.New(u.db, nil))
	if errors.Is(err, auth.ErrSwitched) {
		out("sign-in is on already; nothing was changed")
		return nil
	}
	if err != nil {
		return switchErr(err)
	}
	out("sign-in is on")
	if a.Folder != "" {
		out("the Personal area of before is the folder %q in Shared, with %s", a.Title, boardsText(a.Boards))
	}
	if a.Queries > 0 {
		out("saved queries that went from Personal to Shared: %d", a.Queries)
	}
	return nil
}

func (u *usersEnv) signInOff(ctx context.Context, e runEnv, confirm string) error {
	p, err := u.svc.SwitchPlan(ctx)
	if err != nil {
		return err
	}
	out := printer(e.Stdout)
	if p.Since == nil {
		out("sign-in is off already; nothing was changed")
		return nil
	}
	out("WARNING: Everyone who can reach this site becomes an administrator.")
	out("Turning sign-in off for the organisation %q (%s) does this, on every node within 2 seconds:", p.Org.Name, p.Org.Slug)
	out("- Everyone is the local user again, with one Personal area that everybody shares.")
	out("- Users, passwords, stars and Personal boards (%s) stay, and so do personal saved queries, but nobody sees either until sign-in is on again.", boardsText(p.Personal))
	out("- Once it is on again, everyone has to sign in anew.")
	if confirm == "" {
		got, ok, err := answer(ctx, e, "Type the organisation's slug, "+p.Org.Slug+", to turn it off: ")
		if err != nil {
			return err
		}
		if !ok {
			return usageErr("there is no terminal to ask on; use --confirm with the organisation's slug. Nothing was changed")
		}
		confirm = got
	}
	if confirm != p.Org.Slug {
		return errors.New("that is not the organisation's slug; nothing was changed")
	}
	if err := u.svc.TurnOff(ctx, commandActor()); errors.Is(err, auth.ErrSwitched) {
		out("sign-in is off already; nothing was changed")
		return nil
	} else if err != nil {
		return switchErr(err)
	}
	out("sign-in is off: everyone who can reach this site is an administrator")
	return nil
}

// switchErr words a failure of the switch's transaction. Its end may be unknown, when the connection broke at COMMIT.
func switchErr(err error) error {
	var refused *auth.RefusedError
	var folder *core.FolderError
	switch {
	case errors.As(err, &refused):
		return err
	case errors.As(err, &folder):
		return errors.New("the Personal area holds more than 10,000 boards, too many to move at once: move some of its folders or boards to Shared, or delete boards, and try again; nothing was changed")
	case store.SQLState(err) == "55P03":
		return errors.New("the boards' folders are being changed right now; nothing was changed, try again")
	}
	return fmt.Errorf("%w; ask \"pulsus-dash sign-in status\" how it is now", err)
}

func signInOptions(db *store.Db, org core.OrgID, publicURL string, ring *secrets.Keyring, logger *slog.Logger, reg prometheus.Registerer) auth.Options {
	o := auth.Options{DB: db, Org: org, PublicURL: publicURL, Logger: logger, Registerer: reg, DeviceKeys: ring.Derive(auth.DeviceKeyLabel)}
	if ring != nil {
		o.KEK, o.ExtraKEKs = ring.CurrentID(), ring.ExtraIDs()
	}
	return o
}

// newAuth is serve's sign-in service (#60). It reads the switch once, so that serve doesn't start without
// knowing it, and says what is wrong with it on this node.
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
	if !o.On {
		o.Logger.WarnContext(ctx, "sign_in_off: everyone who can reach this server is an administrator",
			"help", "restrict who can reach it, or turn sign-in on: pulsus-dash sign-in on")
	}
	if !set {
		level := slog.LevelInfo
		if o.On {
			level = slog.LevelError
		}
		o.Logger.Log(ctx, level, "server.trusted_proxies is not set: nobody can sign in on this node", "sign_in_required", o.On)
	}
	if o.On && o.KEK == "" {
		o.Logger.ErrorContext(ctx, "sign_in_without_kek: sign-in is on and this node has no key-encryption key",
			"effect", "strangers who try somebody's account can keep that person out here, on their own browsers too",
			"help", "set kek.provider and kek.key_ref to the same key on every node and restart")
	}
	return auth.New(o)
}
