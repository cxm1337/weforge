package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// Record the operation fence before changing Docker resources. An
// interrupted operation may be retried, but older snapshots cannot be
// applied after it. Never write project text or session tokens here.
type record struct {
	Sequence    int64   `json:"operationSequence"`
	Key         string  `json:"idempotencyKey"`
	Fingerprint string  `json:"fingerprint"`
	Target      string  `json:"target"`
	Done        bool    `json:"done"`
	Files       []entry `json:"manifest"`
}

func (r *record) check(c *command) error {
	if c.Sequence < r.Sequence || (c.Sequence == r.Sequence && c.fingerprint() != r.Fingerprint) ||
		(c.Sequence != r.Sequence && c.Key == r.Key) {
		return conflict
	}
	previous := make(map[string]string, len(r.Files))
	for _, f := range r.Files {
		previous[f.ID] = f.Revision
	}
	for _, f := range c.Files {
		rev := previous[f.ID]
		if len(f.Revision) < len(rev) || (len(f.Revision) == len(rev) && f.Revision < rev) {
			return conflict
		}
	}
	return nil
}

func (r *runner) load(id string) (record, error) {
	var item record
	data, err := os.ReadFile(filepath.Join(r.dir, id+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return item, nil
	}
	if err != nil || json.Unmarshal(data, &item) != nil || item.Sequence < 1 ||
		(item.Target != "running" && item.Target != "stopped") || !uuid.MatchString(item.Key) {
		return record{}, unavailable
	}
	for _, e := range item.Files {
		if !uuid.MatchString(e.ID) || !safePath(e.Name) || !digest.MatchString(e.Digest) || !revision.MatchString(e.Revision) {
			return record{}, unavailable
		}
	}
	return item, nil
}

func (r *runner) store(id string, item record) error {
	tmp, err := os.CreateTemp(r.dir, ".state-")
	if err != nil {
		return unavailable
	}
	defer os.Remove(tmp.Name())
	if err = json.NewEncoder(tmp).Encode(item); err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err != nil || closeErr != nil || os.Rename(tmp.Name(), filepath.Join(r.dir, id+".json")) != nil {
		return unavailable
	}
	return nil
}
