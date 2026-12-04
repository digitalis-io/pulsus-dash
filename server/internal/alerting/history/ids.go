package history

import (
	"errors"

	"github.com/google/uuid"
)

// errNoInstance is an instance id that does not open under the rule's key.
var errNoInstance = errors.New("history: unknown instance")

// instanceID is the opaque id of an instance (stub).
func instanceID(_ []byte, _ uuid.UUID, _ [8]byte) string { return "" }

// parseInstanceID opens an instance id (stub).
func parseInstanceID(_ []byte, _ uuid.UUID, _ string) ([8]byte, error) {
	return [8]byte{}, errNoInstance
}
