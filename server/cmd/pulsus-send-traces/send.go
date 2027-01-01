package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

const (
	// perRequest is the most steps of one request; at most a second's worth is sent at once.
	perRequest = 1000
	// tries is how often a request is sent, and givingUp after how many requests in a row that failed all is over.
	tries    = 3
	givingUp = 5
)

// errEnough ends the sending: the total is reached.
var errEnough = errors.New("--max-steps is reached")

// sender sends what c asks for and counts it.
type sender struct {
	c    config
	post func(context.Context, []byte) error
	out  io.Writer

	traces, steps, requests, skipped int
	bytes                            int64
	free                             time.Time // when the next request may go, by the rate
	failed                           int       // requests in a row
}

// run sends until all is sent, the time is over, the total is reached, or ctx ends; none of these is an error.
func (s *sender) run(ctx context.Context) error {
	end := time.Now().Add(s.c.length)
	outer := ctx
	ctx, cancel := context.WithDeadline(ctx, end)
	defer cancel()
	var err error
	if s.c.names != nil {
		err = s.named(ctx)
	} else {
		err = s.world(ctx, end)
	}
	switch {
	case errors.Is(err, errEnough):
		_, _ = fmt.Fprintln(s.out, err)
		return nil
	case outer.Err() != nil:
		_, _ = fmt.Fprintln(s.out, "stopped")
		return nil
	case ctx.Err() != nil && s.c.names != nil:
		return errors.New("the time was over before all was sent")
	case ctx.Err() != nil:
		return nil
	}
	return err
}

func (s *sender) named(ctx context.Context) error {
	for _, name := range s.c.names {
		t, _ := tracegen.EndingAt(name, time.Now().UnixNano())
		if err := s.trace(ctx, t); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		_, _ = fmt.Fprintf(s.out, "%s %s\n", name, t.ID)
	}
	return nil
}

// world sends the request of each ten seconds when it is over. What it is late for is left out, not made up for.
func (s *sender) world(ctx context.Context, end time.Time) error {
	// begin is the latest request that is over at the time t.
	begin := func(t time.Time) int64 { return t.Unix()/tracegen.Every*tracegen.Every - tracegen.Every }
	for sec := begin(time.Now()); ; {
		if err := s.trace(ctx, tracegen.World(sec)); err != nil {
			var no refusal
			if errors.As(err, &no) || errors.Is(err, errEnough) || ctx.Err() != nil {
				return err
			}
			s.skipped++
			_, _ = fmt.Fprintln(s.out, "left out a trace:", err)
			if s.failed >= givingUp {
				return fmt.Errorf("%d requests in a row failed: %w", s.failed, err)
			}
		}
		sec += tracegen.Every
		if s.c.dry {
			if sec > begin(end) {
				return nil
			}
			continue
		}
		if now := begin(time.Now()); now > sec {
			s.skipped += int(now-sec) / tracegen.Every
			sec = now
		}
		if err := wait(ctx, time.Until(time.Unix(sec+tracegen.Every, 0))); err != nil {
			return err
		}
	}
}

// trace sends t in requests of at most perRequest steps, or tells that the total doesn't allow it.
func (s *sender) trace(ctx context.Context, t tracegen.Trace) error {
	if count(t) > s.c.maxSteps-s.steps {
		return errEnough
	}
	size := min(perRequest, s.c.rate)
	part := make([]*tracegen.Span, 0, size)
	for sp := range t.Spans {
		if part = append(part, sp); len(part) == size {
			if err := s.request(ctx, t.ID, part); err != nil {
				return err
			}
			part = part[:0]
		}
	}
	if len(part) > 0 {
		if err := s.request(ctx, t.ID, part); err != nil {
			return err
		}
	}
	s.traces++
	return nil
}

func count(t tracegen.Trace) (n int) {
	for range t.Spans {
		n++
	}
	return n
}

// request sends some steps of a trace when the rate allows it. The same steps sent twice are one step at the source,
// so what failed may be tried again.
func (s *sender) request(ctx context.Context, id string, steps []*tracegen.Span) error {
	var body bytes.Buffer
	if err := tracegen.WriteOTLP(&body, tracegen.Trace{ID: id, Spans: slices.Values(steps)}); err != nil {
		return err
	}
	var err error
	for try := range tries {
		if !s.c.dry {
			if err := wait(ctx, max(time.Until(s.free), time.Duration(try*try)*2*time.Second)); err != nil {
				return err
			}
			s.free = time.Now().Add(time.Duration(len(steps)) * time.Second / time.Duration(s.c.rate))
		}
		if err = s.post(ctx, body.Bytes()); err == nil {
			s.failed = 0
			s.requests++
			s.steps += len(steps)
			s.bytes += int64(body.Len())
			return nil
		}
		var no refusal
		if errors.As(err, &no) || ctx.Err() != nil {
			return err
		}
	}
	s.failed++
	return err
}

func wait(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
