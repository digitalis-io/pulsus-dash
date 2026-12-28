package core

import (
	"context"
	"time"
)

// The bounds of an import's record (#888); the keys of one lookup and the boards of its answer.
const (
	ImportKeyMax    = 200
	ImportNameMax   = 200
	ImportReportMax = 512 << 10
	ImportKeysMax   = 200
	ImportBoardsMax = 1000
)

// BoardImport is where an imported board came from (#888, SRF-025): the key and the SHA-256 of the source's
// board, its name, the version of the converter, and the report, a JSON object that nothing here reads. Again
// lets a create make another board of a key that has one.
type BoardImport struct {
	Key, Name string
	Hash      [32]byte
	Converter int64
	Report    []byte
	Again     bool
	// UID is the uid that the caller asks for, "" for one the service makes.
	UID string
}

// ImportedBoard is a live board of a lookup. Edited: its head is not the version its newest record is about.
type ImportedBoard struct {
	Key        string
	Hash       []byte
	Converter  int64
	UID, Title string
	Folder     string
	ETag       int64
	Edited     bool
}

// ImportRecord is a board's newest record.
type ImportRecord struct {
	Version   int64
	Key, Name string
	Converter int64
	CreatedAt time.Time
	Report    []byte
}

// ImportedError refuses a create: the caller already has a board of the key in that area.
type ImportedError struct{ UID string }

func (e *ImportedError) Error() string { return "this board is imported already" }

// ImportEditedError refuses a replace: the board's head is not the version of its newest record, or it has
// none. Current is the head.
type ImportEditedError struct{ Current Board }

func (e *ImportEditedError) Error() string { return "board edited since its import" }

// ImportKeyError refuses a replace: the board's record is of another source board.
type ImportKeyError struct{}

func (e *ImportKeyError) Error() string { return "this board was imported from another source board" }

// BoardImports is the import half of the boards service. A record of a board moved to Shared from before that
// move is there for its author alone (IA-029).
type BoardImports interface {
	// ImportBoard is CreateBoardIn with a record, both or neither; or a *ImportedError.
	// Its uid is i.UID when that is set.
	ImportBoard(ctx context.Context, rc *RequestCtx, spec []byte, folder string, i BoardImport) (Board, error)
	// ReplaceImport is SaveBoard with a record of the same key, for a board nobody edited since its import; or
	// a *ImportKeyError or a *ImportEditedError. An unchanged spec writes neither version nor record.
	ReplaceImport(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64, spec []byte, message string, i BoardImport) (SaveResult, error)
	// LookupImports is at most ImportBoardsMax boards of the keys, by key, then uid.
	LookupImports(ctx context.Context, rc *RequestCtx, keys []string) ([]ImportedBoard, error)
	// ImportReport is ErrNotFound for a board without a record too.
	ImportReport(ctx context.Context, rc *RequestCtx, uid string) (ImportRecord, error)
}
