package gateway

import (
	"net/http"
	"time"

	"github.com/google/uuid"
)

const (
	promListAge     = 5 * time.Minute
	promStartFresh  = 10 * time.Minute
	promStartOldest = time.Hour
	promPartialAge  = 15 * time.Second
	keptOverhead    = 0
)

type promReads struct{}

func newPromReads(*analysisRoutes) *promReads { return &promReads{} }

func (*promReads) serveStart(w http.ResponseWriter, _ *http.Request)      { w.WriteHeader(501) }
func (*promReads) serveLists(w http.ResponseWriter, _ *http.Request)      { w.WriteHeader(501) }
func (*promReads) serveLabelHeads(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(501) }
func (*promReads) serveValues(w http.ResponseWriter, _ *http.Request)     { w.WriteHeader(501) }

type keptReads struct {
	now      func() time.Time
	one, all int
	most     int
}

func (*keptReads) get(string, time.Duration) (any, time.Time, bool) { return nil, time.Time{}, false }
func (*keptReads) put(uuid.UUID, string, any, int)                  {}
func (*keptReads) bytesOf(uuid.UUID) int                            { return 0 }
