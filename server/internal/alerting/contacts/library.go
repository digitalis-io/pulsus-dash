package contacts

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var _ core.NotificationTemplates = (*Service)(nil)

var errLibraryTODO = errors.New("contacts: the template library is not implemented")

// ListNotificationTemplates lists the organisation's library entries.
func (s *Service) ListNotificationTemplates(ctx context.Context, rc *core.RequestCtx) ([]core.NotificationTemplateSummary, error) {
	return nil, errLibraryTODO
}

// GetNotificationTemplate reads one entry.
func (s *Service) GetNotificationTemplate(ctx context.Context, rc *core.RequestCtx, name string) (core.NotificationTemplate, error) {
	return core.NotificationTemplate{}, errLibraryTODO
}

// CreateNotificationTemplate creates an entry at version 1.
func (s *Service) CreateNotificationTemplate(ctx context.Context, rc *core.RequestCtx, name, body string) (core.NotificationTemplate, error) {
	return core.NotificationTemplate{}, errLibraryTODO
}

// SaveNotificationTemplate saves an entry's body.
func (s *Service) SaveNotificationTemplate(ctx context.Context, rc *core.RequestCtx, name string, ifMatch core.TemplateTag, body string) (core.NotificationTemplateSaveResult, error) {
	return core.NotificationTemplateSaveResult{}, errLibraryTODO
}

// DeleteNotificationTemplate deletes an entry.
func (s *Service) DeleteNotificationTemplate(ctx context.Context, rc *core.RequestCtx, name string, ifMatch core.TemplateTag) error {
	return errLibraryTODO
}
