package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	testWorkspace = "af942643-4527-4e16-ad94-5336fa2d0b2a"
	testPath      = "/v1/workspaces/" + testWorkspace
	testToken     = "isolated-test-runner"
)

func testCommand(sequence int64) command {
	text := "console.log('workspace-only content')"
	return command{
		Action: "start", Generation: 1, Sequence: sequence,
		Key:       fmt.Sprintf("0fb4fcbf-ab73-4429-a385-%012d", sequence),
		RequestID: "973b92a6-e4b3-4f4f-ba9a-3ca85658b017",
		Files: []source{{
			identity: identity{ID: "be922b9a-2906-4d02-975d-fb595d2a249d", Name: "src/app.mjs", Revision: "1"},
			Content:  &text,
		}},
	}
}

func invoke(t *testing.T, h http.Handler, method, path, token string, body any, code int) []byte {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(method, path, bytes.NewReader(data))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != code {
		t.Fatalf("%s %s: got %d %q, want %d", method, path, w.Code, w.Body.String(), code)
	}
	return w.Body.Bytes()
}

func TestAuthorizationAndRequests(t *testing.T) {
	r := &runner{}
	h := r.handler()
	invoke(t, h, "GET", "/healthz", "", nil, 200)
	invoke(t, h, "GET", "/readyz", "", nil, 200)
	invoke(t, h, "GET", testPath, "", nil, 503)
	r.token = testToken
	for _, p := range []string{testPath, testPath + "/changes", testPath + "/terminal"} {
		invoke(t, h, "GET", p, "", nil, 403)
		invoke(t, h, "GET", p, "wrong", nil, 403)
	}
	req := httptest.NewRequest("GET", testPath, nil)
	req.Header.Set("Origin", "http://localhost")
	req.Header.Set("Authorization", "Bearer "+testToken)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 403 {
		t.Fatalf("browser-origin request accepted: %d", rec.Code)
	}
	invoke(t, h, "GET", "/v1/workspaces/not-an-id", testToken, nil, 400)
	invoke(t, h, "POST", testPath, testToken, object{"image": "custom:version"}, 400)
	invoke(t, h, "POST", testPath, testToken, object{"containerId": "arbitrary"}, 400)
	invoke(t, h, "GET", testPath+"/terminal", testToken, nil, 400)
	for _, name := range []string{"", "..", ".", "/abs", "a/b/..", "nested\\path", "C:/dir/file", "../test", "a//b", "a/ b", "\x7f", "a\x00b", strings.Repeat("测", 86)} {
		c := testCommand(1)
		c.Files[0].Name = name
		if c.validate() != invalid {
			t.Fatalf("accepted path %q", name)
		}
	}
	for i, mutate := range []func(*command){
		func(c *command) { c.Action = "exec" },
		func(c *command) { c.Generation++ },
		func(c *command) { c.Sequence = 0 },
		func(c *command) { c.Key = "" },
		func(c *command) { c.RequestID = "invalid" },
		func(c *command) { c.Files = nil },
		func(c *command) { c.Files[0].Revision = "-1" },
		func(c *command) { c.Files[0].Content = nil },
		func(c *command) { c.Files[0].AcceptDigest = "wrong" },
		func(c *command) { c.Files = append(c.Files, c.Files[0]) },
		func(c *command) { f := c.Files[0]; f.ID = c.Key; f.Name = "src"; c.Files = append(c.Files, f) },
		func(c *command) { c.Accepted = []acceptance{{ID: c.Files[0].ID, AcceptDigest: "deleted"}} },
	} {
		c := testCommand(1)
		mutate(&c)
		if c.validate() != invalid {
			t.Errorf("accepted invalid command #%d", i)
		}
	}
	big := testCommand(1)
	*big.Files[0].Content = strings.Repeat("x", maxText+1)
	if big.validate() != exhausted {
		t.Fatal("oversized content accepted")
	}
	big.Files = make([]source, maxFiles+1)
	if big.validate() != exhausted {
		t.Fatal("too many files accepted")
	}
}

func TestOperationFence(t *testing.T) {
	r := &runner{dir: t.TempDir()}
	c := testCommand(9)
	item := record{Sequence: c.Sequence, Key: c.Key, Fingerprint: c.fingerprint(), Target: "running", Files: c.manifest()}
	if err := r.store(testWorkspace, item); err != nil {
		t.Fatal(err)
	}
	encoded, err := os.ReadFile(filepath.Join(r.dir, testWorkspace+".json"))
	if err != nil || bytes.Contains(encoded, []byte("workspace-only content")) {
		t.Fatal("source content reached state store")
	}
	restored, err := r.load(testWorkspace)
	if err != nil {
		t.Fatal(err)
	}
	c.RequestID = testWorkspace
	if err := restored.check(&c); err != nil {
		t.Fatalf("retry rejected: %v", err)
	}
	c.Files[0].Name = "changed.mjs"
	if restored.check(&c) != conflict {
		t.Fatal("different payload under same operation key accepted")
	}
	earlier := testCommand(8)
	if restored.check(&earlier) != conflict {
		t.Fatal("old operation accepted")
	}
	next := testCommand(10)
	next.Files[0].Revision = "0"
	if restored.check(&next) != conflict {
		t.Fatal("old file revision accepted")
	}
}

func TestRunnerIdentity(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	t.Setenv("RUNNER_DATA_DIR", dir)
	t.Setenv("RUNNER_TOKEN", "")
	disabled, err := configuredRunner()
	if err != nil || disabled.engine != nil {
		t.Fatal("disabled Runner initialized Docker")
	}
	t.Setenv("RUNNER_TOKEN", testToken)
	first, err := configuredRunner()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("RUNNER_TOKEN", "new-isolated-test-token")
	restarted, err := configuredRunner()
	if err != nil {
		t.Fatal(err)
	}
	if first.engine.owner == "" || first.engine.owner != restarted.engine.owner || first.token == restarted.token {
		t.Fatal("rotating the API token must not orphan existing resources")
	}
}

func TestDockerSettings(t *testing.T) {
	d := &docker{owner: "owner"}
	for _, kind := range []string{"runtime", "terminal", "sync"} {
		spec := d.spec(testWorkspace, kind, "known-runtime")
		h := spec["HostConfig"].(object)
		m := h["Mounts"].([]object)
		if spec["User"] != "1000:1000" || spec["Image"] != image || h["Privileged"] == true || h["ReadonlyRootfs"] != true ||
			h["Memory"].(int) <= 0 || h["NanoCpus"].(int) <= 0 || h["PidsLimit"].(int) <= 0 || h["CapDrop"].([]string)[0] != "ALL" ||
			len(m) != 1 || m[0]["Type"] != "volume" || m[0]["Source"] != resource(testWorkspace) || h["Binds"] != nil {
			t.Fatalf("unexpected %s isolation", kind)
		}
		if kind == "runtime" {
			bindings := h["PortBindings"].(object)
			if len(bindings) != 1 || bindings[servicePort].([]object)[0]["HostIp"] != "127.0.0.1" {
				t.Fatal("preview not bound to loopback")
			}
		} else if h["PortBindings"] != nil {
			t.Fatal("unexpected port mapping")
		}
		if kind == "terminal" && h["NetworkMode"] != "container:known-runtime" {
			t.Fatal("wrong network namespace")
		}
	}
	var c container
	if err := json.Unmarshal([]byte(`{"State":{"Running":true},"NetworkSettings":{"Ports":{"3000/tcp":[{"HostIp":"0.0.0.0","HostPort":"37847"}]}}}`), &c); err != nil {
		t.Fatal(err)
	}
	if state := c.status(); state.State != "failed" || state.PreviewPort != 0 {
		t.Fatal("public port was returned")
	}
	c.State.OOMKilled = true
	if c.status().Reason != "OOM_KILLED" {
		t.Fatal("missing OOM status")
	}
}

func TestMalformedSyncResponses(t *testing.T) {
	for _, s := range []string{"", "\x01", "unframed response", "\x02\x00\x00\x00\x00\x00\x00\x05error", "\x01\x00\x00\x00\x00\x00\x00\x02{}"} {
		if _, err := readChanges(strings.NewReader(s)); err == nil {
			t.Fatalf("accepted %q", s)
		}
	}
	if _, err := readChanges(strings.NewReader("\x01\x00\x00\x00\xff\xff\xff\xff")); err != exhausted {
		t.Fatal("oversized frame did not fail before allocation")
	}
}

func TestWorkspaceHelper(t *testing.T) {
	// The production helper runs only inside Docker. This test invokes its
	// own static filesystem suite with a temporary tree and fixture strings.
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is required for the helper's filesystem tests")
	}
	cmd := exec.CommandContext(context.Background(), node, "--test", "workspace.test.cjs")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, output)
	}
}
