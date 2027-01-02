package auditlog

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/otlplogs"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

// unit:audit-copy-fault (ENT-019): each error that the cursor can keep has a word of ours, by the sender itself, and what nobody knows is of this side.
func TestAuditCopyFaults(t *testing.T) {
	var now atomic.Pointer[pulsusfake.LogsAnswer]
	srv := httptest.NewServer(&pulsusfake.Logs{Answer: func(int, []pulsusfake.LogLine) pulsusfake.LogsAnswer { return *now.Load() }})
	defer srv.Close()
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	page := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<p>hello")) }))
	defer page.Close()
	cut := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", "99")
		_, _ = w.Write([]byte("x"))
	}))
	defer cut.Close()
	strange := httptest.NewTLSServer(http.NotFoundHandler())
	strange.Config.ErrorLog = log.New(io.Discard, "", 0)
	defer strange.Close()
	broken := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) }))
	defer broken.Close()
	send := func(url string, answer pulsusfake.LogsAnswer) error {
		t.Helper()
		now.Store(&answer)
		s, err := otlplogs.New(otlplogs.Options{URL: url, Service: "made-up"})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer cancel()
		if err = s.Send(ctx, []otlplogs.Record{{At: time.Now(), Body: "a"}}); err == nil {
			t.Fatalf("%+v was taken", answer)
		}
		return err
	}
	var a pulsusfake.LogsAnswer
	of := func(status int) error { return send(srv.URL, pulsusfake.LogsAnswer{Status: status}) }
	for want, errs := range map[core.AuditCopyFault][]error{
		core.AuditCopyAway:        {send(gone.URL, a), send(cut.URL, a), send(broken.URL, a), send("http://made-up.invalid", a)},
		core.AuditCopyCertificate: {send(strange.URL, a)},
		core.AuditCopySlow:        {send(srv.URL, pulsusfake.LogsAnswer{Hang: true})},
		core.AuditCopyBusy:        {of(408), of(429), of(500), of(503)},
		core.AuditCopyDenied:      {of(401), of(403)},
		core.AuditCopyAddress:     {of(307), of(404), of(405), of(415), send(page.URL, a)},
		core.AuditCopyRefused:     {of(400), of(413), of(422), send(srv.URL, pulsusfake.LogsAnswer{Rejected: 1})},
		core.AuditCopyMask:        {errCopyMask(time.UnixMicro(1798362000123456))},
		core.AuditCopyOther:       {errors.New("store: audit copy: ERROR: made up (SQLSTATE 57014)"), fmt.Errorf("auditlog: %w", core.ErrAuditSlow)},
	} {
		for _, err := range errs {
			if got := core.AuditCopyFaultOf(err.Error()); got != want {
				t.Errorf("%q is %q, want %q", err, got, want)
			}
		}
	}
	if got := core.AuditCopyEntryOf(errCopyMask(time.UnixMicro(1798362000123456)).Error()); got.UnixMicro() != 1798362000123456 || !core.AuditCopyEntryOf("the source answers 1798362000123456").IsZero() {
		t.Errorf("the entry is of %v", got)
	}
	if got := core.AuditCopyFaultOf(""); got != "" {
		t.Errorf("without an error it is %q", got)
	}
}
