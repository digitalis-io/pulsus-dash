package core

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
)

// The alert rule store (#524 Part A, T16 §4.17, §5.3): rules are versioned documents like boards,
// each with optional links to board panels. Each link row carries its state (Table 4.17a),
// computed by the rule and board writers and the link sweeper (#579).

// LinkState is the state of one link of a rule to a board panel (T16 Table 4.17a).
type LinkState string

// The link states (Table 4.17a): LinkUnverified is a link not yet checked against its board (a
// board of a newer spec, or a row of the previous release), which the link sweeper retries.
const (
	LinkUnverified LinkState = "unverified"
	LinkInSync     LinkState = "inSync"
	LinkDrifted    LinkState = "drifted"
	LinkUnlinked   LinkState = "unlinked"
)

// LinkFilter is the link filter of the rule list (ALR-102): any rule, rules with at least one
// stored link, rules with none, or rules with at least one link in the unlinked or drifted state
// (#579).
type LinkFilter string

// The link filters.
const (
	LinkAny        LinkFilter = ""
	LinkLinked     LinkFilter = "linked"
	LinkStandalone LinkFilter = "standalone"
	LinkUnlinkedF  LinkFilter = "unlinked"
	LinkDriftedF   LinkFilter = "drifted"
)

// RuleSummary is a rule's head as the list shows it: Severity is the head spec's, Links the number
// of its stored link rows, Paused the head's pause flag (#616).
type RuleSummary struct {
	UID, Title, Kind, Severity string
	Version                    int64
	UpdatedAt                  time.Time
	UpdatedBy                  Actor
	Links                      int64
	Paused                     bool
}

// RuleLinkStatus is one stored link of a rule (RuleLinkStatus, T16 §5.3): Drift is set when the
// state is drifted, Reason when it is unlinked; BoardTitle is set when a live board of the
// organisation has the uid.
type RuleLinkStatus struct {
	Board, Panel  string
	State         LinkState
	Drift, Reason string
	BoardTitle    *string
}

// AlertRule is a rule's head with its spec: canonical JSON of AlertRuleSpec at SchemaVersion, and
// its link rows. ID is the rule's id, never sent: the rule read filter's key (T16-036).
type AlertRule struct {
	RuleSummary
	ID uuid.UUID
	// OwnerTeam is the head spec's ownerTeam, read with the head (never sent): the rule read is
	// authorised against the head it returns (T16-036, #530).
	OwnerTeam     string
	ETag          int64
	SchemaVersion int64
	Spec          []byte
	LinkStatus    []RuleLinkStatus
	// Folder is the uid of the rule's folder (#672: the YAML document's metadata.folder).
	Folder string
	// ManagedBy is the source that manages the rule ("git:<repo>" or "terraform", T11 §4.9; ""
	// when it is not managed): every change but from that source is refused (T11-019).
	ManagedBy string
	// LastEvalAt is the last evaluation (nil before the first) and LastEvalStatus what it found: ok, error or noData.
	LastEvalAt     *time.Time
	LastEvalStatus string
	Stopped        *DataStopped
	Outside        *OpenOutside
}

// DataStopped says how many of a rule's alerts that fired and aren't over have no data any more, after three checks in a row, and since when the
// first has none (T16-003). nil: none.
type DataStopped struct {
	Count int64
	Since time.Time
}

// OpenOutside says how many of a rule's alerts ended here without anybody having seen them fine, and have an incident or a ticket open at At, the
// kinds of the integrations; Since is when the data of the first stopped, nil when that isn't known (T16-003). nil: none.
type OpenOutside struct {
	Count int64
	Since *time.Time
	At    []string
}

// MaxExportDocs is the most rules one export answers (#672 §3.2): past it the export is refused
// with the count.
const MaxExportDocs = 500

// RuleExportDoc is one exported rule: its uid, its folder uid and its head spec, canonical at
// rulespec.SchemaVersionOf it.
type RuleExportDoc struct {
	UID, Folder string
	Spec        []byte
}

// RuleExport is an export's answer (#672 §3.2): the readable live rules matching the filter by
// uid, or none (nil Docs) when Count, their number, is over the cap.
type RuleExport struct {
	Docs  []RuleExportDoc
	Count int
}

// The rule import (#682, ALR-103, T11-020): a stream of part A's YAML documents is checked as a
// save would check each (a dry run), then committed all or none under the dry run's digest.

// MaxImportDocs is the most documents one import takes (#682 §3.2): past it the import is refused
// with the count.
const MaxImportDocs = MaxExportDocs

// MaxImportBytes is the largest import body (T06-021: its own limit, not the 2 MiB of a save).
const MaxImportBytes = 16 << 20

// RuleImportAction is what an import does with one document.
type RuleImportAction string

// The import actions: a new rule, a new version of a live rule, nothing (the same content), a
// deleted rule brought back under its id, or a refusal (Reason says why).
const (
	ImportCreate    RuleImportAction = "create"
	ImportUpdate    RuleImportAction = "update"
	ImportUnchanged RuleImportAction = "unchanged"
	ImportRestore   RuleImportAction = "restore"
	ImportRefused   RuleImportAction = "refused"
)

// RuleImportReason is why an import refused a document.
type RuleImportReason string

// The refusal reasons (#682 §4.2), in the order they are checked.
const (
	ImportInvalid       RuleImportReason = "invalid"
	ImportReservedUID   RuleImportReason = "reservedUid"
	ImportDuplicateUID  RuleImportReason = "duplicateUid"
	ImportUnknownFolder RuleImportReason = "unknownFolder"
	ImportForbidden     RuleImportReason = "forbidden"
	ImportManaged       RuleImportReason = "managed"
	ImportFolderMove    RuleImportReason = "folderMove"
)

// RuleLinkRef is one link of a rule: its board and panel.
type RuleLinkRef struct{ Board, Panel string }

// RuleImportItem is one document of an import: its 0-based Index among the non-empty documents,
// its first Line, the uid and title it carries, and what the import does with it. Errors are set
// for an invalid document, Forbidden for a forbidden one; BoardMissing lists the links to no live
// board, in spec order (they are saved unlinked, boardMissing). Version is the version a commit
// wrote (0 when it wrote none).
type RuleImportItem struct {
	Index, Line  int
	UID, Title   string
	Action       RuleImportAction
	Reason       RuleImportReason
	Errors       []FieldIssue
	Forbidden    *ForbiddenError
	BoardMissing []RuleLinkRef
	Version      int64
}

// RuleImportReport is an import's answer: Committable when no item is refused, and the Digest a
// commit must send back (sha256:<hex> over the items as classified).
type RuleImportReport struct {
	DryRun, Committable bool
	Digest              string
	Items               []RuleImportItem
}

// RuleImportRequest is an import's mode: a dry run, or a commit with its dry run's Digest.
type RuleImportRequest struct {
	DryRun bool
	Digest string
}

// ImportSyntaxError is a body that is not YAML: the 0-based non-empty Document and the 1-based
// Line where reading stopped (400 import.yaml.syntax).
type ImportSyntaxError struct {
	Document, Line int
	Msg            string
}

func (e *ImportSyntaxError) Error() string { return "import: YAML syntax: " + e.Msg }

// ImportTooManyError is a body of more than MaxImportDocs documents (422 too_broad), Count of them.
type ImportTooManyError struct{ Count int }

func (e *ImportTooManyError) Error() string { return "import: too many documents" }

// ErrImportChanged is a commit whose items, recomputed under lock, are not its dry run's (409
// conflict, hint reason importChanged); nothing is written.
var ErrImportChanged = errors.New("alert rule import changed since its dry run")

// ImportRefusedError is a commit of a report with a refused item (422 invalid, hint reason
// import.refused, with the report); nothing is written.
type ImportRefusedError struct{ Report RuleImportReport }

func (e *ImportRefusedError) Error() string { return "alert rule import refused" }

// RuleFacets are the counts of the list's link values over the rules matching every filter but
// link, states and the cursor (ALR-102): Unlinked and Drifted count the rules with at least one
// link in that state (subsets of Linked, #579).
type RuleFacets struct{ Linked, Standalone, Unlinked, Drifted int64 }

// RuleLinkSummary is a list row's links (#529): its stored link rows and their distinct boards,
// the rows drifted and unlinked, and Reason, the reason of its first unlinked row by (board,
// panel) ("" when none, #579).
type RuleLinkSummary struct {
	Count, Boards     int64
	Drifted, Unlinked int64
	Reason            string
}

// RuleCursor continues a rule list after the rule with this head time and uid (order: head time
// descending, uid ascending).
type RuleCursor struct {
	At  time.Time
	UID string
}

// RuleFilter is the search of GET /alerting/rules: Q a substring of the title, a query text, a
// label key or a label value (ASCII case-insensitive); Board a linked board uid; "" is absent.
type RuleFilter struct {
	Q, Board string
	// Team is the head spec's ownerTeam, exact; "" is absent (#529).
	Team string
	// Folder is a folder uid, exact; "" is absent; an unknown uid matches no rule (#529).
	Folder string
	// Kinds and Severities keep the rules whose kind or head severity is one of them; nil or
	// empty keeps every rule (#529).
	Kinds      []string
	Severities []string
	Link       LinkFilter
	// States keeps the rules whose state (RuleListItem.State) is one of them; nil keeps every
	// rule. The facets ignore it (#576 §4.6).
	States []string
	// Readable is the rules the caller may read (T11-024): the list, its facets and its keyset
	// are over them only. The zero value lists nothing.
	Readable RuleSet
	// ReadCheck re-checks each listed row against the rule as the list's snapshot saw it (#530):
	// a rule that left the caller's teams after Readable was computed is dropped. Nil keeps
	// every row Readable let through.
	ReadCheck RuleReadFilter
	Limit     int
	After     *RuleCursor
}

// RuleOptionField is the field the rule filter options search (#529): a linked board, an owner
// team or a folder of the readable rules.
type RuleOptionField string

// The option fields.
const (
	RuleOptionBoard  RuleOptionField = "board"
	RuleOptionTeam   RuleOptionField = "team"
	RuleOptionFolder RuleOptionField = "folder"
)

// RuleOptionsMax is the largest page of filter options.
const RuleOptionsMax = 50

// RuleOptionsDeadline bounds a whole filter options request (#529 review r1 #2, r2): the readable
// set, the transaction, every page and every authoriser call. The route starts it before anything
// is asked; past it the request answers 503 with no items.
const RuleOptionsDeadline = 5 * time.Second

// RuleOption is one filter option (#529): a team is {team, team, ""}; a folder {uid, title, uid};
// a board {uid, title, "‹folder title› · ‹uid›"} (live boards only). Sort is the keyset key with
// Value: the team, or the folder's or board's title. Refs are the first three readable rules
// carrying it, by id, as the options' snapshot saw them (never sent).
type RuleOption struct {
	Value, Label, Detail, Sort string
	Refs                       []RuleAuthzRef
}

// RuleOptionCursor continues the options strictly after (Sort, Value), compared byte-wise ("C").
type RuleOptionCursor struct{ Sort, Value string }

// RuleOptionsQuery is a search of the filter options: Q a substring (ASCII case-insensitive) of
// the label or the value, "" all; Limit 1…RuleOptionsMax; After nil for the first page; Readable
// as RuleFilter.Readable.
type RuleOptionsQuery struct {
	Field    RuleOptionField
	Q        string
	Limit    int
	After    *RuleOptionCursor
	Readable RuleSet
}

// RuleVersionInfo is one immutable version of a rule (ALR-046).
type RuleVersionInfo struct {
	Version   int64
	CreatedAt time.Time
	Author    Actor
	Source    string
}

// RuleVersion is a version with its spec (canonical JSON at SchemaVersion). RuleID is set by the
// evaluator's reads (RuleSpecsAt), which return versions of several rules at once.
type RuleVersion struct {
	RuleID uuid.UUID
	// Authz is the rule as the authoriser sees it (its head's owner team), read with the version
	// by GetVersion (#530); zero elsewhere.
	Authz RuleAuthzRef
	RuleVersionInfo
	SchemaVersion int64
	Spec          []byte
}

// RuleSaveResult is the outcome of a rule save. Changed is false when the spec equals the head
// (no version, no audit event, no notification, ETag unchanged).
type RuleSaveResult struct {
	Rule    AlertRule
	Changed bool
}

// IdempotencyKey is a rule create's Idempotency-Key header (#629): 1 to 255 visible ASCII
// characters, scoped to the organisation; "" is none.
type IdempotencyKey string

// MaxIdempotencyKeyLen is the longest IdempotencyKey accepted.
const MaxIdempotencyKeyLen = 255

// Valid reports whether k is 1 to MaxIdempotencyKeyLen characters from U+0021 to U+007E.
func (k IdempotencyKey) Valid() bool {
	if len(k) == 0 || len(k) > MaxIdempotencyKeyLen {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < 0x21 || k[i] > 0x7e {
			return false
		}
	}
	return true
}

// ErrIdempotencyKeyReused is a create whose Idempotency-Key was used in the last 24 h with
// another spec (422, #629); nothing is written.
var ErrIdempotencyKeyReused = errors.New("idempotency key used with another request")

// ErrIdempotencyReplayForbidden is a create or batch whose live Idempotency-Key holds the same
// request, but a rule it made the caller cannot read (#527 §3.1): 403 forbidden with reason
// idempotency_replay_forbidden and no rule data; nothing is written.
var ErrIdempotencyReplayForbidden = errors.New("idempotency key replay forbidden")

// RuleRender renders a created rule as its 201 response body (the gateway's JSON).
type RuleRender func(AlertRule) ([]byte, error)

// RuleBatchRender renders a batch's created rules, in request order, as its 201 response body.
type RuleBatchRender func([]AlertRule) ([]byte, error)

// RuleBatchResult is a batch create's 201 answer (#527 §3.2): Rules are the created rules in
// request order (none on a replay), Body is the body render made, and Replayed is set when an
// earlier batch with the same Idempotency-Key made them and Body is its answer verbatim.
type RuleBatchResult struct {
	Rules    []AlertRule
	Body     []byte
	Replayed bool
}

// RuleCreateOptions are a single create's choices: Paused creates the rule paused (#627); UID is the uid the caller asks for, "" for
// one the service makes. A uid in use is a *UIDTakenError; the uid of a deleted rule brings that rule back as its next version, as an
// import does.
type RuleCreateOptions struct {
	Paused bool
	UID    string
}

// RuleCreateResult is a create's 201 answer: the rule's uid, its ETag and the body render made.
// Rule is the created rule, zero on a replay; Replayed when an earlier create with the same
// Idempotency-Key made it, nothing was written now, and UID, ETag and Body are that create's.
type RuleCreateResult struct {
	Rule     AlertRule
	UID      string
	ETag     int64
	Body     []byte
	Replayed bool
}

// RuleConflictError is returned when If-Match does not equal the rule's ETag (T11-005). Current is
// the head the caller must merge with.
type RuleConflictError struct{ Current AlertRule }

func (e *RuleConflictError) Error() string { return "alert rule changed since it was read" }

// AlertRules is the alert rule store (internal/alerting/rules). Every write runs in one
// organisation-bound transaction, appends one audit event and notifies dash_alerting_rules at
// commit (ADR-0073). A rule whose queries the caller's data scope does not cover is refused with
// ErrScopeDenied before any write (T16-036).
type AlertRules interface {
	ListRules(ctx context.Context, rc *RequestCtx, f RuleFilter) ([]RuleListItem, *RuleCursor, RuleFacets, error)
	// RuleFilterOptions is a page of the boards, teams or folders of the readable rules (#529):
	// each kept only while a rule carrying it passes the read check, a board also only while the
	// caller holds board.read on it. next is nil on the last page. It runs under ctx's deadline
	// (the route's RuleOptionsDeadline); a ctx without one gets RuleOptionsDeadline.
	RuleFilterOptions(ctx context.Context, rc *RequestCtx, q RuleOptionsQuery) ([]RuleOption, *RuleOptionCursor, error)
	GetRule(ctx context.Context, rc *RequestCtx, uid string) (AlertRule, error)
	// CreateRuleKeyed creates a rule at version 1 and answers the 201 body render makes of it.
	// A non-empty key is the request's Idempotency-Key (#629): the answer is kept with it, and a
	// repeat within 24 h with the same canonical spec answers it again verbatim (Replayed; the
	// rule may have changed or gone since); one with another spec is ErrIdempotencyKeyReused.
	// o.Paused creates the rule paused in the same write (#627): an open pause span, no
	// alert_rule.pause event; the key's request hash binds the flag.
	CreateRuleKeyed(ctx context.Context, rc *RequestCtx, spec []byte, key IdempotencyKey, render RuleRender, o RuleCreateOptions) (RuleCreateResult, error)
	// CreateRules creates 1 to 8 rules at version 1 in one transaction, all or none (#527 §3.2),
	// and answers the 201 body render makes of them. A non-empty key is kept with the answer as a
	// create's is; a repeat within 24 h with the same specs in the same order answers it again
	// (Replayed), one with other specs (or a key live on a single create) is
	// ErrIdempotencyKeyReused, and one whose rules the caller cannot all read is
	// ErrIdempotencyReplayForbidden. Field pointers are relative to the batch body.
	CreateRules(ctx context.Context, rc *RequestCtx, specs []json.RawMessage, key IdempotencyKey, render RuleBatchRender) (RuleBatchResult, error)
	SaveRule(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64, spec []byte) (RuleSaveResult, error)
	DeleteRule(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64) error
	// ListVersions returns at most limit versions older than before (0: from the head), newest
	// first, and the rule as the authoriser sees it, read in the same snapshot (#530).
	ListVersions(ctx context.Context, rc *RequestCtx, uid string, before int64, limit int) ([]RuleVersionInfo, RuleAuthzRef, error)
	GetVersion(ctx context.Context, rc *RequestCtx, uid string, n int64) (RuleVersion, error)
	// SetPaused pauses (PauseOn) or resumes (PauseOff) a rule when ifMatch equals its ETag (#616):
	// no new version; the ETag moves, one alert_rule.pause or alert_rule.resume audit event, and a
	// notification at commit. A rule already in that state is unchanged (Changed false).
	SetPaused(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64, p Pause) (RuleSaveResult, error)
	// RuleAuthzRef reads a rule by uid, deleted or not, with its head spec's ownerTeam;
	// ErrNotFound if none.
	RuleAuthzRef(ctx context.Context, rc *RequestCtx, uid string) (RuleAuthzRef, error)
	// DetachLink saves the head minus the (board, panel) link as version n+1, authored by
	// rc.Actor (#530 §4). ifMatch 0 is none. Reader is false when the caller detached by board
	// write alone.
	DetachLink(ctx context.Context, rc *RequestCtx, uid, board, panel string, ifMatch int64) (DetachResult, error)
	// PinLink links the rule to a board panel, or to a new panel it adds to the board, as version
	// n+1 when ifMatch equals its ETag (ALR-101, #579).
	PinLink(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64, p RulePin) (RuleSaveResult, error)
	// LinkDrift is the rule's link to (board, panel) against the board head (ALR-096, #579).
	LinkDrift(ctx context.Context, rc *RequestCtx, uid, board, panel string) (LinkDrift, error)
	// ResyncLink copies the linked refs' queries from the board head into the rule as version n+1
	// when ifMatch equals its ETag (ALR-096, #579); a link in sync is unchanged (Changed false).
	// With expect (#674), a drifted link whose board head version or panel hash is not expect's
	// is ErrLinkPanelChanged, nothing written; nil re-syncs from whatever the head is.
	ResyncLink(ctx context.Context, rc *RequestCtx, uid, board, panel string, ifMatch int64, expect *ResyncExpect) (RuleSaveResult, error)
	// ExportRules is the readable live rules matching f (f.Limit and f.After ignored) with their
	// head specs, read in one snapshot (#672 §4.2): by uid, or only their count past the cap. A
	// restricted data scope is ErrScopeDenied.
	ExportRules(ctx context.Context, rc *RequestCtx, f RuleFilter) (RuleExport, error)
	// ImportRules checks a YAML stream of rules (#682): a dry run reports what a commit would do
	// and its digest; a commit with that digest writes every document's action in one transaction,
	// all or none (ErrImportChanged when the items changed, *ImportRefusedError when one is
	// refused). New and restored rules start paused (T11-020). A restricted data scope is
	// ErrScopeDenied.
	ImportRules(ctx context.Context, rc *RequestCtx, body []byte, req RuleImportRequest) (RuleImportReport, error)
}

// RulePin is a pin's request (ALR-101, #579): link the rule to Board's existing Panel with Refs, or
// (NewPanel) to a new panel added to Board showing the closure of the condition ref.
type RulePin struct {
	Board, Panel string
	Refs         []string
	NewPanel     bool
}

// LinkQuery is one side of a ref in a drift answer: its language and text, and its data interval
// (ADR-0092), which is no drift. ScrapeMs is the rule query's own; on the panel's side it is what a
// re-sync gives a ref that the rule lacks or raises an expression's to, and DataInterval the setting as the panel has it.
type LinkQuery struct {
	Lang, Text   string
	DataInterval string
	ScrapeMs     *int64
}

// LinkDriftRef is one ref of the union of the rule's and the panel's closures of a link's refs
// (#579): each side when it has the ref, and Same when both have it with equal language and text.
type LinkDriftRef struct {
	Ref         string
	Rule, Panel *LinkQuery
	Same        bool
}

// LinkDrift is a link's drift answer (ALR-096, #579): the link evaluated against the board head
// (Status), the live head version (nil when the board is not live), the link's source, the rule's
// and the panel's query hashes ("sha256:…"; PanelHash only when inSync or drifted), the live board's
// variables, the refs and the rule's ETag.
type LinkDrift struct {
	Status        RuleLinkStatus
	BoardVersion  *int64
	SourceVersion int64
	SourceHash    string
	RuleHash      string
	PanelHash     *string
	BoardVars     []LinkBoardVar
	Refs          []LinkDriftRef
	ETag          int64
}

// LinkBoardVar is a variable of a link's board: All is the pattern that its All sends, nil for listed
// values and without an All; Typed is a pattern that people type.
type LinkBoardVar struct {
	Name  string
	All   *string
	Typed bool
}

// ErrLinkUnlinked is a re-sync of a link whose state is unlinked (409, #579): the board, the
// panel or a linked ref is gone.
var ErrLinkUnlinked = errors.New("alert rule link is unlinked")

// ResyncExpect is what a re-sync's caller compared (#674 §3.1): the board head version and the
// panel hash ("sha256:…") of its drift read.
type ResyncExpect struct {
	BoardVersion int64
	PanelHash    string
}

// ErrLinkPanelChanged is a re-sync whose expect no longer holds (409, #674): the board head or
// the panel's queries moved since the caller compared them.
var ErrLinkPanelChanged = errors.New("alert rule link: the panel changed since it was compared")

// DetachResult is a detach's outcome: the save for a caller who may read the rule (Reader), else
// zero.
type DetachResult struct {
	Save   RuleSaveResult
	Reader bool
}

// Pause is the target of a pause or resume (#616).
type Pause int

// The pause targets.
const (
	PauseOff Pause = iota // resume: the evaluator runs the rule again, from Normal
	PauseOn               // pause: no query, every instance Paused, no notification
)

// NotifyChannel is a Postgres NOTIFY channel the server LISTENs on (a constant identifier).
type NotifyChannel string

// The channels: lease releases (ADR-0073 §2), rule changes (the evaluator's cache, §5) and new
// delivery jobs (the delivery workers' wake-up, #572).
const (
	NotifyAlertingLease NotifyChannel = "dash_alerting_lease"
	NotifyAlertingRules NotifyChannel = "dash_alerting_rules"
	NotifyDeliveryJobs  NotifyChannel = "dash_delivery_jobs"
)

// The evaluator's rows (#569, T11 §4.6, §4.13.1). Times are UTC; nullable columns are pointers.

// EvalRuleRef is one live rule as rules_for_eval lists it across organisations: its head version,
// its metadata and the last evaluated tick (zero when never evaluated).
type EvalRuleRef struct {
	Org       OrgID
	ID        uuid.UUID
	UID       string
	Version   int64
	Paused    bool
	OwnerSA   uuid.UUID
	OwnerTeam *uuid.UUID
	LastEval  time.Time
}

// InstanceKey identifies an instance of a rule: its labels_hash (8 bytes).
type InstanceKey struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
}

// RuleTick is what a tick reads of its rule as it starts: its pause flag (#616), its evaluation epoch (#682), Fresh when it was
// deleted and brought back and no tick has run since, and Back: when it was last brought back or, if that is later, just after its newest
// resume, by the database's clock (zero for neither).
type RuleTick struct {
	Paused bool
	Epoch  int64
	Fresh  bool
	Back   time.Time
}

// EvalMark is a rule's last evaluated tick and its status (ok, error or noData).
type EvalMark struct {
	Rule   uuid.UUID
	At     time.Time
	Status string
	// Epoch is the rule's eval_epoch as the tick started (#682): the mark moves only while the
	// rule's epoch is still it (a restore bumps it); -1 skips the check (the unit fakes).
	Epoch int64
	// Settle reports that the tick ran unpaused and left no instance Paused or awaiting damping
	// confirmation: it settles the rule's resumed pause spans (#616).
	Settle bool
	// SettleAt is when it does: at the tick, or just after the resume when that is later but the tick read the rule after it.
	SettleAt time.Time
}

// The reasons of a missed range: the rule was not run, or its previous query had not returned.
const (
	MissedNotRun       = "notRun"
	MissedQueryRunning = "queryRunning"
)

// MissedRange is a run of missed ticks on a rule's grid: First, First+interval, …, Last; N is
// (Last − First)/interval + 1.
type MissedRange struct {
	First, Last time.Time
	N           int
	Reason      string
}

// EvalStat is one rule tick's contribution to rule_eval_stats (the row of its hour).
type EvalStat struct {
	Rule      uuid.UUID
	Hour      time.Time
	Err, Late bool
	Missed    *MissedRange
	DurMs     int64
}

// InstanceRow is an alert_instances row as the leader writes it (and, for Rule, LabelsHash,
// Placeholder, Labels, SeriesLabels, EvalState, HistorySince and IdleSince, as the evaluator reads
// it back). Labels (the series labels plus the rule's), SeriesLabels and EvalState are JSON; Flags are the DB bits (1 silenced, 2 maintenance, 3 flapping,
// 4 stale; bit 0, acked, belongs to the API and is never written by the leader).
type InstanceRow struct {
	Rule         uuid.UUID
	LabelsHash   [8]byte
	Placeholder  bool
	Labels       []byte
	SeriesLabels []byte
	State        string
	StateSince   time.Time
	ActiveAt     *time.Time
	LastEvalAt   *time.Time
	LastValue    *float64
	FiredAt      *time.Time
	ResolvedAt   *time.Time
	Flags        int16
	FlapRing     []time.Time
	EvalState    []byte
	HistorySince time.Time
	IdleSince    *time.Time
	// HistoryVersion is the rule version of the instance's last History row or carry (0 = NULL:
	// a row the previous release wrote, or none yet); CarrySince the time of its last state
	// change or carry (nil = NULL), from which the next interval carry is due (#666 §4.1).
	HistoryVersion int64
	CarrySince     *time.Time
}

// TransitionRow is an alert_transitions row (class 13). Kind is state or flag; From is nil only
// for rows the leader never writes.
type TransitionRow struct {
	At                      time.Time
	ID                      uuid.UUID
	Rule                    uuid.UUID
	RuleVersion             int64
	LabelsHash              [8]byte
	Kind                    string
	From                    *string
	To                      string
	FromSince               time.Time
	FlagsBefore, FlagsAfter int16
	ActiveAt                *time.Time
	Value, Threshold        *float64
	Severity                string
	Binding                 uuid.UUID
	Labels                  []byte
	DataStatus              string
	// StateSince, FiredAt and ResolvedAt are the instance's values as the tick upserts them
	// (#666): the state at a time reads them from the interval's opening row. The leader always
	// writes StateSince; a human row leaves the three NULL.
	StateSince          *time.Time
	FiredAt, ResolvedAt *time.Time
}

// The reasons of a carry (#666 §4.1): a new rule version with no History row this tick, or the
// carry interval since the episode start or the last carry.
const (
	CarryInterval = "interval"
	CarryRule     = "rule"
)

// CarryRow is an alert_transition_carries row (#666 §4.1): a full snapshot of a live instance as
// the tick upserts it, written so that every live interval has its opening row and its latest ack
// evidence within the state-at lookback. The ack is copied from the instance row in SQL
// (InsertCarries). No transition and no outbox event go with it.
type CarryRow struct {
	At          time.Time
	ID          uuid.UUID
	Rule        uuid.UUID
	RuleVersion int64
	LabelsHash  [8]byte
	Reason      string
	State       string
	StateSince  time.Time
	Flags       int16
	DataStatus  string
	ActiveAt    *time.Time
	FiredAt     *time.Time
	ResolvedAt  *time.Time
	Severity    string
	Labels      []byte
	Binding     uuid.UUID
}

// EventRow is an alert_events outbox row: kind transition or flag, its ADR-0073 §4 key and its
// JSON body (event body v1).
type EventRow struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	Kind       string
	IdemKey    [32]byte
	Body       []byte
}

// EvalBatch is what one fenced transaction writes for a chunk of rule ticks. Marks go first; the
// other rows are written only for the rules whose mark moved forward.
type EvalBatch struct {
	Fencing     int64
	Marks       []EvalMark
	Upserts     []InstanceRow
	Deletes     []InstanceKey
	Transitions []TransitionRow
	Events      []EventRow
	Stats       []EvalStat
	// Carries are written after the transitions (#666 §4.1); ReplayHours are the hours of the
	// batch's ticks not yet recorded in this term: the store records those of the marks that
	// moved in alert_replay_hours (and the organisation's coverage start once).
	Carries     []CarryRow
	ReplayHours []time.Time
}

// RuleReadFilter keeps the ids of the rules the caller may read (alert.rule.read, T16-036), in
// any order. Each rule is given as the read saw it (its head's owner team from the same snapshot
// as the data about to be returned, #530), so a concurrent move to another team cannot slip
// between the check and the read. The overlay read passes each batch of linked rules through it
// before any other read of them (T16-035); the rule and instance lists re-check their rows with
// it. An error fails the whole read.
type RuleReadFilter func(ctx context.Context, rc *RequestCtx, rules []RuleAuthzRef) ([]uuid.UUID, error)

// RuleIDFilter keeps the ids of the rules the caller may read: the live alert feed's filter
// (#640), which holds rule ids only. Until #393 decides its check it is AllRuleIDsReadable (D12).
type RuleIDFilter func(ctx context.Context, rc *RequestCtx, ruleIDs []uuid.UUID) ([]uuid.UUID, error)

// AllRuleIDsReadable is the RuleIDFilter of D12: every rule.
func AllRuleIDsReadable(_ context.Context, _ *RequestCtx, ruleIDs []uuid.UUID) ([]uuid.UUID, error) {
	return ruleIDs, nil
}

// AllRulesReadable is the filter of D12: the local principal reads every rule of its organisation.
func AllRulesReadable(_ context.Context, _ *RequestCtx, rules []RuleAuthzRef) ([]uuid.UUID, error) {
	ids := make([]uuid.UUID, len(rules))
	for i, r := range rules {
		ids[i] = r.ID
	}
	return ids, nil
}

// AlertOverlays is the overlay read (internal/alerting/overlays, T16-035): one JSON body per board
// (BoardAlertOverlays) or Explore query (ExploreAlertOverlays, #647) and window [from, to) holding
// every readable covering rule once. The Explore read matches the hashes (the query hashed under
// each ref A–D, T16-032) against every live rule head of the tenant binding slug (a rule without a
// tenant: the organisation's first binding). Errors: ErrNotFound (an unknown or deleted board),
// ErrScopeDenied (an unset scope), *HistoryUnavailable (503 with its reason), or a store error. A
// restricted scope answers a body without rules.
type AlertOverlays interface {
	BoardOverlays(ctx context.Context, rc *RequestCtx, boardUID string, from, to time.Time) ([]byte, error)
	ExploreOverlays(ctx context.Context, rc *RequestCtx, tenant string, hashes []string, from, to time.Time) ([]byte, error)
}
