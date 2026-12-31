package gateway

import (
	"context"
	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

// traces implements GET /api/dash/v1/traces/{tags,tag/{tag}/values} (T06-031) as strict handlers. They share completion
// with the PromQL and LogQL routes: the checks and the guard before resolution, the 10 s deadline, and the 429 or default
// error response.
type traces struct{ deps Deps }

// GetTraceTags is GET /api/dash/v1/traces/tags.
func (t *traces) GetTraceTags(ctx context.Context, req api.GetTraceTagsRequestObject) (api.GetTraceTagsResponseObject, error) {
	pr := req.Params
	scope := ""
	var se *reqError
	if pr.Scope != nil {
		scope = traceplan.SourceScope(string(*pr.Scope))
		if !pr.Scope.Valid() {
			se = fieldError("/scope", "field.range", "scope must be resource, span, event or scope")
		}
	}
	body, e := completion(ctx, t.deps, pr.Tenant, firstError(tenantOf(pr.Tenant), se), nil,
		func(ctx context.Context, s *requestScope) (any, error) {
			v, err := s.c.TraceTags(ctx, s.rc, scope, func(of string) bool {
				_, ok := traceplan.ScopeOf(of)
				return ok
			})
			if err != nil {
				return nil, err
			}
			out := api.TraceTagsResponse{Tags: make([]api.TraceKeyAttribute, len(v.Tags)), Completeness: toAPI(v.Completeness)}
			for i, tag := range v.Tags {
				of, _ := traceplan.ScopeOf(tag.Scope)
				out.Tags[i] = api.TraceKeyAttribute{Scope: api.TraceScope(of), Key: tag.Key}
			}
			return out, nil
		})
	switch {
	case e == nil && body == nil:
		return nil, nil
	case e == nil:
		return api.GetTraceTags200JSONResponse(body.(api.TraceTagsResponse)), nil
	case e.status == http.StatusTooManyRequests:
		return api.GetTraceTags429JSONResponse{RateLimitedJSONResponse: e.rateLimited()}, nil
	}
	return api.GetTraceTagsdefaultJSONResponse{Body: e.envelope(), StatusCode: e.status}, nil
}

// traceQueryParam checks the optional query of a lookup of tag's values, which is sent as it is.
func traceQueryParam(tag string, q *string) (string, *reqError) {
	if q == nil {
		return "", nil
	}
	if traceplan.LookupTooLong(tag, *q) {
		e := fieldError("/query", "query.sent_too_large", "the query and the attribute are over 7168 bytes together once URL-encoded")
		e.status = http.StatusRequestEntityTooLarge
		return "", e
	}
	return *q, nil
}

// GetTraceTagValues is GET /api/dash/v1/traces/tag/{tag}/values.
func (t *traces) GetTraceTagValues(ctx context.Context, req api.GetTraceTagValuesRequestObject) (api.GetTraceTagValuesResponseObject, error) {
	pr := req.Params
	var te *reqError
	attribute, ok := traceplan.ParseAttribute(req.Tag)
	if !ok {
		te = fieldError("/tag", "field.pattern", "tag must be name, kind, status, or an attribute with its scope: resource., span., event. or instrumentation.")
	}
	limit, le := limitParam(pr.Limit)
	query, qe := traceQueryParam(attribute.Tag(), pr.Query)
	vq := pulsusdb.TraceValuesQuery{Tag: attribute.Tag(), Keyword: attribute.Keyword(), Query: query,
		StartNs: pr.From * 1_000_000, EndNs: pr.To * 1_000_000, Limit: limit}
	body, e := completion(ctx, t.deps, pr.Tenant, firstError(tenantOf(pr.Tenant), te, logWindowParams(pr.From, pr.To), qe, le), reservedQuery(query),
		func(ctx context.Context, s *requestScope) (any, error) {
			v, err := s.c.TraceTagValues(ctx, s.rc, vq)
			if err != nil {
				return nil, err
			}
			out := api.TraceTagValuesResponse{Values: make([]api.TraceValue, len(v.Values)), Completeness: toAPI(v.Completeness)}
			for i, x := range v.Values {
				out.Values[i] = api.TraceValue{Type: api.TraceValueType(x.Type), Value: x.Value}
			}
			return out, nil
		})
	switch {
	case e == nil && body == nil:
		return nil, nil
	case e == nil:
		return api.GetTraceTagValues200JSONResponse(body.(api.TraceTagValuesResponse)), nil
	case e.status == http.StatusTooManyRequests:
		return api.GetTraceTagValues429JSONResponse{RateLimitedJSONResponse: e.rateLimited()}, nil
	}
	return api.GetTraceTagValuesdefaultJSONResponse{Body: e.envelope(), StatusCode: e.status}, nil
}
