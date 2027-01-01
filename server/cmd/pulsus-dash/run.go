package main

import (
	"context"
	"crypto/ed25519"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/signal"
	"slices"
	"syscall"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Exit codes.
const (
	exitOK      = 0
	exitRuntime = 1
	exitUsage   = 2
	exitUnclear = 3 // of audit check alone
)

const usage = "usage: pulsus-dash <serve|migrate|config check|secrets rewrap|secrets check|secrets recover|users add|users set-password|users list|users set-role|users unlock|service-accounts add|service-accounts list|service-accounts disable|service-accounts enable|service-accounts set-role|tokens add|tokens list|tokens revoke|sign-in status|sign-in on|sign-in off|audit check|version> [flags]"

// runEnv is everything a command reads from or writes to the process, so tests can run the CLI
// in-process.
type runEnv struct {
	Args, Environ  []string
	Stdout, Stderr io.Writer
	// Stdin is what --password-stdin reads (nil = the process's), and Passwords asks for a password (nil = the
	// terminal). Tests set them.
	Stdin     io.Reader
	Passwords passwordReader
	// Answers answers a question whose answer shows (nil = the terminal); false says that there is none. Tests set it.
	Answers  func(prompt string) (string, bool, error)
	Listener net.Listener  // serve only; nil = listen on server.listen
	Ready    chan<- string // serve only; receives the bound address once listening
	// Assets and AssetKeys replace the embedded asset tree and the build's public keys (tests
	// only; main leaves both nil).
	Assets    fs.FS
	AssetKeys []ed25519.PublicKey
	// AuditEvery and AuditRetry replace the audit partition maintenance intervals after a
	// successful and a failed run (zero = 24 h and 1 h). AuditRan is called after each run's
	// Record and blocks the loop until it returns. Tests only; nil and zero in production.
	AuditEvery, AuditRetry time.Duration
	AuditRan               func(err error)
	// QuerySource replaces the rules' query source (tests only); nil in production is the PulsusDB
	// source (#570) on the gateway's client. The alerting leader's work is the rule evaluator over
	// it (#569).
	QuerySource eval.QuerySource
	// LeaderWork, with no QuerySource, replaces the rule evaluator as the alerting leader's work pass;
	// LeaseRand replaces the lease's jitter source (nil = math/rand/v2); LeaseStore wraps the
	// lease's store. Tests only; nil in production.
	LeaderWork leader.WorkFunc
	LeaseRand  func() float64
	LeaseStore func(lease.Store) lease.Store
	// BacklogEvery replaces the backlog gauges' refresh interval (tests; 0 = 15 s).
	BacklogEvery time.Duration
	// NotifyHooks installs itest hooks on the delivery worker's options; HeartbeatEvery replaces
	// the deployment heartbeat's re-check interval (#645; tests only, nil and 0 = 5 min in
	// production).
	NotifyHooks    func(*notify.Options)
	HeartbeatEvery time.Duration
	// HoldGrouper, while it returns true, skips the incident grouper's leader passes (a stalled
	// grouper, #694). Tests only; nil in production.
	HoldGrouper func() bool
	// RCASweepHook is stage 1's sweep hook (rca.Options.TestSweepHook): called with the sweep's
	// context before each organisation's page. Tests only; nil in production.
	RCASweepHook func(ctx context.Context, org core.OrgID)
	// EvalOnCommit receives every committed rule tick (eval.Options.OnCommit). ProbeCall wraps
	// each prober call (next is PulsusDB.RuntimeInfo). Tests only (#591's bench); nil in
	// production.
	EvalOnCommit func(eval.CommitInfo)
	// SecretsPool receives each pool a secrets command opens, by its configuration key (#603). Tests
	// only; nil in production.
	SecretsPool func(key string, db *store.Db)
	ProbeCall   func(next func(context.Context, *core.RequestCtx) error) func(context.Context, *core.RequestCtx) error
}

// signalContext is cancelled by SIGINT or SIGTERM. The process exits when run returns, so the
// stop function is not needed.
func signalContext() context.Context {
	ctx, _ := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	return ctx
}

// run executes one command and returns the process exit code.
func run(ctx context.Context, e runEnv) int {
	if len(e.Args) == 0 {
		return fail(e, exitUsage, usage)
	}
	switch e.Args[0] {
	case "serve":
		return cmdServe(ctx, e, e.Args[1:])
	case "migrate":
		return cmdMigrate(ctx, e, e.Args[1:])
	case "config":
		if len(e.Args) >= 2 && e.Args[1] == "check" {
			return cmdConfigCheck(e, e.Args[2:])
		}
	case "secrets":
		if len(e.Args) >= 2 {
			switch e.Args[1] {
			case "rewrap":
				return cmdSecretsRewrap(ctx, e, e.Args[2:])
			case "check":
				return cmdSecretsCheck(ctx, e, e.Args[2:])
			case "recover":
				return cmdSecretsRecover(ctx, e, e.Args[2:])
			}
		}
	case "users":
		if len(e.Args) >= 2 && slices.Contains([]string{"add", "set-password", "list", "set-role", "unlock"}, e.Args[1]) {
			return cmdUsers(ctx, e, e.Args[1], e.Args[2:])
		}
		return fail(e, exitUsage, usersUsage)
	case "service-accounts":
		if len(e.Args) >= 2 && slices.Contains(accountCommands, e.Args[1]) {
			return cmdServiceAccounts(ctx, e, e.Args[1], e.Args[2:])
		}
		return fail(e, exitUsage, tokensUsage)
	case "tokens":
		if len(e.Args) >= 2 && slices.Contains(tokenCommands, e.Args[1]) {
			return cmdTokens(ctx, e, e.Args[1], e.Args[2:])
		}
		return fail(e, exitUsage, tokensUsage)
	case "sign-in":
		if len(e.Args) >= 2 && slices.Contains([]string{"status", "on", "off"}, e.Args[1]) {
			return cmdSignIn(ctx, e, e.Args[1], e.Args[2:])
		}
		return fail(e, exitUsage, usersUsage)
	case "audit":
		if len(e.Args) >= 2 && e.Args[1] == "check" {
			return cmdAuditCheck(ctx, e, e.Args[2:])
		}
		return fail(e, exitUsage, auditUsage)
	case "version":
		return cmdVersion(e, e.Args[1:])
	}
	return fail(e, exitUsage, usage)
}

// fail prints "pulsus-dash: <msg>" on stderr and returns code.
func fail(e runEnv, code int, msg string) int {
	_, _ = fmt.Fprintf(e.Stderr, "pulsus-dash: %s\n", msg)
	return code
}

// newFlags returns a flag set that reports errors on stderr instead of exiting.
func newFlags(e runEnv, name string) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(e.Stderr)
	return fs
}

// parseFlags parses args and refuses positional arguments.
func parseFlags(e runEnv, fs *flag.FlagSet, args []string) bool {
	if err := fs.Parse(args); err != nil {
		return false
	}
	if fs.NArg() > 0 {
		fail(e, exitUsage, fmt.Sprintf("unexpected argument %q", fs.Arg(0)))
		return false
	}
	return true
}

// loadConfig loads the configuration from the file at path ("" = none) and the environment.
func loadConfig(e runEnv, path string) (*config.Config, config.Sources, error) {
	src := config.Sources{ConfigPath: path, Environ: e.Environ}
	cfg, err := config.Load(src)
	return cfg, src, err
}
