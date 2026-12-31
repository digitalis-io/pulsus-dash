package pulsusdb

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

const (
	maxNumbersBody = 8 << 20

	MaxTraceSteps = traceSpans
)

const noGroup = "groups were left out whose value is a list or longer than 4096 bytes"

type TraceNumbersQuery struct {
	Query          string
	StartNs, EndNs int64
}

type TraceLabel struct {
	Key string
	TraceValue
}

type TraceNumber struct {
	Labels []TraceLabel
	Value  float64
	Has    bool
}

func (n *TraceNumber) Label(a traces.Attribute) (r0 TraceValue, r1 bool) { return }

func (c *Client) TraceNumbers(ctx context.Context, rc *core.RequestCtx, q TraceNumbersQuery) (r0 []TraceNumber, r1 Completeness, r2 error) {
	return
}

func readNumber(d *upstreamDecoder) (n TraceNumber, ok bool, err error) { return }

type TraceStepsQuery struct {
	IDs            []string
	Attributes     []traces.Attribute
	StartNs, EndNs int64
}

const ListValue = "other"

type StepOf struct {
	tracefacts.Step
	Name string

	Values []TraceValue
}

type StepsOf struct {
	ID         string
	StartNs    int64
	DurationMs int64
	Matched    int
	Steps      []StepOf
}

func (c *Client) TraceSteps(ctx context.Context, rc *core.RequestCtx, q TraceStepsQuery, each func(*StepsOf)) (r0 error) {
	return
}

type stepsReader struct {
	as []traces.Attribute
	t  StepsOf
}

func (r *stepsReader) trace(d *upstreamDecoder) (r0 error) { return }

func (r *stepsReader) step(d *upstreamDecoder) (r0 error) { return }

const (
	sawParent = 1 << iota
	sawKind
	sawStatus
)

var (
	kindWords   = []string{"unspecified", "internal", "server", "client", "producer", "consumer"}
	statusWords = []string{"unset", "ok", "error"}
)

func (r *stepsReader) attribute(s *StepOf, l Label, typ string, seen *uint8) (r0 error) { return }

func stepID(text string) (r0 uint64, r1 error) { return }

func cutUTF8To(s string, n int) (r0 string) { return }

const StatusFailed = 2

func KindWord(kind uint8) (r0 string) { return }

func StatusWord(status uint8) (r0 string) { return }

func wordOf(words []string, i uint8) (r0 string) { return }

func WholeValue(typ byte, text []byte) (r0 TraceValue) { return }
