package contacts

// Hooks are the itest hooks: of a test send, after the lock, before and after the work's CAS, and
// when the work goroutine ends; of a read, between the row and the statuses; of a contact point
// save, after the library read under the shared library lock (#628); of a save with webhook
// client certificates or OAuth2, after the capability's activation was read FOR SHARE (#602); of a delete,
// ahead of its COMMIT (#771).
type Hooks struct{ AfterLock, BeforeCAS, AfterCAS, WorkDone, AfterRowRead, AfterLibraryRead, AfterGate, Deleted func() }

// SetHooks installs h on s.
func SetHooks(s *Service, h Hooks) {
	s.hooks = hooks{afterLock: h.AfterLock, beforeCAS: h.BeforeCAS, afterCAS: h.AfterCAS, workDone: h.WorkDone, afterRowRead: h.AfterRowRead, afterLibraryRead: h.AfterLibraryRead,
		afterGate: h.AfterGate, deleted: h.Deleted}
}
