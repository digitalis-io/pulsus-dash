package gateway

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// imports implements the routes about imported boards (#888, SRF-025) over Deps.BoardImports; the create and
// the save of one are the board routes with an import member. Their bodies' shapes are checked by boardBody.
type imports struct{ b boards }

// Message keys of a refused import.
const (
	importKeyInvalid       = "imports.key.invalid"
	importKeyOther         = "imports.key.other"
	importKeysInvalid      = "imports.keys.invalid"
	importHashInvalid      = "imports.hash.invalid"
	importNameInvalid      = "imports.name.invalid"
	importConverterInvalid = "imports.converter.invalid"
	importReportInvalid    = "imports.report.invalid"
	importReportTooLarge   = "imports.report.tooLarge"
)

// importReportDepth bounds the nesting of a report.
const importReportDepth = 32

// errNoImports is returned for an import without an import service.
var errNoImports = errors.New("no import service")

func (i *imports) available() bool { return i.b.deps.BoardImports != nil && !i.b.deps.Org.IsZero() }

func (e errResponse) VisitGetBoardImportResponse(w http.ResponseWriter) error     { return e.write(w) }
func (e errResponse) VisitLookupBoardImportsResponse(w http.ResponseWriter) error { return e.write(w) }

// invalidFields is the 400 of refused members.
func invalidFields(fields []spec.FieldError) *errResponse {
	if len(fields) == 0 {
		return nil
	}
	return &errResponse{status: http.StatusBadRequest, body: api.ErrorEnvelope{Error: api.ErrorBody{Code: api.Invalid, Message: msgInvalidRequest, Fields: apiFields(fields)}}}
}

// storable reports whether s is text PostgreSQL takes, of least to most characters.
func storable(s string, least, most int) bool {
	n := utf8.RuneCountInString(s)
	return utf8.ValidString(s) && !containsNUL(s) && n >= least && n <= most
}

// reportFault is the message key of a report that can't be stored, "" for one that can: an object of at most
// core.ImportReportMax bytes, not deeper than importReportDepth, whose strings hold no U+0000 and whose
// numbers are finite. Nothing else about it is checked.
func reportFault(raw json.RawMessage) string {
	raw = bytes.TrimSpace(raw)
	if len(raw) > core.ImportReportMax {
		return importReportTooLarge
	}
	if len(raw) == 0 || raw[0] != '{' {
		return importReportInvalid
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	for depth := 0; ; {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return importReportInvalid
		}
		switch v := tok.(type) {
		case json.Delim:
			if v == '{' || v == '[' {
				depth++
			} else {
				depth--
			}
			if depth > importReportDepth {
				return importReportInvalid
			}
		case string:
			if containsNUL(v) {
				return importReportInvalid
			}
		case json.Number:
			if _, err := v.Float64(); err != nil {
				return importReportInvalid
			}
		}
	}
	return ""
}

// importFaults is the 400 of a record that can't be kept, with every fault at its pointer; nil for one that
// can, or for none.
func importFaults(i *api.BoardImport) *errResponse {
	if i == nil {
		return nil
	}
	var out []spec.FieldError
	add := func(ok bool, member, key string) {
		if !ok {
			out = append(out, spec.FieldError{Pointer: "/import/" + member, MessageKey: key})
		}
	}
	add(storable(i.Key, 1, core.ImportKeyMax), "key", importKeyInvalid)
	hash, err := hex.DecodeString(i.Hash)
	add(err == nil && len(hash) == 32 && strings.ToLower(i.Hash) == i.Hash, "hash", importHashInvalid)
	add(storable(i.Name, 0, core.ImportNameMax), "name", importNameInvalid)
	add(i.Converter >= 1, "converter", importConverterInvalid)
	if key := reportFault(i.Report); key != "" {
		add(false, "report", key)
	}
	return invalidFields(out)
}

// createImport is a create's import as a replace's, nil for none.
func createImport(i *api.BoardImportCreate) *api.BoardImport {
	if i == nil {
		return nil
	}
	return &api.BoardImport{Key: i.Key, Hash: i.Hash, Name: i.Name, Converter: i.Converter, Report: i.Report}
}

func createImportFaults(i *api.BoardImportCreate) *errResponse { return importFaults(createImport(i)) }

// coreImport is a record that importFaults took.
func coreImport(i api.BoardImport) core.BoardImport {
	out := core.BoardImport{Key: i.Key, Name: i.Name, Converter: int64(i.Converter), Report: textReport(i.Report)}
	_, _ = hex.Decode(out.Hash[:], []byte(i.Hash))
	return out
}

// textReport is a report that reportFault took, with U+FFFD for a lone surrogate. Its numbers stay as they were
// written, and <, > and & aren't escaped, so that it isn't longer than what was checked.
func textReport(raw json.RawMessage) []byte {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return raw
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return raw
	}
	return bytes.TrimSpace(out.Bytes())
}

// importIn creates a board with its record.
func (b *boards) importIn(ctx context.Context, req *api.CreateBoardJSONRequestBody, uid string) (core.Board, error) {
	if b.deps.BoardImports == nil {
		return core.Board{}, errNoImports
	}
	folder := core.RootFolder
	if req.Folder != nil {
		folder = *req.Folder
	}
	if !uidPattern.MatchString(folder) {
		return core.Board{}, &core.FolderError{Pointer: "/folder", Key: core.BoardFolderUnknown}
	}
	rec := coreImport(*createImport(req.Import))
	rec.Again, rec.UID = confirmed(req.Import.Again), uid
	return b.deps.BoardImports.ImportBoard(ctx, rcFrom(ctx), req.Spec, folder, rec)
}

// saveAs saves a board; as the replace of an import when the request has a record.
func (b *boards) saveAs(ctx context.Context, uid string, ifMatch int64, req *api.UpdateBoardJSONRequestBody, message string) (core.SaveResult, error) {
	switch {
	case req.Import == nil:
		return b.deps.Boards.SaveBoard(ctx, rcFrom(ctx), uid, ifMatch, req.Spec, message)
	case b.deps.BoardImports == nil:
		return core.SaveResult{}, errNoImports
	}
	return b.deps.BoardImports.ReplaceImport(ctx, rcFrom(ctx), uid, ifMatch, req.Spec, message, coreImport(*req.Import))
}

// GetBoardImport answers GET /boards/{uid}/import: a board without a record is answered as an unknown one.
func (i *imports) GetBoardImport(ctx context.Context, req api.GetBoardImportRequestObject) (api.GetBoardImportResponseObject, error) {
	if !i.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errNotFound, nil
	}
	r, err := i.b.deps.BoardImports.ImportReport(ctx, rcFrom(ctx), req.Uid)
	if err != nil {
		return i.b.fail(ctx, "import_report", err, nil), nil
	}
	return api.GetBoardImport200JSONResponse{Version: r.Version, Name: r.Name, Converter: r.Converter, CreatedAt: r.CreatedAt, Report: r.Report}, nil
}

// LookupBoardImports answers POST /board-imports/lookup.
func (i *imports) LookupBoardImports(ctx context.Context, req api.LookupBoardImportsRequestObject) (api.LookupBoardImportsResponseObject, error) {
	if !i.available() {
		return errUnavailable, nil
	}
	keys := req.Body.Keys
	if len(keys) < 1 || len(keys) > core.ImportKeysMax {
		return *invalidFields([]spec.FieldError{{Pointer: "/keys", MessageKey: importKeysInvalid}}), nil
	}
	var bad []spec.FieldError
	for n, k := range keys {
		if !storable(k, 1, core.ImportKeyMax) {
			bad = append(bad, spec.FieldError{Pointer: "/keys/" + strconv.Itoa(n), MessageKey: importKeyInvalid})
		}
	}
	if e := invalidFields(bad); e != nil {
		return *e, nil
	}
	found, err := i.b.deps.BoardImports.LookupImports(ctx, rcFrom(ctx), keys)
	if err != nil {
		return i.b.fail(ctx, "import_lookup", err, nil), nil
	}
	out := make([]api.ImportedBoard, 0, len(found))
	for _, b := range found {
		out = append(out, api.ImportedBoard{Key: b.Key, Hash: hex.EncodeToString(b.Hash), Converter: b.Converter, Uid: b.UID, Title: b.Title,
			Folder: b.Folder, Etag: strconv.FormatInt(b.ETag, 10), Edited: b.Edited})
	}
	return api.LookupBoardImports200JSONResponse{Items: out}, nil
}
