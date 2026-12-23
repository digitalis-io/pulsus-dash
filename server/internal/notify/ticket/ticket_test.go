package ticket

import (
	"context"
	"errors"
	"io"
	"net"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// fake is an API whose answers are set, and which keeps its calls in order.
type fake struct {
	calls                                                     []string
	found, got                                                *Ticket
	made                                                      Ticket
	signErr, findErr, getErr, createErr, commentErr, closeErr error
}

func (f *fake) call(s string) { f.calls = append(f.calls, s) }

func (f *fake) SignedIn(context.Context) error { f.call("signedin"); return f.signErr }
func (f *fake) Find(_ context.Context, mark string) (*Ticket, error) {
	f.call("find " + mark)
	return f.found, f.findErr
}
func (f *fake) Get(_ context.Context, id string) (*Ticket, error) {
	f.call("get " + id)
	return f.got, f.getErr
}
func (f *fake) Create(_ context.Context, body []byte) (Ticket, error) {
	f.call("create " + string(body))
	return f.made, f.createErr
}
func (f *fake) Comment(_ context.Context, id, text string) error {
	f.call("comment " + id + " " + text)
	return f.commentErr
}
func (f *fake) Close(_ context.Context, t Ticket, comment string) error {
	f.call("close " + t.ID + " " + comment)
	return f.closeErr
}

func status(code int) error { return &secrets.HTTPStatus{Code: code} }

// TestRun (#757 §3.3): one case per branch, with the exact calls, what is stored and the error. An id found
// or made is returned with any error; a failed search is unsearched, whatever the message.
func TestRun(t *testing.T) {
	boom := errors.New("boom")
	fire, repeat := Body{Mark: "m", News: true, Create: []byte("c"), Comment: "x"}, Body{Mark: "m", Create: []byte("c")}
	end, test := Body{Mark: "m", Resolved: true, Comment: "x"}, Body{Mark: "m", Test: true, Create: []byte("c"), Comment: "x"}
	one := notify.TicketSend{ID: "1", Key: "A-1"}
	look, lookOne := notify.TicketSend{Search: true}, notify.TicketSend{ID: "1", Key: "A-1", Search: true}
	open1, done1, open2, new9 := &Ticket{ID: "1", Key: "A-1"}, &Ticket{ID: "1", Key: "A-1", Done: true}, &Ticket{ID: "2", Key: "A-2"}, Ticket{ID: "9", Key: "A-9"}
	settled, unknown, unsearched := store.CreateSettled, store.CreateUnknown, store.CreateUnsearched
	for _, c := range []struct {
		name  string
		api   fake
		in    notify.TicketSend
		body  Body
		calls string
		want  store.TicketDone
		err   error
	}{
		{"first", fake{made: new9}, notify.TicketSend{}, fire, "create c", store.TicketDone{ID: "9", Key: "A-9", Create: settled}, nil},
		{"first, no news", fake{made: new9}, notify.TicketSend{}, repeat, "create c", store.TicketDone{ID: "9", Key: "A-9", Create: settled}, nil},
		{"a repeat", fake{got: open1}, one, repeat, "get 1", store.TicketDone{Create: settled}, nil},
		{"a new alert", fake{got: open1}, one, fire, "get 1, comment 1 x", store.TicketDone{Create: settled}, nil},
		{"closed by hand, a repeat", fake{got: done1}, one, repeat, "get 1", store.TicketDone{Create: settled}, nil},
		{"deleted, a repeat", fake{}, one, repeat, "get 1", store.TicketDone{Create: settled}, nil},
		{"closed by hand, a new alert", fake{got: done1, made: new9}, one, fire, "get 1, create c", store.TicketDone{ID: "9", Key: "A-9", Create: settled}, nil},
		{"deleted, a new alert", fake{made: new9}, one, fire, "get 1, create c", store.TicketDone{ID: "9", Key: "A-9", Create: settled}, nil},
		{"the end", fake{got: open1}, one, end, "get 1, close 1 x", store.TicketDone{Create: settled, Closed: true}, nil},
		{"the end, none made", fake{}, notify.TicketSend{}, end, "", store.TicketDone{Create: settled, Closed: true}, nil},
		{"the end, deleted", fake{}, one, end, "get 1", store.TicketDone{Create: settled, Closed: true}, nil},
		{"the end, closed by hand", fake{got: done1}, one, end, "get 1", store.TicketDone{Create: settled, Closed: true}, nil},
		{"the end, not closed", fake{got: open1, closeErr: boom}, one, end, "get 1, close 1 x", store.TicketDone{Create: settled}, boom},
		{"the end, not read", fake{getErr: boom}, one, end, "get 1", store.TicketDone{Create: settled}, boom},
		{"firing, not read", fake{getErr: boom}, one, fire, "get 1", store.TicketDone{Create: settled}, boom},
		{"lost, found", fake{found: open2, got: open2}, look, fire, "find m, get 2, comment 2 x", store.TicketDone{ID: "2", Key: "A-2", Create: settled}, nil},
		{"lost, found, the comment fails", fake{found: open2, got: open2, commentErr: boom}, look, fire, "find m, get 2, comment 2 x",
			store.TicketDone{ID: "2", Key: "A-2", Create: settled}, boom},
		{"lost, found in place of an older one", fake{found: open2, got: open2}, lookOne, end, "find m, get 2, close 2 x",
			store.TicketDone{ID: "2", Key: "A-2", Create: settled, Closed: true}, nil},
		{"lost, not found", fake{made: new9}, look, fire, "find m, create c", store.TicketDone{ID: "9", Key: "A-9", Create: settled}, nil},
		{"lost, not found, the end", fake{}, look, end, "find m", store.TicketDone{Create: settled, Closed: true}, nil},
		{"lost, not found, an older one", fake{got: open1}, lookOne, end, "find m, get 1, close 1 x", store.TicketDone{Create: settled, Closed: true}, nil},
		{"the search fails", fake{findErr: boom, made: new9}, look, fire, "find m", store.TicketDone{Create: unsearched}, boom},
		{"the search fails, the end", fake{findErr: boom, got: open1}, lookOne, end, "find m", store.TicketDone{Create: unsearched}, boom},
		{"lost again", fake{createErr: io.ErrUnexpectedEOF}, look, fire, "find m, create c", store.TicketDone{Create: unknown}, io.ErrUnexpectedEOF},
		{"a create without an id", fake{}, notify.TicketSend{}, fire, "create c", store.TicketDone{Create: unknown}, io.ErrUnexpectedEOF},
		{"refused, signed in", fake{createErr: status(400)}, notify.TicketSend{}, fire, "create c, signedin", store.TicketDone{Create: settled}, status(400)},
		{"refused, not signed in", fake{createErr: status(400), signErr: status(401)}, notify.TicketSend{}, fire, "create c, signedin",
			store.TicketDone{Create: settled}, status(401)},
		{"refused, the proof is lost", fake{createErr: status(403), signErr: context.DeadlineExceeded}, notify.TicketSend{}, fire, "create c, signedin",
			store.TicketDone{Create: settled}, context.DeadlineExceeded},
		{"a test", fake{made: new9}, notify.TicketSend{}, test, "signedin, create c, close 9 x", store.TicketDone{ID: "9", Key: "A-9", Create: settled, Closed: true}, nil},
		{"a test, not signed in", fake{signErr: status(403), made: new9}, notify.TicketSend{}, test, "signedin", store.TicketDone{Create: settled}, status(403)},
		{"a test, not closed", fake{made: new9, closeErr: boom}, notify.TicketSend{}, test, "signedin, create c, close 9 x",
			store.TicketDone{ID: "9", Key: "A-9", Create: settled}, boom},
	} {
		api := c.api
		got, err := Run(context.Background(), &api, c.in, c.body)
		if calls := strings.Join(api.calls, ", "); calls != c.calls {
			t.Errorf("%s: calls %q, want %q", c.name, calls, c.calls)
		}
		var hs, want *secrets.HTTPStatus
		same := errors.Is(err, c.err) || errors.As(err, &hs) && errors.As(c.err, &want) && hs.Code == want.Code
		if got != c.want || !same {
			t.Errorf("%s: %+v, %v; want %+v, %v", c.name, got, err, c.want, c.err)
		}
	}
	if m := Mark(strings.Repeat("0123456789abcdef", 4)); m != "pulsus-0123456789abcdef0123456789abcdef" {
		t.Errorf("Mark = %q, want pulsus- and the first 32 digits", m)
	}
}

type refused struct{}

func (refused) Error() string   { return "refused" }
func (refused) Refusal() string { return "host" }

// TestSettled (#757 §3.3): which failures of a create prove that it made no ticket. A create that has less
// than half of the send's time left is not sent.
func TestSettled(t *testing.T) {
	for _, c := range []struct {
		err  error
		want store.CreateState
	}{
		{status(300), store.CreateSettled}, {status(302), store.CreateSettled}, {status(400), store.CreateSettled}, {status(401), store.CreateSettled},
		{status(409), store.CreateSettled}, {status(429), store.CreateSettled}, {status(499), store.CreateSettled},
		{refused{}, store.CreateSettled}, {&net.DNSError{Err: "no such host", Name: "x"}, store.CreateSettled},
		{&net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}, store.CreateSettled},
		{status(408), store.CreateUnknown}, {status(500), store.CreateUnknown}, {status(503), store.CreateUnknown}, {status(200), store.CreateUnknown},
		{context.DeadlineExceeded, store.CreateUnknown}, {context.Canceled, store.CreateUnknown}, {syscall.ECONNRESET, store.CreateUnknown},
		{io.ErrUnexpectedEOF, store.CreateUnknown}, {secrets.ErrBodyTooLarge, store.CreateUnknown}, {errors.New("other"), store.CreateUnknown},
	} {
		got, err := Run(context.Background(), &fake{createErr: c.err}, notify.TicketSend{}, Body{Mark: "m", News: true, Create: []byte("c")})
		if got.Create != c.want || err == nil {
			t.Errorf("%v: state %v (%v), want %v", c.err, got.Create, err, c.want)
		}
	}
	// 100 ms for the send, of which the search takes 70.
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	slow := &slowFind{fake: fake{made: Ticket{ID: "9"}}}
	got, err := Run(ctx, slow, notify.TicketSend{Search: true}, Body{Mark: "m", News: true, Create: []byte("c")})
	if !errors.Is(err, context.DeadlineExceeded) || got != (store.TicketDone{Create: store.CreateSettled}) || strings.Join(slow.calls, ", ") != "find m" {
		t.Errorf("a late create: %+v, %v after %v; want a deadline, settled, and no create", got, err, slow.calls)
	}
}

type slowFind struct{ fake }

func (s *slowFind) Find(ctx context.Context, mark string) (*Ticket, error) {
	time.Sleep(70 * time.Millisecond)
	return s.fake.Find(ctx, mark)
}
