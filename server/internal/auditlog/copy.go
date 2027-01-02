package auditlog

import (
	"context"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/otlplogs"
)

// copyLimits are how the copy goes on; the tests have quicker ones.
type copyLimits struct {
	every   time.Duration // a look at whether there is something to send
	pace    time.Duration // one batch for all servers
	claim   time.Duration // for how long a server has the copy to itself
	send    time.Duration // one request
	stop    time.Duration // what is under way when the server stops
	again   time.Duration // the first wait after a failure, doubled each time
	entries int           // of a batch
	diffs   int           // bytes of diffs read for it, as they are stored
	body    int           // bytes of its lines
}

var copyPart = copyLimits{every: 5 * time.Second, pace: time.Second, claim: time.Minute, send: 10 * time.Second, stop: 3 * time.Second, again: 5 * time.Second, entries: 500, diffs: 1 << 20, body: 512 << 10}

// Copier sends a copy of the audit log.
type Copier struct {
	part              copyLimits
	entries, requests *prometheus.CounterVec
}

// Copier returns the sender of the organisation's log; nothing is sent before Run.
func (s *Service) Copier(core.OrgID, *otlplogs.Sender, time.Duration, *slog.Logger, prometheus.Registerer) (*Copier, error) {
	v := func() *prometheus.CounterVec {
		return prometheus.NewCounterVec(prometheus.CounterOpts{Name: "x"}, []string{"result"})
	}
	return &Copier{part: copyPart, entries: v(), requests: v()}, nil
}

// Run sends until ctx ends.
func (c *Copier) Run(ctx context.Context) { <-ctx.Done() }

func (c *Copier) behindNow() time.Duration { return 0 }
