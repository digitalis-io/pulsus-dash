package gateway

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// traces implements GET /api/dash/v1/traces/{tags,tag/{tag}/values}. Not built yet.
type traces struct{ deps Deps }

// GetTraceTags is GET /api/dash/v1/traces/tags.
func (t *traces) GetTraceTags(context.Context, api.GetTraceTagsRequestObject) (api.GetTraceTagsResponseObject, error) {
	return nil, errors.New("not built yet")
}

// GetTraceTagValues is GET /api/dash/v1/traces/tag/{tag}/values.
func (t *traces) GetTraceTagValues(context.Context, api.GetTraceTagValuesRequestObject) (api.GetTraceTagValuesResponseObject, error) {
	return nil, errors.New("not built yet")
}
