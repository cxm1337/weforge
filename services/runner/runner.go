package main

import (
	"context"
	"crypto/subtle"
	"log"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

type runner struct {
	engine     *docker
	dir, token string
	workspaces sync.Map
}

// Serialize mutations and terminal attachment for a single workspace.
// A status check may observe the current transition without waiting for it.
type workspace struct {
	sync.Mutex
	transition atomic.Pointer[status]
	sessions   map[string]bool
}

func (r *runner) workspace(id string) *workspace {
	value, _ := r.workspaces.LoadOrStore(id, &workspace{sessions: map[string]bool{}})
	return value.(*workspace)
}

func (r *runner) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { respond(w, 200, object{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, req *http.Request) {
		ctx, cancel := context.WithTimeout(req.Context(), time.Second)
		defer cancel()
		if r.token != "" && !r.engine.ready(ctx) {
			respond(w, 503, object{"status": "unavailable"})
			return
		}
		respond(w, 200, object{"status": "ready"})
	})
	const path = "/v1/workspaces/{id}"
	internal := func(route string, next http.HandlerFunc) {
		mux.HandleFunc(route, func(w http.ResponseWriter, req *http.Request) {
			if r.token == "" {
				reject(w, unavailable, nil)
				return
			}
			if req.Header.Get("Origin") != "" || subtle.ConstantTimeCompare([]byte(req.Header.Get("Authorization")), []byte("Bearer "+r.token)) != 1 {
				reject(w, forbidden, nil)
				return
			}
			if !uuid.MatchString(req.PathValue("id")) {
				reject(w, invalid, nil)
				return
			}
			next(w, req)
		})
	}
	internal("GET "+path, r.inspect)
	internal("POST "+path, r.command)
	internal("GET "+path+"/changes", r.changes)
	internal("GET "+path+"/terminal", r.terminal)
	return mux
}

func (r *runner) current(ctx context.Context, id string, item record) (status, error) {
	c, err := r.engine.inspect(ctx, resource(id), id, "runtime")
	if err == missing {
		if item.Target == "running" {
			return status{State: "failed", Reason: "CONTAINER_EXITED"}, nil
		}
		return status{State: "stopped"}, nil
	}
	if err != nil {
		return status{}, err
	}
	return c.status(), nil
}

func (r *runner) inspect(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	s := r.workspace(id)
	if state := s.transition.Load(); state != nil {
		respond(w, 200, *state)
		return
	}
	ctx, cancel := context.WithTimeout(req.Context(), 3*time.Second)
	defer cancel()
	item, err := r.load(id)
	if err != nil {
		reject(w, err, nil)
		return
	}
	result, err := r.current(ctx, id, item)
	if err != nil {
		reject(w, err, nil)
		return
	}
	respond(w, 200, result)
}

func (r *runner) changes(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	s := r.workspace(id)
	s.Lock()
	defer s.Unlock()
	item, err := r.load(id)
	if err != nil {
		reject(w, err, nil)
		return
	}
	if len(item.Files) == 0 {
		respond(w, 200, object{"files": []change{}})
		return
	}
	ctx, cancel := context.WithTimeout(req.Context(), 15*time.Second)
	defer cancel()
	if _, err = r.engine.lookup(ctx, id, "volume"); err != nil {
		reject(w, err, nil)
		return
	}
	if err = r.sweep(ctx, id, s, false); err != nil {
		reject(w, err, nil)
		return
	}
	files, err := r.engine.sync(ctx, id, item.Files, nil, s.sessions)
	if err != nil {
		reject(w, err, nil)
		return
	}
	respond(w, 200, object{"files": files})
}

func (r *runner) command(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	var c command
	if err := c.decode(w, req); err != nil {
		reject(w, err, nil)
		return
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(req.Context(), 30*time.Second)
	defer cancel()
	result, changes, err := r.apply(ctx, id, &c)
	log.Printf("workspace=%s request=%s action=%s state=%s elapsed=%v error=%v", id, c.RequestID, c.Action, result.State, time.Since(started), err)
	if err != nil {
		reject(w, err, changes)
		return
	}
	respond(w, 200, result)
}

func (r *runner) apply(ctx context.Context, id string, c *command) (status, []change, error) {
	s := r.workspace(id)
	s.Lock()
	defer s.Unlock()
	if ctx.Err() != nil {
		return status{}, nil, unavailable
	}
	item, err := r.load(id)
	if err != nil {
		return status{}, nil, err
	}
	if err = item.check(c); err != nil {
		return status{}, nil, err
	}
	if item.Done && c.Sequence == item.Sequence {
		state, err := r.current(ctx, id, item)
		return state, nil, err
	}

	starting := c.Action == "start"
	phase := status{State: "stopping"}
	item.Target = "stopped"
	if starting {
		phase.State = "starting"
		item.Target = "running"
	}
	s.transition.Store(&phase)
	defer s.transition.Store(nil)
	item.Sequence, item.Key, item.Fingerprint, item.Done = c.Sequence, c.Key, c.fingerprint(), false
	if err = r.store(id, item); err != nil {
		return status{}, nil, err
	}

	if err = r.sweep(ctx, id, s, !starting); err != nil {
		return status{}, nil, err
	}
	if !starting {
		if err = r.stop(ctx, id); err != nil {
			return status{}, nil, err
		}
		item.Done = true
		return status{State: "stopped"}, nil, r.store(id, item)
	}
	d := r.engine
	runtime, err := d.inspect(ctx, resource(id), id, "runtime")
	if err != nil && err != missing {
		return status{}, nil, err
	}
	if len(item.Files) != 0 {
		// A missing persistent volume must not look like a batch deletion.
		_, err = d.lookup(ctx, id, "volume")
	} else {
		err = d.ensure(ctx, id, "volume")
	}
	if err != nil {
		return status{}, nil, err
	}
	changes, err := d.sync(ctx, id, item.Files, c, s.sessions)
	if err != nil {
		return status{}, nil, err
	}
	if len(changes) != 0 {
		return status{}, changes, conflict
	}

	item.Files = c.manifest()
	if err = r.store(id, item); err != nil {
		return status{}, nil, err
	}
	if runtime.ID != "" && runtime.status().State != "running" {
		if err = r.sweep(ctx, id, s, true); err != nil {
			return status{}, nil, err
		}
		if err = d.remove(ctx, runtime.ID); err != nil {
			return status{}, nil, err
		}
		runtime = container{}
	}
	if runtime.ID == "" {
		if err = d.ensure(ctx, id, "network"); err != nil {
			return status{}, nil, err
		}
		cid, err := d.create(ctx, id, "runtime", "")
		if err != nil {
			return status{}, nil, err
		}
		if err = d.start(ctx, cid); err != nil {
			d.cleanup(cid)
			return status{}, nil, err
		}
	}
	state, err := r.current(ctx, id, item)
	if err != nil {
		return status{}, nil, err
	}
	item.Done = state.State == "running"
	return state, nil, r.store(id, item)
}

func (r *runner) stop(ctx context.Context, id string) error {
	d := r.engine
	runtime, err := d.inspect(ctx, resource(id), id, "runtime")
	if err != nil && err != missing {
		return err
	}
	if err == nil {
		if err = d.remove(ctx, runtime.ID); err != nil {
			return err
		}
	}
	network, err := d.lookup(ctx, id, "network")
	if err == missing {
		return nil
	}
	if err != nil {
		return err
	}
	return d.call(ctx, "DELETE", "/networks/"+network.ID, nil, nil)
}

// Only reap helpers and terminals carrying all three ownership labels.
// A persistent volume is never removed by the Runner.
func (r *runner) sweep(ctx context.Context, id string, s *workspace, all bool) error {
	resources, err := r.engine.list(ctx, "/containers/json?all=1&", id)
	if err != nil {
		return err
	}
	for _, c := range resources {
		if !r.engine.owns(c.Labels, id, "sync") && !r.engine.owns(c.Labels, id, "terminal") {
			continue
		}
		if !all && s.sessions[c.ID] {
			continue
		}
		if err = r.engine.remove(ctx, c.ID); err != nil {
			return err
		}
		delete(s.sessions, c.ID)
	}
	return nil
}

// A Runner restart loses all active WebSockets. The corresponding sidecars
// must die even if a workspace is not visited again.
func (r *runner) reconcile(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		r.reap(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (r *runner) reap(parent context.Context) {
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	resources, err := r.engine.list(ctx, "/containers/json?all=1&", "")
	if err != nil {
		return
	}
	// A crash can happen after removing the last container but before
	// removing its network. Include those workspaces in reconciliation.
	networks, err := r.engine.list(ctx, "/networks?", "")
	if err == nil {
		resources = append(resources, networks...)
	}
	seen := map[string]bool{}
	for _, c := range resources {
		id := c.Labels[workspaceLabel]
		if seen[id] || !uuid.MatchString(id) || c.Labels[ownerLabel] != r.engine.owner {
			continue
		}
		seen[id] = true
		s := r.workspace(id)
		if !s.TryLock() {
			continue
		}
		item, err := r.load(id)
		if err == nil {
			current, e := r.current(ctx, id, item)
			if e == nil {
				stop := item.Target == "stopped"
				err = r.sweep(ctx, id, s, stop || current.State != "running")
				if err == nil && stop {
					err = r.stop(ctx, id)
					if err == nil && !item.Done {
						item.Done = true
						err = r.store(id, item)
					}
				}
			} else {
				err = e
			}
		}
		s.Unlock()
		if err != nil {
			log.Printf("workspace=%s cleanup failed: %v", id, err)
		}
	}
}
