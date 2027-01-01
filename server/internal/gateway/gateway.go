// Package gateway is the HTTP edge of the BFF (T06-001): the chi router generated from
// api/openapi.yaml, the error envelope (T06 §5.2), common headers, request IDs, the access log and
// panic recovery.
package gateway

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"runtime/debug"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// Probe is the readiness view of Postgres; *store.Db implements it.
type Probe interface {
	Ping(ctx context.Context) error
	SchemaVersion(ctx context.Context) (int64, error)
}

// Deps are the gateway's dependencies.
type Deps struct {
	Logger       *slog.Logger
	Probe        Probe
	SchemaLatest int64
	// Assets is the verified client build; nil serves the API only.
	Assets *static.Set
	Build  core.BuildInfo
	// Bootstrap reads the organisation and its tenant bindings (store.Db.BootstrapView).
	Bootstrap func(ctx context.Context) (core.BootstrapView, error)
	// Now is the csp-report rate limiter's clock; nil means time.Now.
	Now func() time.Time
	// CSPReadTimeout is the csp-report body deadline; 0 means 5 s.
	CSPReadTimeout time.Duration
	// PulsusDB is the only PulsusDB client (T06-005); nil answers every data route 503
	// datasource_config.
	PulsusDB *pulsusdb.Client
	// Types are the metric types the PromQL planner reads (plan #112 §4.5); nil with a PulsusDB
	// client is the per-binding cache over its metadata route.
	Types promplan.TypesSource
	// Boards is the boards service; nil (or a zero Org) answers every board route with 503.
	Boards core.Boards
	// BoardQueries reads the PromQL texts of the organisation's shared boards (boards.Service.SharedPromQueries), by which
	// GET prom/start orders its lists (T07-036); nil: it answers without them, and says so.
	BoardQueries func(ctx context.Context, org core.OrgID) ([]core.BoardQuery, error)
	// BoardLogQueries reads their LogQL texts (boards.Service.SharedLogQueries), by which a query of everything prefers a label; nil: none.
	BoardLogQueries func(ctx context.Context, org core.OrgID) ([]core.BoardQuery, error)
	// Folders is the folder half of the boards service (#877); nil (or a zero Org) answers every
	// folder route, and a board create into a folder, with 503.
	Folders core.Folders
	// BoardImports is the import half of the boards service (#888); nil (or a zero Org) answers the import
	// routes, and a create or save with an import, with 503.
	BoardImports core.BoardImports
	// BoardHistory is the history half of the boards service (#990); nil (or a zero Org) answers its routes with 503.
	BoardHistory core.BoardHistory
	// SavedQueries is the saved queries service (SRF-083); nil (or a zero Org) answers its routes with 503.
	SavedQueries core.SavedQueries
	// Annotations is the annotations service; nil (or a zero Org) answers every annotation route
	// with 503.
	Annotations core.Annotations
	// AlertRules is the alert rule store; nil (or a zero Org) answers every rule route with 503.
	AlertRules core.AlertRules
	// AlertHistory is the alert state and history read side (#576); nil (or a zero Org) answers
	// every state and history route with 503.
	AlertHistory core.AlertHistory
	// AlertIncidents is the incident API (#695); nil (or a zero Org) answers every incident route
	// with 503.
	AlertIncidents core.AlertIncidents
	// AlertFeed is the live alert feed (#640); nil (or a zero Org) answers its upgrade with 503.
	AlertFeed *feed.Hub
	// AlertOverlays is the board overlay read (#526); nil (or a zero Org) answers it with 503.
	AlertOverlays core.AlertOverlays
	// Redaction is the redaction policy service; nil (or a zero Org) answers every redaction
	// policy route with 503.
	Redaction RedactionPolicies
	// Retention is the retention class service (#641); nil (or a zero Org) answers its routes
	// with 503.
	Retention RetentionPolicies
	// AuditLog reads the audit log (#992); nil (or a zero Org) answers its routes with 503.
	AuditLog core.AuditLog
	// ContactPoints is the contact-point service; nil (or a zero Org) answers every contact-point
	// route with 503.
	ContactPoints core.ContactPoints
	// AlertingStatus reads the alerting status of an organisation (leader.Candidate.Status, T16-039);
	// nil (or a zero Org) answers 503.
	AlertingStatus func(ctx context.Context, org core.OrgID) (core.AlertingStatus, error)
	// Templates is the template preview (#573); nil (or a zero Org) answers the preview with 503.
	Templates TemplatePreviews
	// NotificationTemplates is the template library (#628); nil (or a zero Org) answers its routes
	// with 503.
	NotificationTemplates core.NotificationTemplates
	// RuleSource plans a rule preview's draft as the evaluator's tick does (#528 §3.6); nil with a
	// PulsusDB client is a source over that client and Types.
	RuleSource *pdbsource.Source
	// Policies is the notification policy service (#575); nil (or a zero Org) answers its routes
	// with 503.
	Policies NotificationPolicies
	// Silences is the silence service (ADR-0098); nil (or a zero Org) answers its routes with 503.
	Silences Silences
	// Incidents is the incident history of the backtest context (#578): incidents.Source in
	// production (#678); nil is backtestinc.Unavailable.
	Incidents core.IncidentSource
	// Authz answers what a caller may do: the check of every route (#60, T06-023), then those of the alert rule,
	// history and overlay routes (T16-036, #530 §3.5); nil is authz.Roles. The push link route (#630) keeps the
	// rule through authz.ReadFilter of it.
	Authz core.Authorizer
	// Auth is sign-in (#60); nil is a server without it, where everyone is the local principal.
	Auth *auth.Service
	// Leavers moves or deletes the Personal boards of disabled users (boards.Service); nil answers those two routes with 503.
	Leavers auth.Leavers
	// Registerer takes dash_permission_denied_total; nil registers nothing.
	Registerer prometheus.Registerer
	// Identify is the principal and the actor of a request; nil is the session's, or the local principal.
	// Only tests set it (authztest.Identify).
	Identify func(*http.Request) (core.Principal, core.Actor)
	// Org is the organisation of every request.
	Org core.OrgID
	// Scope is the data scope of a principal, built once per request into its RequestCtx; nil is
	// D12's: the local principal sees the full tenant. The alert rule and history routes carry it
	// unchanged to their services (tests set a restricted one).
	Scope func(core.Principal) core.DataScope
	// Refused is told of each caller whose role or token isn't enough, as the log is; it must not wait for anything. Nil is nobody.
	Refused func(core.Refusal)
	// AuditPartitions is the audit partition health for /readyz; nil reports unknown.
	AuditPartitions interface{ Check() string }
	// PushKey is the organisation's VAPID public key, 65 bytes (#662: push.PublicKey); nil (or a
	// zero Org) answers its route with 503.
	PushKey func(ctx context.Context, org core.OrgID) ([]byte, error)
	// AlertPreviews is the notification preview (#709); nil (or a zero Org, or no AlertRules)
	// answers its route with 503.
	AlertPreviews core.AlertPreviews
	// HTTP2Limits are the board range scheduler's caps over HTTP/2 or HTTP/3, sent in the
	// bootstrap (config client.http2_*, #554); the zero value sends none.
	HTTP2Limits HTTP2Limits
	// traces are the bounds in time of one trace (T06-031); only tests set them.
	traces traceTimes
	// Stopping ends when the process begins to stop: an export of the audit log, which may take an hour, is cut then (#992). nil never ends.
	Stopping context.Context //nolint:containedctx // the life of the process, not of a call
	// audits are the bounds in time of an export of the audit log; only tests set them.
	audits auditTimes
}

// HTTP2Limits are the client's range requests in flight over a multiplexed connection: in total,
// and of them non-interactive.
type HTTP2Limits struct {
	InFlight    int32
	LowInFlight int32
}

var requestIDPattern = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

// statusClientClosed is the access log's status of a request the client abandoned before any
// header was written.
const statusClientClosed = 499

// New returns the HTTP handler of every route: the generated operations, POST csp-report, the
// PulsusDB data routes (plans #62 and #65, T06-031), the variable values route (#289), the annotations routes (plan #64 Part C), the verified client assets and the document fallback (plan
// #59 §3.4). Every route goes through a guard, which checks its declared access first (guard.go); a route that
// declares none panics here.
func New(d Deps) http.Handler {
	if d.Logger == nil {
		d.Logger = slog.New(slog.DiscardHandler)
	}
	root := chi.NewRouter()
	a := assets{set: d.Assets}
	root.Use(commonHeaders, accessLog(d.Logger), recoverer(d.Logger), readBearer, crossOrigin(d), session(d, a), bodyLimit, requestCtx(d))
	// What no route takes: files of the client, the document, or 404.
	root.NotFound(boardBody(http.HandlerFunc(a.fallback)).ServeHTTP)
	root.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
		WriteError(w, http.StatusMethodNotAllowed, api.Invalid, "method not allowed")
	})
	r := newGuard(root, d, boardBody)
	r.Handle("/assets/*", http.HandlerFunc(a.serveAsset))
	if d.Types == nil && d.PulsusDB != nil {
		d.Types = promplan.NewTypesCache(promplan.MetadataFetch(d.PulsusDB), promplan.CacheOptions{Now: d.Now, Logger: d.Logger})
	}
	if d.RuleSource == nil && d.PulsusDB != nil {
		d.RuleSource = pdbsource.New(pdbsource.Options{PulsusDB: d.PulsusDB, Types: d.Types, Logger: d.Logger})
	}
	q := &dataRoutes{d: d}
	r.Post("/api/dash/v1/query/promql/range", q.serveRange)
	r.Post("/api/dash/v1/query/promql/instant", q.serveInstant)
	r.Post("/api/dash/v1/query/logql/range", q.serveLogsRange)
	r.Post("/api/dash/v1/query/logql/volume", q.serveLogsVolume)
	r.Post("/api/dash/v1/query/traceql/range", q.serveTraceqlRange)
	newAnalysisRoutes(q).mount(r)
	newOneTraceRoutes(q).mount(r)
	r.Post("/api/dash/v1/variables/values", q.serveVariableValues)
	r.Method(http.MethodPost, cspReportPath, newCSPReport(d))
	(&authRoutes{d: d}).mount(r)
	(&userRoutes{d: d, deny: r.deny}).mount(r)
	(&tokenRoutes{userRoutes{d: d, deny: r.deny}}).mount(r)
	(&annotationRoutes{d: d}).mount(r)
	(&ruleRoutes{d: d}).mount(r)
	hr := &historyRoutes{d: d}
	hr.mount(r)
	(&ackRoutes{h: hr}).mount(r)
	(&incidentRoutes{d: d, h: hr}).mount(r)
	(&silenceRoutes{d: d, h: hr}).mount(r)
	(&feedRoutes{d: d}).mount(r)
	(&overlayRoutes{d: d}).mount(r)
	preview := &previewRoutes{q: q, src: d.RuleSource, h: hr}
	preview.mount(r)
	newBacktestRoutes(preview).mount(r)
	(&redactionRoutes{d: d}).mount(r)
	(&contactRoutes{d: d}).mount(r)
	(&statusRoutes{d: d}).mount(r)
	(&templateRoutes{d: d}).mount(r)
	(&alertPreviewRoutes{d: d}).mount(r)
	(&libraryRoutes{d: d}).mount(r)
	(&policyRoutes{d: d}).mount(r)
	(&retentionRoutes{d: d, closed: r.log}).mount(r)
	(&auditRoutes{d: d}).mount(r)
	(&pushKeyRoutes{d: d}).mount(r)
	badRequest := func(w http.ResponseWriter, _ *http.Request, err error) {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			WriteError(w, http.StatusRequestEntityTooLarge, api.Invalid, "request body too large")
			return
		}
		if e := paramError(err); e != nil { // a query parameter the generated wrapper could not bind
			writeReqError(w, e)
			return
		}
		WriteError(w, http.StatusBadRequest, api.Invalid, "bad request")
	}
	strict := api.NewStrictHandlerWithOptions(&routes{health: health{deps: d}, meta: meta{deps: d}, boards: boards{deps: d}, folders: folders{boards{deps: d}}, imports: imports{boards{deps: d}}, boardHistory: boardHistory{boards{deps: d}}, prom: prom{deps: d}, logs: logs{deps: d}, traces: traces{deps: d}, datasource: datasource{deps: d}, savedQueries: savedQueries{boards{deps: d}}}, []api.StrictMiddlewareFunc{r.noteDenied}, api.StrictHTTPServerOptions{
		RequestErrorHandlerFunc: badRequest,
		ResponseErrorHandlerFunc: func(w http.ResponseWriter, r *http.Request, err error) {
			d.Logger.ErrorContext(r.Context(), "response error", "error", err.Error())
			WriteError(w, http.StatusInternalServerError, api.Internal, "internal error")
		},
	})
	return api.HandlerWithOptions(strict, api.ChiServerOptions{BaseRouter: r, ErrorHandlerFunc: badRequest})
}

// routes implements every generated operation: the probes, the meta routes, the boards, their folders and imports, the saved queries, the
// PulsusDB completion routes (PromQL and LogQL, and the attributes of traces) and the data-source check.
type routes struct {
	health
	meta
	boards
	folders
	imports
	boardHistory
	prom
	logs
	traces
	datasource
	savedQueries
}

// WriteError writes the error envelope {"error":{"code":…,"message":…}} (T06 §5.2).
func WriteError(w http.ResponseWriter, status int, code api.ErrorCode, message string) {
	WriteErrorBody(w, status, api.ErrorBody{Code: code, Message: message})
}

// commonHeaders sets the headers every gateway response carries, and the request ID.
func commonHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Request-Id")
		if !requestIDPattern.MatchString(id) {
			id = newRequestID()
		}
		h := w.Header()
		h.Set("Content-Type", "application/json")
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Request-Id", id)
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestIDKey{}, id)))
	})
}

type requestIDKey struct{}

// cspReportPath is the hand-written csp-report route.
const cspReportPath = "/api/dash/v1/csp-report"

// maxRequestBody bounds every POST, PUT and PATCH body (T06-021); the csp-report route and the rule
// import have their own limits.
const maxRequestBody = 2 << 20

// bodyLimit caps POST, PUT and PATCH bodies at maxRequestBody; reading past it fails with
// *http.MaxBytesError, which the request error handler answers with 413. The csp-report route and
// the rule import (16 MiB, #682, T06-021) apply their own limits.
func bodyLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if (r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch) && r.URL.Path != cspReportPath && r.URL.Path != importRoute {
			r.Body = http.MaxBytesReader(w, r.Body, maxRequestBody)
		}
		next.ServeHTTP(w, r)
	})
}

func newRequestID() string {
	u, err := uuid.NewV7()
	if err != nil {
		// crypto/rand does not fail on supported platforms; keep the header well-formed anyway.
		return uuid.Nil.String()
	}
	return u.String()
}

// statusWriter records the status code for the access log.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (s *statusWriter) WriteHeader(code int) {
	if s.status == 0 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

// Unwrap lets http.ResponseController reach the connection (the csp-report read deadline).
func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

func (s *statusWriter) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

// accessLog writes one msg=http record per request: method, route (the chi pattern, never the
// raw path or query), status, duration_ms and request_id. A request whose client went away
// before a header was written is logged with status 499. One with an access token that is known has its token_id.
func accessLog(log *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			sw := &statusWriter{ResponseWriter: w}
			n := &noted{}
			r = r.WithContext(context.WithValue(r.Context(), notedKey{}, n))
			next.ServeHTTP(sw, r)
			route := "unmatched"
			if rc := chi.RouteContext(r.Context()); rc != nil && rc.RoutePattern() != "" {
				route = rc.RoutePattern()
			}
			id, _ := r.Context().Value(requestIDKey{}).(string)
			status := sw.status
			if status == 0 && r.Context().Err() != nil {
				status = statusClientClosed
			}
			kv := []any{"method", r.Method, "route", route, "status", status, "duration_ms", time.Since(start).Milliseconds(), "request_id", id}
			if n.token != "" {
				kv = append(kv, "token_id", n.token)
			}
			log.InfoContext(r.Context(), "http", kv...)
		})
	}
}

// recoverer turns a handler panic into a 500 envelope and logs the stack at error level.
func recoverer(log *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				v := recover()
				if v == nil {
					return
				}
				if err, ok := v.(error); ok && errors.Is(err, http.ErrAbortHandler) {
					panic(v)
				}
				log.ErrorContext(r.Context(), "panic", "panic", v, "stack", string(debug.Stack()))
				WriteError(w, http.StatusInternalServerError, api.Internal, "internal error")
			}()
			next.ServeHTTP(w, r)
		})
	}
}
