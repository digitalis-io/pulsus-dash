package history

import (
	"encoding/json"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The feed row's encoder (#670 §3.3): byte-identical to json.Marshal of the AlertFeedRow image
// (feedRowJSON in the tests), without reflection. Field order is the image's, the optional
// pointers are omitted when nil, nil flags and labels are null, labels are sorted by key and a
// string is escaped as encoding/json escapes it (HTML characters, U+2028 and U+2029 and invalid
// UTF-8 included).

// appendJSONString appends s as a JSON string: verbatim when every byte is printable ASCII other
// than '"', '\\', '<', '>' and '&', else as json.Marshal writes it.
func appendJSONString(b []byte, s string) []byte {
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x20 || c > 0x7e || c == '"' || c == '\\' || c == '<' || c == '>' || c == '&' {
			q, _ := json.Marshal(s) // a string always encodes
			return append(b, q...)
		}
	}
	b = append(b, '"')
	b = append(b, s...)
	return append(b, '"')
}

func appendMs(b []byte, name string, t *time.Time) []byte {
	if t == nil {
		return b
	}
	b = append(b, name...)
	return strconv.AppendInt(b, t.UnixMilli(), 10)
}

func appendUUID(b []byte, name string, u *uuid.UUID) []byte {
	if u == nil {
		return b
	}
	b = append(b, name...)
	b = append(b, '"')
	b = append(b, u.String()...)
	return append(b, '"')
}

// appendFeedRow appends i's feed row (AlertFeedRow) to b.
func appendFeedRow(b []byte, i core.AlertInstance) []byte {
	b = append(b, `{"rule":`...)
	b = appendJSONString(b, i.Rule)
	b = append(b, `,"instance":`...)
	b = appendJSONString(b, i.Instance)
	b = append(b, `,"isPlaceholder":`...)
	b = strconv.AppendBool(b, i.IsPlaceholder)
	b = append(b, `,"state":`...)
	b = appendJSONString(b, i.State)
	b = append(b, `,"since":`...)
	b = strconv.AppendInt(b, i.Since.UnixMilli(), 10)
	b = appendMs(b, `,"activeAt":`, i.ActiveAt)
	b = appendMs(b, `,"firedAt":`, i.FiredAt)
	b = appendMs(b, `,"resolvedAt":`, i.ResolvedAt)
	b = appendMs(b, `,"lastEvalAt":`, i.LastEvalAt)
	if v := numText(i.Value); v != nil {
		b = append(b, `,"value":`...)
		b = appendJSONString(b, *v)
	}
	b = append(b, `,"flags":`...)
	if i.Flags == nil {
		b = append(b, "null"...)
	} else {
		b = append(b, '[')
		for k, f := range i.Flags {
			if k > 0 {
				b = append(b, ',')
			}
			b = appendJSONString(b, f)
		}
		b = append(b, ']')
	}
	b = append(b, `,"dataStatus":`...)
	b = appendJSONString(b, i.DataStatus)
	b = append(b, `,"severity":`...)
	b = appendJSONString(b, i.Severity)
	b = appendUUID(b, `,"entityId":`, i.EntityID)
	b = appendUUID(b, `,"ackedBy":`, i.AckedBy)
	if i.AckedByName != "" {
		b = append(b, `,"ackedByName":`...)
		b = appendJSONString(b, i.AckedByName)
	}
	b = appendMs(b, `,"ackedAt":`, i.AckedAt)
	b = append(b, `,"labels":`...)
	if i.Labels == nil {
		b = append(b, "null"...)
	} else {
		keys := make([]string, 0, len(i.Labels))
		for k := range i.Labels {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		b = append(b, '{')
		for k, key := range keys {
			if k > 0 {
				b = append(b, ',')
			}
			b = appendJSONString(b, key)
			b = append(b, ':')
			b = appendJSONString(b, i.Labels[key])
		}
		b = append(b, '}')
	}
	if i.Incident != "" {
		b = append(b, `,"incident":`...)
		b = appendJSONString(b, i.Incident)
	}
	return append(b, '}')
}

// EncodeFeedRow is a feed row's JSON (AlertFeedRow). It never fails; the error is kept for its
// callers.
func EncodeFeedRow(i core.AlertInstance) (json.RawMessage, error) {
	return appendFeedRow(nil, i), nil
}
