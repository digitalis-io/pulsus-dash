package gateway

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The rule import route (#682 §3.5, ALR-103, T11-020): POST …/alerting/rules/import with a YAML
// body of part A's documents, a dry run or a commit with the dry run's digest. Its body has its
// own 16 MiB limit (T06-021; bodyLimit's 2 MiB does not apply). Hand-written and described in
// api/openapi.yaml (importAlertRules), excluded from the generated server.

const (
	importRoute       = rulesRoute + "/import"
	msgImportChanged  = "the import changed since its dry run; preview it again"
	msgImportRefused  = "the import has refused documents"
	msgImportTooMany  = "the import has too many documents"
	msgImportSyntax   = "the import is not YAML"
	msgImportTooLarge = "the import is too large"
	msgImportType     = "the import body must be application/yaml"
)

// importDigestPattern is a dry run's digest.
var importDigestPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// The JSON images of AlertRuleImportReport and its items (#682 §3.5): empty members are omitted.
type (
	importFieldJSON struct {
		Pointer    string `json:"pointer"`
		MessageKey string `json:"message_key"`
	}
	importForbiddenJSON struct {
		Permission string `json:"permission"`
		OwnerTeam  string `json:"ownerTeam,omitempty"`
		Board      string `json:"board,omitempty"`
		Pointer    string `json:"pointer,omitempty"`
	}
	importLinkJSON struct {
		Board string `json:"board"`
		Panel string `json:"panel"`
	}
	importItemJSON struct {
		Index        int                  `json:"index"`
		Line         int                  `json:"line"`
		UID          string               `json:"uid,omitempty"`
		Title        string               `json:"title,omitempty"`
		Action       string               `json:"action"`
		Reason       string               `json:"reason,omitempty"`
		Errors       []importFieldJSON    `json:"errors,omitempty"`
		Forbidden    *importForbiddenJSON `json:"forbidden,omitempty"`
		BoardMissing []importLinkJSON     `json:"boardMissing,omitempty"`
		Version      int64                `json:"version,omitempty"`
	}
	importCountsJSON struct {
		Create    int `json:"create"`
		Update    int `json:"update"`
		Unchanged int `json:"unchanged"`
		Restore   int `json:"restore"`
		Refused   int `json:"refused"`
	}
	importReportJSON struct {
		DryRun      bool             `json:"dryRun"`
		Committable bool             `json:"committable"`
		Digest      string           `json:"digest"`
		Counts      importCountsJSON `json:"counts"`
		Items       []importItemJSON `json:"items"`
	}
	importRefusedJSON struct {
		Error  api.ErrorBody    `json:"error"`
		Report importReportJSON `json:"report"`
	}
)

func toImportReportJSON(rep core.RuleImportReport) importReportJSON {
	out := importReportJSON{DryRun: rep.DryRun, Committable: rep.Committable, Digest: rep.Digest,
		Items: make([]importItemJSON, 0, len(rep.Items))}
	for _, it := range rep.Items {
		j := importItemJSON{Index: it.Index, Line: it.Line, UID: it.UID, Title: it.Title, Action: string(it.Action),
			Reason: string(it.Reason), Version: it.Version}
		for _, e := range it.Errors {
			j.Errors = append(j.Errors, importFieldJSON{Pointer: e.Pointer, MessageKey: e.Key})
		}
		if f := it.Forbidden; f != nil {
			j.Forbidden = &importForbiddenJSON{Permission: string(f.Permission), OwnerTeam: f.OwnerTeam, Board: f.Board, Pointer: f.Pointer}
		}
		for _, l := range it.BoardMissing {
			j.BoardMissing = append(j.BoardMissing, importLinkJSON{Board: l.Board, Panel: l.Panel})
		}
		switch it.Action {
		case core.ImportCreate:
			out.Counts.Create++
		case core.ImportUpdate:
			out.Counts.Update++
		case core.ImportUnchanged:
			out.Counts.Unchanged++
		case core.ImportRestore:
			out.Counts.Restore++
		case core.ImportRefused:
			out.Counts.Refused++
		}
		out.Items = append(out.Items, j)
	}
	return out
}

// importParams reads the query (#682 §3.5): dryRun exactly true or false, then digest (required
// for a commit; when sent, one sha256:<64 hex>, also with a dry run).
func importParams(r *http.Request) (core.RuleImportRequest, *reqError) {
	q := r.URL.Query()
	var req core.RuleImportRequest
	switch dr := q["dryRun"]; {
	case len(dr) == 1 && dr[0] == "true":
		req.DryRun = true
	case len(dr) == 1 && dr[0] == "false":
	default:
		return req, fieldError("/dryRun", "rules.dryRun.invalid", msgInvalidRequest)
	}
	d, has := q["digest"]
	switch {
	case has && (len(d) != 1 || !importDigestPattern.MatchString(d[0])):
		return req, fieldError("/digest", "rules.digest.invalid", msgInvalidRequest)
	case has && !req.DryRun:
		req.Digest = d[0]
	case !has && !req.DryRun:
		return req, fieldError("/digest", "rules.digest.required", msgInvalidRequest)
	}
	return req, nil
}

// yamlBody reports a Content-Type of application/yaml (parameters allowed).
func yamlBody(r *http.Request) bool {
	t, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return err == nil && t == "application/yaml"
}

// importRules serves POST …/alerting/rules/import (#682 §3.5): 415 unless the body is
// application/yaml, 400 for the query, 413 past 16 MiB, then the service's report (200) or its
// refusal: 400 import.yaml.syntax with the document and line, 422 too_broad import.tooMany with
// the count, 409 importChanged, 422 import.refused with the report; others as the rule routes.
func (a *ruleRoutes) importRules(w http.ResponseWriter, r *http.Request) {
	if !yamlBody(r) {
		WriteError(w, http.StatusUnsupportedMediaType, api.Invalid, msgImportType)
		return
	}
	req, e := importParams(r)
	if e != nil {
		writeReqError(w, e)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, core.MaxImportBytes))
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		WriteErrorBody(w, http.StatusRequestEntityTooLarge, api.ErrorBody{Code: api.Invalid, Message: msgImportTooLarge,
			Hint: hint("reason", "import.tooLarge", "maxBytes", core.MaxImportBytes)})
		return
	case err != nil:
		WriteError(w, http.StatusBadRequest, api.Invalid, "bad request")
		return
	}
	if !a.available(w) {
		return
	}
	rep, err := a.d.AlertRules.ImportRules(r.Context(), ruleRC(r.Context()), body, req)
	var se *core.ImportSyntaxError
	var tm *core.ImportTooManyError
	var re *core.ImportRefusedError
	switch {
	case err == nil:
		writeJSON(w, http.StatusOK, toImportReportJSON(rep))
	case errors.As(err, &se):
		WriteErrorBody(w, http.StatusBadRequest, api.ErrorBody{Code: api.Invalid, Message: msgImportSyntax,
			Hint: hint("reason", "import.yaml.syntax", "document", se.Document, "line", se.Line)})
	case errors.As(err, &tm):
		WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.TooBroad, Message: msgImportTooMany,
			Hint: hint("reason", "import.tooMany", "count", tm.Count, "max", core.MaxImportDocs)})
	case errors.Is(err, core.ErrImportChanged):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: msgImportChanged, Hint: hint("reason", "importChanged")})
	case errors.As(err, &re):
		writeJSON(w, http.StatusUnprocessableEntity, importRefusedJSON{
			Error:  api.ErrorBody{Code: api.Invalid, Message: msgImportRefused, Hint: hint("reason", "import.refused")},
			Report: toImportReportJSON(re.Report)})
	default:
		a.fail(r.Context(), w, "import", err, nil)
	}
}
