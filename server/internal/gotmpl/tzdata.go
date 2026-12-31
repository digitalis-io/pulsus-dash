package gotmpl

//go:generate sh -c "cp \"$(go env GOROOT)/lib/time/zoneinfo.zip\" tzdata/zoneinfo.zip"

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"errors"
	"io"
	"sync"
	"time"
)

// The time zones of tz come only from the zone database embedded here (a copy of the Go
// toolchain's lib/time/zoneinfo.zip, refreshed by go generate): never the host's files or the
// ZONEINFO and TZ variables, so a render is the same on every host (determinism, #573 §4.2).
// Locations are loaded once per process; tz charges tzCharge per call.

//go:embed tzdata/zoneinfo.zip
var zoneZip []byte

// tzCharge is what one tz call charges.
const tzCharge = 4 << 10

var (
	zoneOnce  sync.Once
	zoneFiles map[string]*zip.File
	zoneErr   error
	zoneMu    sync.Mutex
	zoneCache = map[string]*time.Location{}
)

var errZone = errors.New("gotmpl: unknown time zone")

// Zone is the location name of the embedded zone database, the same on every host and replica; an error for "" and an
// unknown name.
func Zone(name string) (*time.Location, error) {
	if name == "" {
		return nil, errZone
	}
	return zone(name)
}

// zone returns the embedded location name ("UTC" included).
func zone(name string) (*time.Location, error) {
	if name == "UTC" || name == "" {
		return time.UTC, nil
	}
	zoneOnce.Do(func() {
		r, err := zip.NewReader(bytes.NewReader(zoneZip), int64(len(zoneZip)))
		if err != nil {
			zoneErr = err
			return
		}
		zoneFiles = make(map[string]*zip.File, len(r.File))
		for _, f := range r.File {
			zoneFiles[f.Name] = f
		}
	})
	if zoneErr != nil {
		return nil, zoneErr
	}
	zoneMu.Lock()
	defer zoneMu.Unlock()
	if loc, ok := zoneCache[name]; ok {
		return loc, nil
	}
	f, ok := zoneFiles[name]
	if !ok {
		return nil, errZone
	}
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer func() { _ = rc.Close() }()
	data, err := io.ReadAll(io.LimitReader(rc, 1<<20))
	if err != nil {
		return nil, err
	}
	loc, err := time.LoadLocationFromTZData(name, data)
	if err != nil {
		return nil, err
	}
	zoneCache[name] = loc
	return loc, nil
}
