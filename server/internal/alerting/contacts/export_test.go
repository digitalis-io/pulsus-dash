package contacts

// Hooks are the itest hooks: of a test send, after the lock, before and after the work's CAS, and
// when the work goroutine ends; of a read, between the row and the statuses.
type Hooks struct{ AfterLock, BeforeCAS, AfterCAS, WorkDone, AfterRowRead func() }

// SetHooks installs h on s.
func SetHooks(s *Service, h Hooks) {
	s.hooks = hooks{afterLock: h.AfterLock, beforeCAS: h.BeforeCAS, afterCAS: h.AfterCAS, workDone: h.WorkDone, afterRowRead: h.AfterRowRead}
}
