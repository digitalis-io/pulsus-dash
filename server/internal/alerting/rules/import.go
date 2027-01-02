package rules

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The rule import (#682, ALR-103, T11-020, T16 §5.3): part A's YAML stream, each document checked
// as a save would check it and classified against the rule with its uid. A dry run reports the
// items and their digest; a commit recomputes them under its locks, refuses another digest
// (core.ErrImportChanged) or a refused item (*core.ImportRefusedError), and writes every item in
// one transaction, all or none. New and restored rules start paused (T11-020); a restore keeps the
// rule's id and moves its evaluation epoch, fencing a tick in flight (T16 §4.17 Restore).

const (
	// importTimeout bounds a whole import: the transaction, every statement and authoriser call.
	importTimeout = 60 * time.Second
	// importStatementTimeout bounds each statement of an import.
	importStatementTimeout = 5 * time.Second
	// lockTries and lockRetry: a target row another transaction holds is tried this many times in
	// all, this far apart, before the import counts as changed.
	lockTries = 3
	lockRetry = 100 * time.Millisecond
	// reservedUID is the uid the export route's static path takes.
	reservedUID = "export"
	// rootFolder is the organisation's root folder uid, made by a commit when missing.
	rootFolder = "root"
	// importSource is the source of every version an import writes.
	importSource = "import"
)

// importDoc is one document of a stream: as parsed, its title, and its prepared spec (ok) or its
// refusals (errs).
type importDoc struct {
	parsed ruleyaml.Parsed
	title  string
	p      prepared
	ok     bool
	errs   []core.FieldIssue
}

// importTarget is a readable rule with a document's uid: its row and its decoded head.
type importTarget struct {
	row  store.ImportTarget
	head rulespec.Rule
}

// importPlan is what a commit writes for an item: its document, target (nil: none) and folder.
type importPlan struct {
	doc    *importDoc
	target *importTarget
	folder uuid.UUID
}

// ImportRules implements core.AlertRules (#682 §4.1). A restricted data scope is
// core.ErrScopeDenied; a body that is not YAML, or of more than core.MaxImportDocs documents, is
// ruleyaml.ParseStream's error. A dry run classifies the documents in one READ ONLY snapshot; a
// commit takes each document uid's advisory lock (byte order), reads the targets, asks read on
// each (a rule the caller cannot read is as an unused uid, never decoded or locked), locks the
// kept rows without waiting (a row held or no longer readable is core.ErrImportChanged), takes
// the link locks, classifies again and compares the digest, then writes. Statements run under 5 s
// each and the import under 60 s; past them it fails (503).
func (s *Service) ImportRules(ctx context.Context, rc *core.RequestCtx, body []byte, req core.RuleImportRequest) (core.RuleImportReport, error) {
	full, _, err := rc.Scope.AnnotationScope()
	if err != nil || !full {
		return core.RuleImportReport{}, core.ErrScopeDenied
	}
	parsed, err := ruleyaml.ParseStream(body, core.MaxImportDocs)
	if err != nil {
		return core.RuleImportReport{}, err
	}
	docs, err := s.prepareDocs(ctx, rc, parsed)
	if err != nil {
		return core.RuleImportReport{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, importTimeout)
	defer cancel()
	var rep core.RuleImportReport
	if req.DryRun {
		err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
			if err := tx.SetStatementTimeout(ctx, importStatementTimeout); err != nil {
				return err
			}
			rows, err := tx.ImportTargets(ctx, docUIDs(docs))
			if err != nil {
				return err
			}
			targets, err := s.readable(ctx, rc, rows)
			if err != nil {
				return err
			}
			rep, _, err = s.classify(ctx, rc, tx, docs, targets, false)
			return err
		})
		rep.DryRun = true
	} else {
		err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			rep, err = s.commitImport(ctx, rc, tx, docs, req.Digest)
			return err
		})
	}
	if err != nil {
		return core.RuleImportReport{}, err
	}
	s.logger.InfoContext(ctx, "alert rules imported", "op", "import", "dry_run", req.DryRun, "documents", len(rep.Items),
		"create", countOf(rep, core.ImportCreate), "update", countOf(rep, core.ImportUpdate), "restore", countOf(rep, core.ImportRestore),
		"unchanged", countOf(rep, core.ImportUnchanged), "refused", countOf(rep, core.ImportRefused), "request_id", rc.RequestID)
	return rep, nil
}

// commitImport is a commit's transaction (#682 §4.1, §4.3): the locks, the classification again,
// the digest and the writes.
func (s *Service) commitImport(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, docs []importDoc, digest string) (core.RuleImportReport, error) {
	if err := tx.SetStatementTimeout(ctx, importStatementTimeout); err != nil {
		return core.RuleImportReport{}, err
	}
	if _, err := tx.EnsureRootFolder(ctx); err != nil {
		return core.RuleImportReport{}, err
	}
	uids := docUIDs(docs)
	if err := tx.LockImportUIDs(ctx, uids); err != nil {
		return core.RuleImportReport{}, err
	}
	rows, err := tx.ImportTargets(ctx, uids)
	if err != nil {
		return core.RuleImportReport{}, err
	}
	kept, err := s.readable(ctx, rc, rows)
	if err != nil {
		return core.RuleImportReport{}, err
	}
	if s.afterReadCheck != nil {
		s.afterReadCheck()
	}
	// The kept rows under their locks, never waiting: a row held, or no longer readable once
	// locked (its owner moved meanwhile), is the same generic change an unused uid taken meanwhile
	// is (T16-036).
	locked, err := lockTargets(ctx, tx, kept)
	if err != nil {
		return core.RuleImportReport{}, err
	}
	targets, err := s.readable(ctx, rc, locked)
	if err != nil {
		return core.RuleImportReport{}, err
	}
	if len(targets) != len(kept) {
		return core.RuleImportReport{}, core.ErrImportChanged
	}
	var links [][]rulespec.Link
	for i := range docs {
		if docs[i].ok {
			links = append(links, docs[i].p.rule.Links)
		}
	}
	for _, t := range targets {
		if !t.row.Deleted {
			links = append(links, t.head.Links)
		}
	}
	locks, err := s.lockLinks(ctx, tx, links...)
	if err != nil {
		return core.RuleImportReport{}, err
	}
	rep, plans, err := s.classify(ctx, rc, tx, docs, targets, true)
	if err != nil {
		return core.RuleImportReport{}, err
	}
	if rep.Digest != digest {
		return core.RuleImportReport{}, core.ErrImportChanged
	}
	if !rep.Committable {
		return core.RuleImportReport{}, &core.ImportRefusedError{Report: rep}
	}
	for i := range rep.Items {
		v, err := s.applyItem(ctx, rc, tx, rep.Items[i].Action, plans[i], locks)
		if err != nil {
			return core.RuleImportReport{}, err
		}
		rep.Items[i].Version = v
	}
	if s.beforeCommit != nil {
		s.beforeCommit(ctx)
	}
	return rep, nil
}

// applyItem writes one item (#682 §4.3) and returns the version it wrote (0 for none).
func (s *Service) applyItem(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, action core.RuleImportAction, pl importPlan,
	locks store.LinkLocks) (int64, error) {
	d := pl.doc
	switch action {
	case core.ImportCreate:
		id, err := core.NewID()
		if err != nil {
			return 0, fmt.Errorf("rules: new rule id: %w", err)
		}
		_, err = s.insertRule(ctx, rc, tx, id, d.p, "/spec", locks, insertOpts{UID: d.parsed.UID, In: d.parsed.Folder, Folder: pl.folder, Paused: true,
			Source: importSource, Action: "alert_rule.import.create"})
		return 1, err
	case core.ImportUpdate, core.ImportRestore:
		t := pl.target
		restore, verb := restoreNone, "alert_rule.import.update"
		if action == core.ImportRestore {
			restore, verb = restorePaused, "alert_rule.import.restore"
		}
		err := s.writeVersion(ctx, rc, tx, t.row.ID, t.row.UID, t.row.Version, t.head, d.p.rule, verb, locks, importSource, restore)
		return t.row.Version + 1, err
	default:
		return 0, nil
	}
}

// lockTargets locks the rows of targets without waiting, trying a skipped row lockTries times in
// all, lockRetry apart: one still skipped is core.ErrImportChanged.
func lockTargets(ctx context.Context, tx *store.OrgTx, targets []importTarget) ([]store.ImportTarget, error) {
	want := make([]string, 0, len(targets))
	for _, t := range targets {
		want = append(want, t.row.UID)
	}
	var out []store.ImportTarget
	for try := 1; len(want) > 0; try++ {
		rows, err := tx.LockImportTargets(ctx, want)
		if err != nil {
			return nil, err
		}
		out = append(out, rows...)
		want = slices.DeleteFunc(want, func(uid string) bool {
			return slices.ContainsFunc(rows, func(r store.ImportTarget) bool { return r.UID == uid })
		})
		if len(want) == 0 {
			break
		}
		if try == lockTries {
			return nil, core.ErrImportChanged
		}
		if !sleepCtx(ctx, lockRetry) {
			return nil, ctx.Err()
		}
	}
	return out, nil
}

// sleepCtx waits d; false when ctx ended first.
func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// readable keeps the rows the caller may read (alert.rule.read on the rule as the row shows it,
// deleted or not), decoding only their heads (a newer schema is rulespec.ErrSchemaTooNew). A
// dropped row is never decoded, checked or locked: its uid is as an unused one (T16-036).
func (s *Service) readable(ctx context.Context, rc *core.RequestCtx, rows []store.ImportTarget) ([]importTarget, error) {
	out := make([]importTarget, 0, len(rows))
	for _, r := range rows {
		ok, err := s.authz.RuleAllowed(ctx, rc, core.PermRuleRead, core.RuleAuthzRef{ID: r.ID, UID: r.UID, OwnerTeam: r.OwnerTeam, Deleted: r.Deleted})
		if err != nil {
			return nil, authzFailed(err)
		}
		if !ok {
			continue
		}
		head, err := rulespec.Decode(r.Spec, r.SchemaVersion)
		if err != nil {
			return nil, err
		}
		out = append(out, importTarget{row: r, head: head})
	}
	return out, nil
}

// prepareDocs prepares every parsed document's spec as a save would (the spec passes and the
// data scope); a spec refusal is the document's, at its /spec pointers; any other error fails the
// import.
func (s *Service) prepareDocs(ctx context.Context, rc *core.RequestCtx, parsed []ruleyaml.Parsed) ([]importDoc, error) {
	docs := make([]importDoc, len(parsed))
	for i, d := range parsed {
		docs[i] = importDoc{parsed: d, title: titleOf(d.Spec)}
		if len(d.Errors) > 0 {
			docs[i].errs = d.Errors
			continue
		}
		p, err := s.prepare(ctx, rc, d.Spec)
		var ve *rulespec.ValidationError
		switch {
		case errors.As(err, &ve):
			docs[i].errs = specIssues(ve)
		case err != nil:
			return nil, err
		default:
			docs[i].p, docs[i].ok = p, true
		}
	}
	return docs, nil
}

// specIssues are a spec's refusals at their pointers from the document root.
func specIssues(ve *rulespec.ValidationError) []core.FieldIssue {
	out := make([]core.FieldIssue, 0, len(ve.Fields))
	for _, f := range ve.Fields {
		out = append(out, core.FieldIssue{Pointer: "/spec" + f.Pointer, Key: f.MessageKey})
	}
	return out
}

// titleOf is a spec's title when it is a string, else "".
func titleOf(spec []byte) string {
	var v struct {
		Title any `json:"title"`
	}
	if json.Unmarshal(spec, &v) != nil {
		return ""
	}
	t, _ := v.Title.(string)
	return t
}

// docUIDs are the documents' valid uids, in document order (repeats kept).
func docUIDs(docs []importDoc) []string {
	out := make([]string, 0, len(docs))
	for _, d := range docs {
		if d.parsed.UID != "" {
			out = append(out, d.parsed.UID)
		}
	}
	return out
}

// classifier memoises a classification's reads: folders and board liveness.
type classifier struct {
	folders map[string]importFolder
	boards  map[string]bool
}

// importFolder is a document's folder: its id, whether it exists, and whether it was deleted (#877).
type importFolder struct {
	id             uuid.UUID
	known, deleted bool
}

// digestItem is one item as the digest covers it (#682 §4.2): index, uid, action, reason, the
// document's content hash ("" for an invalid one), folder, the target's ETag (0 for none or an
// unreadable rule) and the links to no live board.
type digestItem struct {
	I int      `json:"i"`
	U string   `json:"u"`
	A string   `json:"a"`
	R string   `json:"r"`
	H string   `json:"h"`
	F string   `json:"f"`
	B int64    `json:"b"`
	M []string `json:"m"`
}

// classify answers each document's item in order (#682 §4.2; the first failure answers) and the
// report's digest; plans are what a commit writes. targets are the readable rules with the
// documents' uids: a uid without one is new, whatever rule the caller cannot read has it. A
// commit reads the root folder's id (it made the folder); a dry run takes the root as known.
func (s *Service) classify(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, docs []importDoc, targets []importTarget,
	commit bool) (core.RuleImportReport, []importPlan, error) {
	byUID := make(map[string]*importTarget, len(targets))
	for i := range targets {
		byUID[targets[i].row.UID] = &targets[i]
	}
	c := &classifier{folders: map[string]importFolder{}, boards: map[string]bool{}}
	seen := map[string]bool{}
	rep := core.RuleImportReport{Committable: true, Items: make([]core.RuleImportItem, 0, len(docs))}
	plans := make([]importPlan, len(docs))
	digest := make([]digestItem, 0, len(docs))
	for i := range docs {
		d := &docs[i]
		it := core.RuleImportItem{Index: d.parsed.Index, Line: d.parsed.Line, UID: d.parsed.UID, Title: d.title}
		dup := d.parsed.UID != "" && seen[d.parsed.UID]
		if d.parsed.UID != "" {
			seen[d.parsed.UID] = true
		}
		var t *importTarget
		if d.ok {
			t = byUID[d.parsed.UID]
		}
		plans[i] = importPlan{doc: d, target: t}
		if err := s.classifyDoc(ctx, rc, tx, c, d, t, dup, commit, &it, &plans[i]); err != nil {
			return core.RuleImportReport{}, nil, err
		}
		if it.Action == core.ImportRefused {
			rep.Committable = false
		}
		di := digestItem{I: it.Index, U: it.UID, A: string(it.Action), R: string(it.Reason), F: d.parsed.Folder, M: []string{}}
		if d.ok {
			di.H = hex.EncodeToString(d.p.hash[:])
		}
		if t != nil {
			di.B = t.row.ETag
		}
		for _, m := range it.BoardMissing {
			di.M = append(di.M, m.Board+"/"+m.Panel)
		}
		digest = append(digest, di)
		rep.Items = append(rep.Items, it)
	}
	b, err := json.Marshal(digest)
	if err != nil {
		return core.RuleImportReport{}, nil, fmt.Errorf("rules: import digest: %w", err)
	}
	sum := sha256.Sum256(b)
	rep.Digest = "sha256:" + hex.EncodeToString(sum[:])
	return rep, plans, nil
}

// classifyDoc sets one document's action (and reason, errors, forbidden, boardMissing) in it, and
// the folder of its plan.
func (s *Service) classifyDoc(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, c *classifier, d *importDoc, t *importTarget,
	dup, commit bool, it *core.RuleImportItem, pl *importPlan) error {
	refuse := func(r core.RuleImportReason) { it.Action, it.Reason = core.ImportRefused, r }
	if !d.ok {
		refuse(core.ImportInvalid)
		it.Errors = d.errs
		return nil
	}
	for _, l := range d.p.rule.Links {
		live, err := c.boardLive(ctx, tx, l.Board)
		if err != nil {
			return err
		}
		if !live {
			it.BoardMissing = append(it.BoardMissing, core.RuleLinkRef{Board: l.Board, Panel: l.Panel})
		}
	}
	uid, folder := d.parsed.UID, d.parsed.Folder
	switch {
	case uid == reservedUID:
		refuse(core.ImportReservedUID)
		return nil
	case dup:
		refuse(core.ImportDuplicateUID)
		return nil
	}
	in, err := c.folder(ctx, tx, folder, commit)
	if err != nil {
		return err
	}
	// The rules of a deleted folder stay in it and import as before; no new one goes there.
	if !in.known || (in.deleted && t == nil) {
		refuse(core.ImportUnknownFolder)
		return nil
	}
	pl.folder = in.id
	fe, err := s.importForbidden(ctx, rc, d.p.rule, t)
	if err != nil {
		return err
	}
	if fe != nil {
		refuse(core.ImportForbidden)
		it.Forbidden = fe
		return nil
	}
	if t != nil && t.row.ManagedBy != "" {
		refuse(core.ImportManaged)
		return nil
	}
	if err := checkTenant(ctx, tx, d.p.rule); err != nil {
		var ve *rulespec.ValidationError
		if !errors.As(err, &ve) {
			return err
		}
		refuse(core.ImportInvalid)
		it.Errors = specIssues(ve)
		return nil
	}
	if t != nil && t.row.Folder != folder {
		refuse(core.ImportFolderMove)
		return nil
	}
	switch {
	case t == nil:
		it.Action = core.ImportCreate
	case t.row.Deleted:
		it.Action = core.ImportRestore
	case bytes.Equal(t.row.ContentHash, d.p.hash[:]):
		it.Action = core.ImportUnchanged
	default:
		it.Action = core.ImportUpdate
	}
	return nil
}

// importForbidden asks a document's permissions (#682 §4.2 steps 6 and 7): with a target, write
// on it and on the document's team when that differs; without one, write on the document's team;
// then board.read on each link added or changed against the target's head (none for a deleted
// one). A refusal is returned; an authoriser error fails the import.
func (s *Service) importForbidden(ctx context.Context, rc *core.RequestCtx, r rulespec.Rule, t *importTarget) (*core.ForbiddenError, error) {
	var head []rulespec.Link
	team := ""
	if t != nil {
		ref := core.RuleAuthzRef{ID: t.row.ID, UID: t.row.UID, OwnerTeam: t.row.OwnerTeam, Deleted: t.row.Deleted}
		ok, err := s.authz.RuleAllowed(ctx, rc, core.PermRuleWrite, ref)
		if err != nil {
			return nil, authzFailed(err)
		}
		if !ok {
			return &core.ForbiddenError{Permission: core.PermRuleWrite, OwnerTeam: t.row.OwnerTeam}, nil
		}
		team = t.row.OwnerTeam
		if !t.row.Deleted {
			head = t.head.Links
		}
	}
	if t == nil || r.OwnerTeam != team {
		ok, err := s.authz.TeamRulesWritable(ctx, rc, r.OwnerTeam)
		if err != nil {
			return nil, authzFailed(err)
		}
		if !ok {
			return &core.ForbiddenError{Permission: core.PermRuleWrite, OwnerTeam: r.OwnerTeam}, nil
		}
	}
	err := s.checkLinks(ctx, rc, r.Links, head)
	var fe *core.ForbiddenError
	if errors.As(err, &fe) {
		return fe, nil
	}
	return nil, err
}

// folder reads the folder uid, once per import; a dry run takes the root folder as
// existing (a commit makes it).
func (c *classifier) folder(ctx context.Context, tx *store.OrgTx, uid string, commit bool) (importFolder, error) {
	if f, ok := c.folders[uid]; ok {
		return f, nil
	}
	id, deleted, err := tx.FolderID(ctx, uid)
	f := importFolder{id: id, known: true, deleted: deleted}
	switch {
	case errors.Is(err, core.ErrNotFound):
		f = importFolder{known: uid == rootFolder && !commit}
	case err != nil:
		return importFolder{}, err
	}
	c.folders[uid] = f
	return f, nil
}

// boardLive is whether a live board of the organisation has the uid, read once per import.
func (c *classifier) boardLive(ctx context.Context, tx *store.OrgTx, board string) (bool, error) {
	if live, ok := c.boards[board]; ok {
		return live, nil
	}
	live, err := tx.BoardLive(ctx, board)
	if err != nil {
		return false, err
	}
	c.boards[board] = live
	return live, nil
}

// countOf is the number of the report's items with action a.
func countOf(rep core.RuleImportReport, a core.RuleImportAction) int {
	n := 0
	for _, it := range rep.Items {
		if it.Action == a {
			n++
		}
	}
	return n
}
