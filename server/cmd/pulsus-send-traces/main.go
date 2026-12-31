// Command pulsus-send-traces sends the made-up traces of internal/pulsusfake/tracegen to a PulsusDB, for the pages of
// traces to be tried on a real source (docs/development/testing-pulsusdb.md). Every service and hall in them is called
// made-up-…. It is a developer's tool and no part of the product. Who may write is told by the environment alone:
// PULSUS_SEND_CREDENTIALS (user:password) or PULSUS_SEND_TOKEN, PULSUS_SEND_TENANT and PULSUS_SEND_DATABASE, or each
// with _FILE, the path of a file that holds it.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

// The most that may be asked for.
const (
	mostTime  = 7 * 24 * time.Hour
	mostRate  = 5_000
	mostSteps = 2_000_000
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Environ(), os.Stdout, os.Stderr))
}

// config is what was asked for.
type config struct {
	to       string // the address of the route
	names    []string
	length   time.Duration
	rate     int // steps a second
	maxSteps int
	dry      bool
	who      identity
}

func run(ctx context.Context, args, environ []string, stdout, stderr io.Writer) int {
	c, err := parse(args, environ, stderr)
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "pulsus-send-traces:", err)
		return 2
	}
	s := &sender{c: c, post: newPoster(c.to, c.who), out: stdout}
	if c.dry {
		s.post = func(context.Context, []byte) error { return nil }
	}
	err = s.run(ctx)
	what := "sent"
	if c.dry {
		what = "would send"
	}
	_, _ = fmt.Fprintf(stdout, "%s %d traces, %d steps, %.1f MB in %d requests", what, s.traces, s.steps, float64(s.bytes)/1e6, s.requests)
	if s.skipped > 0 {
		_, _ = fmt.Fprintf(stdout, "; left out %d traces", s.skipped)
	}
	_, _ = fmt.Fprintln(stdout)
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "pulsus-send-traces:", err)
		return 1
	}
	return 0
}

func parse(args, environ []string, stderr io.Writer) (config, error) {
	fs := flag.NewFlagSet("pulsus-send-traces", flag.ContinueOnError)
	fs.SetOutput(stderr)
	to := fs.String("to", "", "address of the PulsusDB, such as http://localhost:3100 (needed; nothing is assumed)")
	names := fs.String("trace", "", "send these named traces once, separated by commas, instead of a request every ten seconds: "+strings.Join(sendable(), ", "))
	length := fs.Duration("for", 0, "stop by itself after this time, at most 168h (needed; with --trace 10m if not given)")
	rate := fs.Int("steps-per-second", 500, "send at most this many steps a second, 1 to 5000")
	most := fs.Int("max-steps", 200_000, "stop before more steps than this in all, 1 to 2000000")
	dry := fs.Bool("dry-run", false, "send nothing and only count what would be sent")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return config{}, err
		}
		return config{}, errors.New("the command line isn't understood")
	}
	c := config{length: *length, rate: *rate, maxSteps: *most, dry: *dry}
	if fs.NArg() > 0 {
		return c, errors.New("only options are taken, no other words")
	}
	if *to == "" {
		return c, errors.New("--to is needed: the address to send to")
	}
	u, err := url.Parse(*to)
	switch {
	case err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "":
		return c, errors.New("--to must be an http or https address")
	case u.User != nil:
		return c, errors.New("--to must hold no credentials: give them in PULSUS_SEND_CREDENTIALS_FILE")
	case u.RawQuery != "" || u.ForceQuery || strings.Contains(*to, "#"):
		return c, errors.New("--to must have no query and no fragment")
	}
	c.to = u.JoinPath("/v1/traces").String()
	if *names != "" {
		for _, n := range strings.Split(*names, ",") {
			n = strings.TrimSpace(n)
			if !slices.Contains(sendable(), n) {
				return c, fmt.Errorf("--trace: %q can't be sent; there are %s", n, strings.Join(sendable(), ", "))
			}
			c.names = append(c.names, n)
		}
		if c.length == 0 {
			c.length = 10 * time.Minute
		}
	}
	switch {
	case c.length <= 0 || c.length > mostTime:
		return c, errors.New("--for is needed: the time to stop after, at most 168h")
	case c.rate < 1 || c.rate > mostRate:
		return c, fmt.Errorf("--steps-per-second must be from 1 to %d", mostRate)
	case c.maxSteps < 1 || c.maxSteps > mostSteps:
		return c, fmt.Errorf("--max-steps must be from 1 to %d", mostSteps)
	}
	c.who, err = readIdentity(environ)
	return c, err
}

// sendable are the names that --trace takes.
func sendable() []string {
	return slices.DeleteFunc(slices.Clone(tracegen.Names), func(n string) bool {
		_, ok := tracegen.EndingAt(n, 0)
		return !ok
	})
}
