package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Exercise real HTTP upgrades, Docker stream framing and session cleanup
// without executing user code or requiring a daemon on developer machines.
type simulatedEngine struct {
	sync.Mutex
	resources                 map[string]resourceInfo
	created, runtimeCount     int
	volume, network           resourceInfo
	conflicts                 []change
	resized, paused, unpaused bool
	oom                       bool
}

func (e *simulatedEngine) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	path := strings.TrimPrefix(req.URL.Path, apiVersion)
	e.Lock()
	defer e.Unlock()
	write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	missing := func() { http.NotFound(w, req) }
	switch path {
	case "/images/" + image + "/json":
		write(object{})
	case "/volumes/create", "/networks/create":
		var info resourceInfo
		_ = json.NewDecoder(req.Body).Decode(&info)
		if path == "/volumes/create" {
			e.volume = info
		} else {
			info.ID = "network"
			e.network = info
		}
		write(info)
	case "/volumes/" + resource(testWorkspace):
		if e.volume.Name == "" {
			missing()
			return
		}
		write(e.volume)
	case "/networks/" + resource(testWorkspace):
		if e.network.Name == "" {
			missing()
			return
		}
		write(e.network)
	case "/networks/network":
		e.network = resourceInfo{}
		w.WriteHeader(204)
	case "/networks":
		if e.network.Name != "" {
			write([]resourceInfo{e.network})
		} else {
			write([]resourceInfo{})
		}
	case "/containers/json":
		list := []resourceInfo{}
		for _, c := range e.resources {
			list = append(list, c)
		}
		write(list)
	case "/containers/create":
		e.created++
		var c resourceInfo
		_ = json.NewDecoder(req.Body).Decode(&c)
		c.ID = fmt.Sprintf("container_%d", e.created)
		if c.Labels[kindLabel] == "runtime" {
			e.runtimeCount++
			c.Name = resource(testWorkspace)
		}
		e.resources[c.ID] = c
		write(c)
	case "/containers/" + resource(testWorkspace) + "/json":
		for _, c := range e.resources {
			if c.Name == resource(testWorkspace) {
				write(object{
					"Id": c.ID, "Config": object{"Labels": c.Labels},
					"State":           object{"Running": !e.oom, "OOMKilled": e.oom},
					"NetworkSettings": object{"Ports": object{servicePort: []object{{"HostIp": "127.0.0.1", "HostPort": "53771"}}}},
				})
				return
			}
		}
		missing()
	default:
		ref, op, _ := strings.Cut(strings.TrimPrefix(path, "/containers/"), "/")
		c, ok := e.resources[ref]
		if !ok {
			missing()
			return
		}
		switch op {
		case "start":
			w.WriteHeader(204)
		case "resize":
			e.resized = req.URL.Query().Get("w") == "80" && req.URL.Query().Get("h") == "24"
			w.WriteHeader(200)
		case "pause":
			e.paused = true
			w.WriteHeader(204)
		case "unpause":
			e.unpaused = true
			w.WriteHeader(204)
		case "wait":
			write(object{"StatusCode": 7})
		case "attach":
			conn, rw, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n")
			_ = rw.Flush()
			go e.attach(conn, rw, c.Labels[kindLabel])
		case "":
			if req.Method != "DELETE" {
				missing()
				return
			}
			delete(e.resources, ref)
			w.WriteHeader(204)
		default:
			missing()
		}
	}
}

func (e *simulatedEngine) attach(conn net.Conn, rw *bufio.ReadWriter, kind string) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	line, err := rw.ReadString('\n')
	if err != nil {
		return
	}
	if kind == "terminal" {
		// Split a UTF-8 rune over a network boundary.
		_, _ = conn.Write([]byte(line[:1]))
		_, _ = conn.Write([]byte(line[1:]))
		return
	}
	var plan object
	if json.Unmarshal([]byte(line), &plan) != nil || plan["manifest"] == nil {
		return
	}
	e.Lock()
	defer e.Unlock()
	data, _ := json.Marshal(object{"files": e.conflicts})
	for _, part := range [][]byte{data[:3], data[3:]} {
		frame := []byte{1, 0, 0, 0, 0, 0, 0, 0}
		binary.BigEndian.PutUint32(frame[4:], uint32(len(part)))
		_, _ = conn.Write(append(frame, part...))
	}
}

func fixture(t *testing.T) (*runner, *simulatedEngine) {
	t.Helper()
	e := &simulatedEngine{resources: map[string]resourceInfo{}, conflicts: []change{}}
	srv := httptest.NewServer(e)
	t.Cleanup(srv.Close)
	d := localDocker("test-owner")
	d.client.Transport.(*http.Transport).DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}
	return &runner{engine: d, dir: t.TempDir(), token: testToken}, e
}

func TestLifecycleAndConflict(t *testing.T) {
	r, e := fixture(t)
	h := r.handler()
	invoke(t, h, "GET", "/readyz", "", nil, 200)
	command := func(c command, code int) string {
		return string(invoke(t, h, "POST", testPath, testToken, c, code))
	}
	if got := string(invoke(t, h, "GET", testPath, testToken, nil, 200)); !strings.Contains(got, "stopped") {
		t.Fatal(got)
	}
	c := testCommand(1)
	if got := command(c, 200); !strings.Contains(got, `"previewPort":53771`) {
		t.Fatal(got)
	}
	command(c, 200)
	*c.Files[0].Content = "different"
	command(c, 409)
	command(testCommand(2), 200)
	e.Lock()
	if e.runtimeCount != 1 {
		t.Errorf("created %d runtimes", e.runtimeCount)
	}
	e.conflicts = []change{{identity: c.Files[0].identity, Content: "external"}}
	e.Unlock()
	if got := command(testCommand(3), 409); !strings.Contains(got, "external") {
		t.Fatal(got)
	}
	if got := string(invoke(t, h, "GET", testPath+"/changes", testToken, nil, 200)); !strings.Contains(got, "external") {
		t.Fatal(got)
	}
	e.Lock()
	e.conflicts = []change{}
	e.oom = true
	e.Unlock()
	if got := string(invoke(t, h, "GET", testPath, testToken, nil, 200)); !strings.Contains(got, "OOM_KILLED") {
		t.Fatal(got)
	}
	stop := testCommand(4)
	stop.Action = "stop"
	stop.Files = nil
	command(stop, 200)
	command(stop, 200)
	command(testCommand(2), 409)
	e.Lock()
	defer e.Unlock()
	if e.volume.Name == "" || len(e.resources) != 0 || e.network.Name != "" {
		t.Fatal("stop did not release transient resources and retain the volume")
	}
}

func TestOwnershipAndReaping(t *testing.T) {
	r, e := fixture(t)
	ctx := context.Background()
	e.resources["foreign"] = resourceInfo{ID: "foreign", Labels: map[string]string{workspaceLabel: testWorkspace, kindLabel: "terminal", ownerLabel: "somebody-else"}}
	e.resources["orphan"] = resourceInfo{ID: "orphan", Labels: r.engine.labels(testWorkspace, "terminal")}
	e.volume = resourceInfo{Name: resource(testWorkspace)}
	r.reap(ctx)
	invoke(t, r.handler(), "POST", testPath, testToken, testCommand(1), 403)
	e.Lock()
	defer e.Unlock()
	if _, ok := e.resources["foreign"]; !ok || len(e.resources) != 1 {
		t.Fatal("orphan collection touched foreign resources")
	}
	if e.created != 0 {
		t.Fatal("attached a volume without ownership labels")
	}
}

func TestRecoverInterruptedStop(t *testing.T) {
	r, e := fixture(t)
	id := testWorkspace
	c := testCommand(2)
	c.Action = "stop"
	c.Files = nil
	item := record{Sequence: c.Sequence, Key: c.Key, Fingerprint: c.fingerprint(), Target: "stopped"}
	if err := r.store(id, item); err != nil {
		t.Fatal(err)
	}
	e.network = resourceInfo{ID: "network", Name: resource(id), Labels: r.engine.labels(id, "network")}
	r.reap(t.Context())
	recovered, err := r.load(id)
	if err != nil || !recovered.Done {
		t.Fatalf("interrupted stop was not recovered: %v", err)
	}
	e.Lock()
	defer e.Unlock()
	if e.network.Name != "" {
		t.Fatal("orphaned network still exists")
	}
}

func TestConcurrentStartAndDisconnect(t *testing.T) {
	r, e := fixture(t)
	results := make(chan error, 6)
	for range cap(results) {
		go func() {
			c := testCommand(1)
			state, _, err := r.apply(t.Context(), testWorkspace, &c)
			if err == nil && state.State != "running" {
				err = invalid
			}
			results <- err
		}()
	}
	for range cap(results) {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	e.Lock()
	if e.runtimeCount != 1 || e.created != 2 {
		t.Error("a retry launched additional containers")
	}
	e.Unlock()
	srv := httptest.NewServer(r.handler())
	defer srv.Close()
	ws := dialTerminal(t, srv.URL, testWorkspace)
	_ = ws.Close()
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		e.Lock()
		remaining := len(e.resources)
		e.Unlock()
		if remaining == 1 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("closing the WebSocket did not remove the shell container")
}

func dialTerminal(t *testing.T, url, id string) *websocket.Conn {
	t.Helper()
	header := http.Header{"Authorization": []string{"Bearer " + testToken}}
	ws, res, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(url, "http")+"/v1/workspaces/"+id+"/terminal", header)
	if err != nil {
		t.Fatalf("terminal: %v, response %v", err, res)
	}
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	t.Cleanup(func() { _ = ws.Close() })
	return ws
}

func TestTerminalAttachResizeAndExit(t *testing.T) {
	r, e := fixture(t)
	h := r.handler()
	invoke(t, h, "POST", testPath, testToken, testCommand(1), 200)
	srv := httptest.NewServer(h)
	defer srv.Close()
	ws := dialTerminal(t, srv.URL, testWorkspace)
	invoke(t, h, "GET", testPath+"/changes", testToken, nil, 200)
	if err := ws.WriteJSON(object{"type": "resize", "cols": 80, "rows": 24}); err != nil {
		t.Fatal(err)
	}
	if err := ws.WriteJSON(object{"type": "input", "data": "你好\n"}); err != nil {
		t.Fatal(err)
	}
	var output string
	for {
		var msg struct {
			Type, Data string
			Code       int
		}
		if err := ws.ReadJSON(&msg); err != nil {
			t.Fatal(err)
		}
		if msg.Type == "exit" {
			if msg.Code != 7 || output != "你好\n" {
				t.Fatalf("unexpected output %q, exit %d", output, msg.Code)
			}
			break
		}
		output += msg.Data
	}
	for timeout := time.Now().Add(2 * time.Second); time.Now().Before(timeout); {
		e.Lock()
		done := e.paused && e.unpaused && e.resized && len(e.resources) == 1
		e.Unlock()
		if done {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("terminal did not resize, resume and clean up")
}
