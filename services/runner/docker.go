package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

const (
	apiVersion     = "/v1.45"
	image          = "node:24-alpine"
	servicePort    = "3000/tcp"
	ownerLabel     = "dev.weforge.runner"
	workspaceLabel = "dev.weforge.workspace"
	kindLabel      = "dev.weforge.kind"
)

var missing = errors.New("resource not found")

type object map[string]any

type docker struct {
	client *http.Client
	owner  string
}

// Always talk to the local Linux daemon. No URL, Docker options, container
// name or image supplied by a browser is accepted by the Engine adapter.
func localDocker(owner string) *docker {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "unix", "/var/run/docker.sock")
		},
		ResponseHeaderTimeout: 10 * time.Second,
		IdleConnTimeout:       30 * time.Second,
	}
	return &docker{client: &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}, owner: owner}
}

func (d *docker) call(ctx context.Context, method, path string, body, result any) error {
	var payload io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return invalid
		}
		payload = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://docker"+apiVersion+path, payload)
	if err != nil {
		return invalid
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := d.client.Do(req)
	if err != nil {
		return unavailable
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusNotFound:
		return missing
	case http.StatusConflict:
		return conflict
	case http.StatusInsufficientStorage, http.StatusTooManyRequests:
		return exhausted
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return unavailable
	}
	if result != nil {
		if json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(result) != nil {
			return unavailable
		}
	} else {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	}
	return nil
}

func (d *docker) ready(ctx context.Context) bool {
	return d.call(ctx, "GET", "/images/"+image+"/json", nil, nil) == nil
}

func resource(id string) string { return "weforge-" + id }

func (d *docker) labels(id, kind string) map[string]string {
	return map[string]string{workspaceLabel: id, ownerLabel: d.owner, kindLabel: kind}
}

func (d *docker) owns(labels map[string]string, id, kind string) bool {
	return labels[ownerLabel] == d.owner && labels[workspaceLabel] == id && labels[kindLabel] == kind
}

type resourceInfo struct {
	ID     string `json:"Id"`
	Name   string
	Labels map[string]string
}

func (d *docker) lookup(ctx context.Context, id, kind string) (resourceInfo, error) {
	var info resourceInfo
	name := resource(id)
	err := d.call(ctx, "GET", "/"+kind+"s/"+name, nil, &info)
	if err == nil && (info.Name != name || !d.owns(info.Labels, id, kind)) {
		return info, forbidden
	}
	return info, err
}

func (d *docker) ensure(ctx context.Context, id, kind string) error {
	_, err := d.lookup(ctx, id, kind)
	if err != missing {
		return err
	}
	spec := object{"Name": resource(id), "Labels": d.labels(id, kind)}
	if kind == "network" {
		spec["Driver"] = "bridge"
		spec["Options"] = object{"com.docker.network.bridge.host_binding_ipv4": "127.0.0.1"}
	}
	if err = d.call(ctx, "POST", "/"+kind+"s/create", spec, nil); err != nil {
		return err
	}
	// Creating a named volume can return an existing one.
	_, err = d.lookup(ctx, id, kind)
	return err
}

type container struct {
	ID     string `json:"Id"`
	Config struct{ Labels map[string]string }
	State  struct {
		Running, OOMKilled, Paused bool
		ExitCode                   int
	}
	NetworkSettings struct {
		Ports map[string][]struct{ HostIP, HostPort string }
	}
}

func (d *docker) inspect(ctx context.Context, ref, id, kind string) (container, error) {
	var info container
	err := d.call(ctx, "GET", "/containers/"+ref+"/json", nil, &info)
	if err == nil && (info.ID == "" || !d.owns(info.Config.Labels, id, kind)) {
		return info, forbidden
	}
	return info, err
}

func (c container) status() status {
	if c.State.OOMKilled {
		return status{State: "failed", Reason: "OOM_KILLED"}
	}
	if !c.State.Running || c.State.Paused {
		return status{State: "failed", Reason: "CONTAINER_EXITED"}
	}
	ports := c.NetworkSettings.Ports[servicePort]
	if len(ports) == 1 && ports[0].HostIP == "127.0.0.1" {
		if port, err := strconv.Atoi(ports[0].HostPort); err == nil && port >= 1024 && port <= 65535 {
			return status{State: "running", PreviewPort: port}
		}
	}
	return status{State: "failed", Reason: "INVALID_STATE"}
}

// The transient file helper mounts the initially empty volume at the
// image's /home/node so Docker populates it with the node user's ownership.
// All user processes see the very same volume at /workspace.
func (d *docker) spec(id, kind, runtimeID string) object {
	target := "/workspace"
	if kind == "sync" {
		target = "/home/node"
	}
	host := object{
		"Mounts":      []object{{"Type": "volume", "Source": resource(id), "Target": target, "VolumeOptions": object{"NoCopy": kind != "sync"}}},
		"NetworkMode": "none", "CapDrop": []string{"ALL"}, "SecurityOpt": []string{"no-new-privileges:true"},
		"ReadonlyRootfs": true, "Tmpfs": object{"/tmp": "rw,noexec,nosuid,nodev,size=64m,mode=1777"},
		"Memory": 512 << 20, "MemorySwap": 512 << 20, "NanoCpus": 1_000_000_000, "PidsLimit": 128,
		"Ulimits":   []object{{"Name": "nofile", "Soft": 1024, "Hard": 1024}, {"Name": "fsize", "Soft": 64 << 20, "Hard": 64 << 20}},
		"LogConfig": object{"Type": "none"},
	}
	spec := object{
		"Image": image, "Labels": d.labels(id, kind), "User": "1000:1000", "WorkingDir": target, "HostConfig": host,
		"Env": []string{"HOME=/tmp", "TERM=xterm-256color", "PORT=3000"},
	}
	switch kind {
	case "runtime":
		host["NetworkMode"] = resource(id)
		host["PortBindings"] = object{servicePort: []object{{"HostIp": "127.0.0.1", "HostPort": "0"}}}
		spec["ExposedPorts"] = object{servicePort: object{}}
		spec["Entrypoint"] = []string{"/usr/local/bin/node", "-e", "setInterval(()=>{},2147483647)"}
	case "terminal", "sync":
		spec["OpenStdin"] = true
		spec["StdinOnce"] = true
		spec["AttachStdin"] = true
		spec["AttachStdout"] = true
		spec["AttachStderr"] = true
		if kind == "terminal" {
			host["NetworkMode"] = "container:" + runtimeID
			spec["Tty"] = true
			spec["Entrypoint"] = []string{"/bin/sh", "-i"}
		} else {
			spec["Entrypoint"] = []string{"/usr/local/bin/node", "--input-type=commonjs", "-e", workspaceJS}
		}
	}
	return spec
}

func (d *docker) create(ctx context.Context, id, kind, runtimeID string) (string, error) {
	path := "/containers/create"
	if kind == "runtime" {
		path += "?name=" + resource(id)
	}
	var res struct {
		ID string `json:"Id"`
	}
	if err := d.call(ctx, "POST", path, d.spec(id, kind, runtimeID), &res); err != nil {
		return "", err
	}
	if res.ID == "" {
		return "", unavailable
	}
	return res.ID, nil
}

func (d *docker) start(ctx context.Context, cid string) error {
	return d.call(ctx, "POST", "/containers/"+cid+"/start", nil, nil)
}

func (d *docker) remove(ctx context.Context, cid string) error {
	err := d.call(ctx, "DELETE", "/containers/"+cid+"?force=1", nil, nil)
	if err == missing {
		return nil
	}
	return err
}

func (d *docker) list(ctx context.Context, id string) ([]resourceInfo, error) {
	labels := []string{ownerLabel + "=" + d.owner}
	if id != "" {
		labels = append(labels, workspaceLabel+"="+id)
	}
	filters, _ := json.Marshal(map[string][]string{"label": labels})
	var resources []resourceInfo
	err := d.call(ctx, "GET", "/containers/json?all=1&filters="+url.QueryEscape(string(filters)), nil, &resources)
	return resources, err
}
