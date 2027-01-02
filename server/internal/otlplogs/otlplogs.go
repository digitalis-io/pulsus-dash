// Package otlplogs sends log lines to a PulsusDB, by OTLP/HTTP in protobuf (ENT-019, docs/operations/audit-copy.md).
package otlplogs

import (
	"context"
	"fmt"
	"mime"
	"net/http"
	"strconv"
	"time"

	"google.golang.org/protobuf/encoding/protowire"

	"github.com/digitalis-io/pulsus-dash/server/internal/pushto"
)

// Options say where the lines go, and the one label that they have: the source makes a label of every attribute of the resource.
type Options struct {
	URL              string // the PulsusDB's address, without a path of a route
	Tenant, Database string // "" sends no header
	Credentials      string // user:password, or ""
	Service          string // service.name
}

// Record is one line.
type Record struct {
	At   time.Time
	Body string
}

// Sender sends them.
type Sender struct {
	to       *pushto.Client
	resource []byte
}

// wait is how long a request may take at most; the context may end it sooner.
const wait = 10 * time.Second

// New returns a sender; nothing is sent before Send.
func New(o Options) (*Sender, error) {
	to, err := pushto.New(pushto.Target{URL: o.URL, Tenant: o.Tenant, Database: o.Database, Credentials: o.Credentials}, "/v1/logs", nil, wait)
	if err != nil {
		return nil, fmt.Errorf("log lines: %w", err)
	}
	name := part(part(nil, 1, []byte("service.name")), 2, part(nil, 1, []byte(o.Service))) // KeyValue{key, value: AnyValue{string_value}}
	return &Sender{to: to, resource: part(nil, 1, part(nil, 1, name))}, nil
}

// What Send returns unless all lines were taken. None names an address.
type (
	// Partly is an answer that so many lines weren't taken. The others are stored, so the request must not be sent again.
	Partly struct{ Rejected int }
	// Refused is one that no line was taken, for what was sent. Status is 200 if the source said so of every line.
	Refused struct{ Status int }
	// Unavailable is a source that is away, or too busy; Status is 0 without an answer. RetryAfter is what it asks for, 0 if nothing.
	Unavailable struct {
		Status     int
		RetryAfter time.Duration
		why        error
	}
	// Misconfigured is an answer that isn't of a PulsusDB that takes lines from here.
	Misconfigured struct{ Status int }
)

func answers(status int) string { return fmt.Sprintf("the source answers %d", status) }

func (e Partly) Error() string { return fmt.Sprintf("the source didn't take %d lines", e.Rejected) }
func (e Refused) Error() string {
	if e.Status == http.StatusOK {
		return "the source took none of the lines"
	}
	return answers(e.Status)
}
func (e Unavailable) Error() string {
	if e.why != nil {
		return e.why.Error()
	}
	return answers(e.Status)
}
func (e Misconfigured) Error() string {
	if e.Status/100 == 2 {
		return answers(e.Status) + ", but not as one that takes log lines"
	}
	return answers(e.Status)
}

const protobuf = "application/x-protobuf"

// Send sends the lines in one request.
func (s *Sender) Send(ctx context.Context, rs []Record) error {
	a, err := s.to.Post(ctx, protobuf, s.request(rs), nil)
	if err != nil && a.Status/100 <= 2 { // also if only the end of a good answer is missing: it may have said that lines weren't taken
		return Unavailable{why: err}
	}
	switch {
	case a.Status == http.StatusOK:
		kind, _, _ := mime.ParseMediaType(a.Header.Get("Content-Type"))
		rejected, ok := rejected(a.Body)
		switch {
		// Such as the page of a proxy, or nothing at all: a mark that has moved can't be taken back, so only a whole answer of the kind that was asked for counts. An empty message has to say that it is.
		case !ok || kind != protobuf || len(a.Body) == 0 && a.Length != 0:
			return Misconfigured{a.Status}
		case rejected >= uint64(len(rs)) && len(rs) > 0:
			return Refused{a.Status}
		case rejected > 0:
			return Partly{int(rejected)} // #nosec G115 -- less than were sent
		}
		return nil
	case a.Status == http.StatusTooManyRequests, a.Status == http.StatusRequestTimeout, a.Status >= 500:
		return Unavailable{Status: a.Status, RetryAfter: retryAfter(a.Header.Get("Retry-After"))}
	case a.Status < 400:
		return Misconfigured{a.Status}
	}
	switch a.Status {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusUnsupportedMediaType:
		return Misconfigured{a.Status}
	}
	return Refused{a.Status}
}

// part appends a field that has bytes: a text, or a message.
func part(to []byte, num protowire.Number, b []byte) []byte {
	return protowire.AppendBytes(protowire.AppendTag(to, num, protowire.BytesType), b)
}

// request is ExportLogsServiceRequest{resource_logs: {resource, scope_logs: {log_records}}}.
func (s *Sender) request(rs []Record) []byte {
	var scope []byte
	for _, r := range rs {
		rec := protowire.AppendFixed64(protowire.AppendTag(nil, 1, protowire.Fixed64Type), uint64(r.At.UnixNano())) // #nosec G115 -- a time since 1970
		rec = protowire.AppendVarint(protowire.AppendTag(rec, 2, protowire.VarintType), 9)                          // SEVERITY_NUMBER_INFO
		rec = part(part(rec, 3, []byte("INFO")), 5, part(nil, 1, []byte(r.Body)))
		scope = part(scope, 2, rec)
	}
	return part(nil, 1, part(s.resource[:len(s.resource):len(s.resource)], 2, scope))
}

// rejected reads ExportLogsServiceResponse{partial_success: {rejected_log_records}}, and false if it isn't one.
func rejected(b []byte) (n uint64, ok bool) {
	each := func(b []byte, fn func(num protowire.Number, typ protowire.Type, v []byte)) bool {
		for len(b) > 0 {
			num, typ, n := protowire.ConsumeTag(b)
			if n < 0 {
				return false
			}
			b = b[n:]
			if n = protowire.ConsumeFieldValue(num, typ, b); n < 0 {
				return false
			}
			fn(num, typ, b[:n])
			b = b[n:]
		}
		return true
	}
	whole := true
	ok = each(b, func(num protowire.Number, typ protowire.Type, v []byte) {
		if num != 1 || typ != protowire.BytesType {
			return
		}
		partial, _ := protowire.ConsumeBytes(v)
		whole = each(partial, func(num protowire.Number, typ protowire.Type, v []byte) {
			if num == 1 && typ == protowire.VarintType {
				n, _ = protowire.ConsumeVarint(v)
			}
		}) && whole
	})
	return n, ok && whole
}

// retryAfter is a number of seconds or a time, and 0 for anything else.
func retryAfter(s string) time.Duration {
	if n, err := strconv.ParseUint(s, 10, 31); err == nil {
		return time.Duration(n) * time.Second // #nosec G115 -- 31 bits
	}
	if at, err := http.ParseTime(s); err == nil {
		return max(0, time.Until(at))
	}
	return 0
}
