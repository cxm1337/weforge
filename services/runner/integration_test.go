package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// Opt-in only. Exercise a local Linux Docker daemon with a fresh workspace
// and remove exactly the volume that the test created and labelled.
func TestDockerWorkspace(t *testing.T) {
	if os.Getenv("WE_FORGE_DOCKER_TEST") != "1" {
		t.Skip("set WE_FORGE_DOCKER_TEST=1 with node:24-alpine pre-pulled")
	}
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("%x-%x-%x-%x-%x", raw[:4], raw[4:6], raw[6:8], raw[8:10], raw[10:])
	d := localDocker(rand.Text())
	r := &runner{engine: d, token: testToken, dir: t.TempDir()}
	if !d.ready(t.Context()) {
		t.Fatal("Docker or node:24-alpine unavailable")
	}
	path := "/v1/workspaces/" + id
	h := r.handler()
	srv := httptest.NewServer(h)
	defer srv.Close()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		s := r.workspace(id)
		s.Lock()
		defer s.Unlock()
		if err := r.sweep(ctx, id, s, true); err != nil {
			t.Error(err)
		}
		if err := r.stop(ctx, id); err != nil {
			t.Error(err)
		}
		volume, err := d.lookup(ctx, id, "volume")
		if err == nil {
			if err = d.call(ctx, "DELETE", "/volumes/"+volume.Name, nil, nil); err != nil {
				t.Error(err)
			}
		} else if err != missing {
			t.Error(err)
		}
	})
	cmd := testCommand(1)
	*cmd.Files[0].Content = `import http from "node:http";
http.createServer((req,res)=>res.end("preview-ready")).listen(3000,"0.0.0.0");`
	start := func(c command) status {
		t.Helper()
		var result status
		buf := invoke(t, h, "POST", path, testToken, c, 200)
		if err := json.Unmarshal(buf, &result); err != nil || result.State != "running" || result.PreviewPort < 1024 {
			t.Fatalf("start: %s (%v)", buf, err)
		}
		return result
	}
	initial := start(cmd)
	if result := start(cmd); result != initial {
		t.Fatal("retry replaced runtime")
	}
	ws := dialTerminal(t, srv.URL, id)
	if err := ws.WriteJSON(object{"type": "resize", "cols": 80, "rows": 24}); err != nil {
		t.Fatal(err)
	}
	if err := ws.WriteJSON(object{"type": "input", "data": "printf '\\n// changed' >> src/app.mjs && node src/app.mjs\r"}); err != nil {
		t.Fatal(err)
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/", initial.PreviewPort)
	client := http.Client{Timeout: time.Second}
	ready := false
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); {
		resp, err := client.Get(url)
		if err == nil {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 50))
			_ = resp.Body.Close()
			if string(body) == "preview-ready" {
				ready = true
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !ready {
		t.Fatal("project did not serve its registered preview port")
	}
	changed := invoke(t, h, "GET", path+"/changes", testToken, nil, 200)
	if !strings.Contains(string(changed), "// changed") {
		t.Fatalf("missing terminal edit: %s", changed)
	}

	stop := testCommand(2)
	stop.Action = "stop"
	stop.Files = nil
	invoke(t, h, "POST", path, testToken, stop, 200)
	invoke(t, h, "GET", path+"/changes", testToken, nil, 200)
	cmd.Key = testCommand(3).Key
	cmd.Sequence = 3
	invoke(t, h, "POST", path, testToken, cmd, 409)
	cmd.Key = testCommand(4).Key
	cmd.Sequence = 4
	cmd.Files[0].AcceptDigest = hash([]byte(*cmd.Files[0].Content + "\n// changed"))
	start(cmd)
	if got := string(invoke(t, h, "GET", path+"/changes", testToken, nil, 200)); strings.TrimSpace(got) != `{"files":[]}` {
		t.Fatal("accepted content still reported as a conflict")
	}
}
