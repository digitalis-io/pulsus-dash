package gateway

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The export of the audit log (#992, ENT-018): the entries that a filter leaves as a file, a table or lines of JSON, written page by page as they are read.

const exportRetryAfter = 10 * time.Second

// auditTimes are the bounds of an export: the whole of it, and taking a piece of it.
type auditTimes struct{ whole, piece time.Duration }

func (t auditTimes) orDefault() auditTimes {
	if t.whole == 0 {
		t.whole = time.Hour
	}
	if t.piece == 0 {
		t.piece = 30 * time.Second
	}
	return t
}

// auditForm is a form of the file. head is its first line, entry one entry, and end the last line; each goes into the buffer.
type auditForm struct {
	contentType, file string
	head              func(b *bytes.Buffer) error
	entry             func(b *bytes.Buffer, e api.AuditEntry) error
	end               func(b *bytes.Buffer, entries int) error
}

var auditForms = map[string]auditForm{
	"csv": {"text/csv; charset=utf-8", "audit-log.csv",
		func(b *bytes.Buffer) error { return csvRow(b, auditColumns) },
		func(b *bytes.Buffer, e api.AuditEntry) error { return csvRow(b, auditCells(e)) },
		func(b *bytes.Buffer, entries int) error {
			last := make([]string, len(auditColumns))
			last[0], last[1] = "end", strconv.Itoa(entries)
			return csvRow(b, last)
		}},
	"jsonl": {"application/x-ndjson", "audit-log.jsonl",
		func(*bytes.Buffer) error { return nil },
		func(b *bytes.Buffer, e api.AuditEntry) error { return json.NewEncoder(b).Encode(e) },
		func(b *bytes.Buffer, entries int) error {
			return json.NewEncoder(b).Encode(api.AuditExportEnd{End: true, Entries: int64(entries)})
		}},
}

var auditColumns = []string{"id", "time", "actor_kind", "actor_id", "actor", "token_id", "token", "address", "action", "change", "resource_kind", "resource_id", "subject", "resource", "owner", "version", "request_id", "diff"}

func auditCells(e api.AuditEntry) []string {
	out := []string{e.Id, e.At.Format(time.RFC3339Nano), string(e.Actor.Kind), idText(e.Actor.Id), e.Actor.Name, "", "", orEmpty(e.Address), e.Action, string(e.Change), e.Resource.Kind, e.Resource.Id, idText(e.Resource.Subject),
		orEmpty(e.Resource.Name), "", "", orEmpty(e.RequestId), ""}
	if o := e.Resource.Owner; o != nil {
		out[14] = o.Name
	}
	if e.Token != nil {
		out[5], out[6] = e.Token.Id.String(), orEmpty(e.Token.Name)
	}
	if e.Version != nil {
		out[15] = strconv.FormatInt(*e.Version, 10)
	}
	if e.Diff != nil {
		out[17] = string(*e.Diff)
	}
	return out
}

func orEmpty[T any](p *T) (v T) {
	if p != nil {
		v = *p
	}
	return v
}

func idText(id *uuid.UUID) string {
	if id == nil {
		return ""
	}
	return id.String()
}

// formulaInside is where a formula begins inside a cell for a spreadsheet that splits at semicolons or tabs, as in many countries: it knows our quotes at the beginning of a line only, so it ends a cell at a
// line break too, and it drops quotes at the beginning of a cell.
var formulaInside = regexp.MustCompile(`([;\t\r\n])("*[=+\-@])`)

// csvRow writes a line of the table. What a spreadsheet would take for a formula gets a ' in front, at the beginning of a cell and inside it: names and ids are what somebody typed.
func csvRow(b *bytes.Buffer, cells []string) error {
	safe := make([]string, len(cells))
	for i, c := range cells {
		c = formulaInside.ReplaceAllString(c, "$1'$2")
		if safe[i] = c; c != "" && strings.ContainsRune("=+-@\t\r", rune(c[0])) {
			safe[i] = "'" + c
		}
	}
	w := csv.NewWriter(b)
	if err := w.Write(safe); err != nil {
		return err
	}
	w.Flush()
	return w.Error()
}

// auditExportQuery is the filter and the form that an export asks for.
func auditExportQuery(q url.Values) (core.AuditFilter, string, *reqError) {
	format, _, ok := single(q, "format")
	if _, known := auditForms[format]; !ok || !known {
		return core.AuditFilter{}, "", fieldError("/format", "audit.format.invalid", msgInvalidRequest)
	}
	if q.Has("limit") { // or somebody takes a part for the whole, or the whole for a part
		return core.AuditFilter{}, "", fieldError("/limit", "audit.limit.invalid", msgInvalidRequest)
	}
	f, _, e := auditQuery(q)
	return f, format, e
}

func (a *auditRoutes) export(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	// A GET, which the check for writes lets pass, but it leaves an entry and takes the only place. As there, "none" may: the address was typed, or kept as a bookmark.
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.Forbidden, Message: "the request comes from another site", Hint: hint("reason", "cross_origin")})
		return
	}
	f, format, e := auditExportQuery(r.URL.Query())
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.exporting.CompareAndSwap(false, true) {
		writeReqError(w, tokenRefusal(http.StatusTooManyRequests, api.Unavailable, "another export of the audit log is running", "audit.export.busy", exportRetryAfter))
		return
	}
	defer a.exporting.Store(false)
	times := a.d.audits.orDefault()
	ctx, cancel := context.WithTimeout(r.Context(), times.whole)
	defer cancel()
	stopping := a.d.Stopping
	if stopping == nil {
		stopping = context.Background()
	}
	defer context.AfterFunc(stopping, cancel)()
	next, err := a.d.AuditLog.AuditExport(ctx, rcFrom(ctx), f, format)
	if err != nil {
		a.fail(ctx, w, "export", err)
		return
	}
	// The first page is read before the answer begins: until then a status can say what is wrong.
	page, more, err := next(ctx)
	if err != nil {
		a.fail(ctx, w, "export", err)
		return
	}
	// Before each page that follows: an export may take an hour, in which a token is revoked or a role taken away. When nobody can say, it ends too.
	still := stillMay(a.d, r, "GET "+auditRoute+"/export")
	checked := func(ctx context.Context) ([]core.AuditView, bool, error) {
		if e := still(ctx); e != nil {
			return nil, false, fmt.Errorf("gateway: the caller may not go on: %d %s", e.status, e.body.Message)
		}
		return next(ctx)
	}
	form := auditForms[format]
	w.Header().Set("Content-Disposition", `attachment; filename="`+form.file+`"`)
	out := newZipped(ctx, w, r, form.contentType, times.piece)
	defer out.endWith(stopping, cancel)()
	if err := form.write(ctx, out, page, more, checked); err != nil {
		reason := "failed"
		switch {
		case stopping.Err() != nil:
			reason = "server_stopping"
		case errors.Is(err, os.ErrDeadlineExceeded): // asked first, as a write past its time ends the context of the request too
			reason = "stopped_reading"
		case r.Context().Err() != nil: // whoever asked went away
			reason = ""
		}
		if reason != "" {
			a.d.Logger.WarnContext(ctx, "audit_export_cut", "reason", reason, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		cutOff(w, r)
	}
}

// cutOff ends the connection in the middle of an answer, so that nobody takes it for a whole one. To HTTP/1.0, which some proxies speak to the server, the end of the connection is the end of the
// answer: there it is reset, which is an error.
func cutOff(w http.ResponseWriter, r *http.Request) {
	if !r.ProtoAtLeast(1, 1) {
		if c, _, err := http.NewResponseController(w).Hijack(); err == nil {
			if t, ok := c.(*net.TCPConn); ok {
				_ = t.SetLinger(0)
			}
			_ = c.Close()
		}
	}
	panic(http.ErrAbortHandler)
}

// write writes the file: each entry by itself, and each page at once.
func (form auditForm) write(ctx context.Context, out *zipped, page []core.AuditView, more bool, next core.AuditPages) error {
	var b bytes.Buffer
	part := func(err error) error {
		if err == nil {
			err = out.part(b.Bytes())
		}
		b.Reset()
		return err
	}
	if err := part(form.head(&b)); err != nil {
		return err
	}
	entries := 0
	for {
		for i, v := range page {
			if err := part(form.entry(&b, toAPIAudit(v))); err != nil {
				return err
			}
			page[i] = core.AuditView{} // its diff may be large
		}
		if entries += len(page); !more {
			break
		}
		if err := out.flush(); err != nil {
			return err
		}
		var err error
		if page, more, err = next(ctx); err != nil {
			return err
		}
	}
	if err := part(form.end(&b, entries)); err != nil {
		return err
	}
	return out.close()
}
