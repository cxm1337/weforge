package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"time"
)

//go:embed workspace.cjs
var workspaceJS string

// Attach before starting so the first prompt and output cannot be lost.
// The daemon upgrades this request to a full duplex byte stream.
func (d *docker) attach(ctx context.Context, cid string) (io.ReadWriteCloser, error) {
	url := "http://docker" + apiVersion + "/containers/" + cid + "/attach?stream=1&stdin=1&stdout=1&stderr=1"
	req, err := http.NewRequestWithContext(ctx, "POST", url, nil)
	if err != nil {
		return nil, invalid
	}
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "tcp")
	res, err := d.client.Do(req)
	if err != nil {
		return nil, unavailable
	}
	stream, ok := res.Body.(io.ReadWriteCloser)
	if res.StatusCode != http.StatusSwitchingProtocols || !ok {
		_ = res.Body.Close()
		return nil, unavailable
	}
	return stream, nil
}

// Non-TTY Docker streams use an 8-byte header for each stdout/stderr
// frame. Do not copy container diagnostics or source text into Runner logs.
func readChanges(in io.Reader) ([]change, error) {
	var out bytes.Buffer
	var frame [8]byte
	for {
		_, err := io.ReadFull(in, frame[:])
		if err == io.EOF {
			break
		}
		if err != nil || frame[0] != 1 {
			return nil, unavailable
		}
		n := int64(binary.BigEndian.Uint32(frame[4:]))
		if n > maxMessage-int64(out.Len()) {
			return nil, exhausted
		}
		if _, err = io.CopyN(&out, in, n); err != nil {
			return nil, unavailable
		}
	}
	var result struct {
		Files []change `json:"files"`
		Code  failure  `json:"code"`
	}
	if err := json.Unmarshal(out.Bytes(), &result); err != nil {
		return nil, unavailable
	}
	switch result.Code {
	case invalid, exhausted:
		return nil, result.Code
	}
	if result.Code != "" || result.Files == nil || len(result.Files) > maxFiles {
		return nil, unavailable
	}
	return result.Files, nil
}

func (d *docker) cleanup(cid string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := d.remove(ctx, cid); err != nil {
		log.Printf("could not remove managed sidecar %s", cid)
	}
}

// Pausing the only possible writers makes lstat and replacement one
// operation with respect to terminals, including their child processes.
func (d *docker) sync(ctx context.Context, id string, manifest []entry, c *command, sessions map[string]bool) ([]change, error) {
	cid, err := d.create(ctx, id, "sync", "")
	if err != nil {
		return nil, err
	}
	var paused []string
	defer func() {
		// Stop the writer before releasing any terminals, including when
		// the HTTP client disappeared halfway through a synchronization.
		d.cleanup(cid)
		for _, session := range paused {
			release, stop := context.WithTimeout(context.Background(), 3*time.Second)
			err := d.call(release, "POST", "/containers/"+session+"/unpause", nil, nil)
			stop()
			if err != nil {
				// Don't leave a permanently frozen shell or preview behind.
				d.cleanup(session)
			}
		}
	}()
	stream, err := d.attach(ctx, cid)
	if err != nil {
		return nil, err
	}
	defer stream.Close()
	cancel := context.AfterFunc(ctx, func() { _ = stream.Close() })
	defer cancel()
	if err = d.start(ctx, cid); err != nil {
		return nil, err
	}

	for session := range sessions {
		paused = append(paused, session)
		if err = d.call(ctx, "POST", "/containers/"+session+"/pause", nil, nil); err != nil {
			return nil, unavailable
		}
	}

	if manifest == nil {
		manifest = []entry{}
	}
	message := object{"manifest": manifest}
	if c != nil {
		message["files"] = c.Files
		message["accepted"] = c.Accepted
	}
	if err = json.NewEncoder(stream).Encode(message); err != nil {
		return nil, unavailable
	}
	return readChanges(stream)
}
