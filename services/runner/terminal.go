package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

const maxOutput = 16 << 20

var upgrade = websocket.Upgrader{HandshakeTimeout: 5 * time.Second, WriteBufferSize: 16 << 10}

// A shell gets its own process tree, sharing only the workspace volume and
// runtime's network namespace. Removing it also stops background children.
func (r *runner) openShell(ctx context.Context, id string) (string, io.ReadWriteCloser, error) {
	s := r.workspace(id)
	s.Lock()
	defer s.Unlock()
	if len(s.sessions) >= 4 {
		return "", nil, exhausted
	}
	item, err := r.load(id)
	if err != nil {
		return "", nil, err
	}
	if item.Target != "running" {
		return "", nil, invalid
	}
	d := r.engine
	runtime, err := d.inspect(ctx, resource(id), id, "runtime")
	if err != nil {
		return "", nil, err
	}
	if runtime.status().State != "running" {
		return "", nil, invalid
	}
	if _, err = d.lookup(ctx, id, "volume"); err != nil {
		return "", nil, err
	}
	cid, err := d.create(ctx, id, "terminal", runtime.ID)
	if err != nil {
		return "", nil, err
	}
	stream, err := d.attach(ctx, cid)
	if err == nil {
		err = d.start(ctx, cid)
	}
	if err != nil {
		if stream != nil {
			_ = stream.Close()
		}
		d.cleanup(cid)
		return "", nil, err
	}
	s.sessions[cid] = true
	return cid, stream, nil
}

func (r *runner) terminal(w http.ResponseWriter, req *http.Request) {
	if !websocket.IsWebSocketUpgrade(req) {
		reject(w, invalid, nil)
		return
	}
	id := req.PathValue("id")
	ctx, cancel := context.WithTimeout(req.Context(), time.Hour)
	defer cancel()
	cid, stream, err := r.openShell(ctx, id)
	if err != nil {
		reject(w, err, nil)
		return
	}
	defer func() {
		_ = stream.Close()
		s := r.workspace(id)
		s.Lock()
		defer s.Unlock()
		if s.sessions[cid] {
			delete(s.sessions, cid)
			r.engine.cleanup(cid)
		}
	}()

	ws, err := upgrade.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	stop := context.AfterFunc(ctx, func() { _ = stream.Close() })
	defer stop()
	go func() {
		defer cancel()
		r.engine.readInput(ctx, cid, ws, stream)
	}()

	// No unbounded queue between the PTY and WebSocket. A slow reader gets
	// five seconds per write and the entire session has a finite byte budget.
	code := 1
	err = writeOutput(ws, stream)
	if err == exhausted {
		code = 137
	} else if err == io.EOF {
		exitCtx, end := context.WithTimeout(ctx, 2*time.Second)
		defer end()
		var result struct{ StatusCode int }
		if r.engine.call(exitCtx, "POST", "/containers/"+cid+"/wait?condition=not-running", nil, &result) == nil {
			code = result.StatusCode
		}
	}
	_ = ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_ = ws.WriteJSON(object{"type": "exit", "code": code})
}

func (d *docker) readInput(ctx context.Context, cid string, ws *websocket.Conn, stream io.Writer) {
	ws.SetReadLimit(64 << 10)
	for {
		_ = ws.SetReadDeadline(time.Now().Add(30 * time.Minute))
		var msg struct {
			Type string `json:"type"`
			Data string `json:"data"`
			Cols int    `json:"cols"`
			Rows int    `json:"rows"`
		}
		if ws.ReadJSON(&msg) != nil {
			return
		}
		switch msg.Type {
		case "input":
			if _, err := io.WriteString(stream, msg.Data); err != nil {
				return
			}
		case "resize":
			if msg.Cols < 1 || msg.Cols > 1000 || msg.Rows < 1 || msg.Rows > 500 {
				return
			}
			path := fmt.Sprintf("/containers/%s/resize?w=%d&h=%d", cid, msg.Cols, msg.Rows)
			resizeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			err := d.call(resizeCtx, "POST", path, nil, nil)
			cancel()
			if err != nil {
				return
			}
		default:
			return
		}
	}
}

func writeOutput(ws *websocket.Conn, stream io.Reader) error {
	buf := make([]byte, 16<<10)
	total, carry := 0, 0
	for {
		n, err := stream.Read(buf[carry:])
		total += n
		if total > maxOutput {
			return exhausted
		}
		end := carry + n
		cut := end
		// UTF-8 output can straddle two Docker reads.
		if err == nil {
			for i := end - 1; i >= max(0, end-utf8.UTFMax); i-- {
				if utf8.RuneStart(buf[i]) {
					if !utf8.FullRune(buf[i:end]) {
						cut = i
					}
					break
				}
			}
		}
		if cut > 0 {
			_ = ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if ws.WriteJSON(object{"type": "output", "data": string(buf[:cut])}) != nil {
				return unavailable
			}
		}
		if err != nil {
			return err
		}
		carry = copy(buf, buf[cut:end])
	}
}
