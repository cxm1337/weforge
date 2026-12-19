package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxFiles = 256
	maxText  = 4 << 20
	// A byte may be encoded as six JSON characters. Leave room for metadata.
	maxMessage = 6*maxText + 2<<20
)

type failure string

func (e failure) Error() string { return string(e) }

const (
	unavailable failure = "UNAVAILABLE"
	forbidden   failure = "FORBIDDEN"
	invalid     failure = "INVALID_STATE"
	conflict    failure = "CONFLICT"
	exhausted   failure = "RESOURCE_EXHAUSTED"
)

func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func reject(w http.ResponseWriter, err error, files []change) {
	code, status := unavailable, http.StatusServiceUnavailable
	switch err {
	case forbidden:
		code, status = forbidden, http.StatusForbidden
	case invalid:
		code, status = invalid, http.StatusBadRequest
	case conflict:
		code, status = conflict, http.StatusConflict
	case exhausted:
		code, status = exhausted, http.StatusInsufficientStorage
	}
	respond(w, status, struct {
		Code  failure  `json:"code"`
		Files []change `json:"files,omitempty"`
	}{code, files})
}

type status struct {
	State       string `json:"state"`
	PreviewPort int    `json:"previewPort,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

// Contents travel over the authenticated channel and Docker stdin only.
// A manifest records the last successfully applied version and its hash.
type identity struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Revision string `json:"revision"`
}

type entry struct {
	identity
	Digest string `json:"digest"`
}

type source struct {
	identity
	Content      *string `json:"content"`
	AcceptDigest string  `json:"acceptDigest,omitempty"`
}

type acceptance struct {
	ID           string `json:"id"`
	AcceptDigest string `json:"acceptDigest"`
}

type change struct {
	identity
	Content   string `json:"content"`
	Deleted   bool   `json:"deleted,omitempty"`
	Untracked bool   `json:"untracked,omitempty"`
}

type command struct {
	Action     string       `json:"action"`
	Generation int64        `json:"generation"`
	Sequence   int64        `json:"operationSequence"`
	RequestID  string       `json:"requestId"`
	Key        string       `json:"idempotencyKey"`
	Files      []source     `json:"files"`
	Accepted   []acceptance `json:"accepted,omitempty"`
}

var (
	uuid     = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	revision = regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`)
	digest   = regexp.MustCompile(`^([a-f0-9]{64}|deleted)$`)
	drive    = regexp.MustCompile(`^[A-Za-z]:`)
)

func safePath(name string) bool {
	if len(name) > 512 || !utf8.ValidString(name) || drive.MatchString(name) || strings.Contains(name, "\\") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if part == "" || part == "." || part == ".." || strings.TrimSpace(part) != part || len(part) > 255 {
			return false
		}
	}
	return true
}

func (c *command) validate() error {
	if !uuid.MatchString(c.RequestID) || !uuid.MatchString(c.Key) || c.Generation != 1 || c.Sequence < 1 || c.Sequence > 1<<53-1 {
		return invalid
	}
	if len(c.Files) > maxFiles || len(c.Accepted) > maxFiles {
		return exhausted
	}
	switch c.Action {
	case "stop":
		if len(c.Files) != 0 || len(c.Accepted) != 0 {
			return invalid
		}
		return nil
	case "start":
		if c.Files == nil {
			return invalid
		}
	default:
		return invalid
	}
	total := 0
	ids, names := map[string]bool{}, map[string]bool{}
	for _, f := range c.Files {
		if !uuid.MatchString(f.ID) || ids[f.ID] || !safePath(f.Name) || names[f.Name] || !revision.MatchString(f.Revision) || f.Content == nil ||
			(f.AcceptDigest != "" && !digest.MatchString(f.AcceptDigest)) {
			return invalid
		}
		ids[f.ID], names[f.Name] = true, true
		total += len(*f.Content)
		if total > maxText {
			return exhausted
		}
	}
	for name := range names {
		for parent := path.Dir(name); parent != "."; parent = path.Dir(parent) {
			if names[parent] {
				return invalid
			}
		}
	}
	for _, a := range c.Accepted {
		if ids[a.ID] || !uuid.MatchString(a.ID) || !digest.MatchString(a.AcceptDigest) {
			return invalid
		}
		ids[a.ID] = true
	}
	return nil
}

func (c *command) decode(w http.ResponseWriter, r *http.Request) error {
	body := http.MaxBytesReader(w, r.Body, maxMessage)
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(c); err != nil {
		var large *http.MaxBytesError
		if errors.As(err, &large) {
			return exhausted
		}
		return invalid
	}
	if dec.Decode(new(any)) != io.EOF {
		return invalid
	}
	return c.validate()
}

func hash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (c command) fingerprint() string {
	c.RequestID = "" // A network retry can have its own correlation ID.
	data, _ := json.Marshal(c)
	return hash(data)
}

func (c *command) manifest() []entry {
	files := make([]entry, 0, len(c.Files))
	for _, f := range c.Files {
		files = append(files, entry{f.identity, hash([]byte(*f.Content))})
	}
	return files
}
