// Command pulsus-send-traces is not built yet.
package main

import (
	"context"
	"errors"
	"io"
	"os"
	"time"
)

const (
	tries    = 3
	givingUp = 5
)

type config struct {
	names          []string
	length         time.Duration
	rate, maxSteps int
}

type identity struct{ credentials string }

type refusal struct{ text string }

func (r refusal) Error() string { return r.text }

type sender struct {
	c                      config
	post                   func(context.Context, []byte) error
	out                    io.Writer
	traces, steps, skipped int
}

func (s *sender) run(context.Context) error { return errors.New("not built") }

func newPoster(string, identity) func(context.Context, []byte) error {
	return func(context.Context, []byte) error { return nil }
}

func run(context.Context, []string, []string, io.Writer, io.Writer) int { return 1 }

func main() { os.Exit(run(context.Background(), nil, nil, nil, nil)) }
