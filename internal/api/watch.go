package api

import (
	"context"
	"time"
)

type Watcher func(ctx context.Context, contextName, namespace string, changed func())

type topic struct {
	refs   int
	cancel context.CancelFunc
	next   chan struct{}
}

// Attached before the HTTP server starts. Watches are an optimization; they
// are not required for a restricted account to receive periodic snapshots.
func (a *App) WithWatcher(w Watcher) *App {
	a.watch = w
	return a
}

func (a *App) subscribe(k key) (*topic, func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.watch == nil || k.cluster == Demo {
		return nil, func() {}
	}
	t := a.topics[k]
	if t == nil {
		if len(a.topics) >= 8 {
			return nil, func() {}
		}
		ctx, cancel := context.WithCancel(a.ctx)
		t = &topic{cancel: cancel, next: make(chan struct{})}
		a.topics[k] = t
		dirty := make(chan struct{}, 1)
		go a.watch(ctx, k.cluster, k.ns, func() {
			select {
			case dirty <- struct{}{}:
			default:
			}
		})
		go func(t *topic) {
			for {
				select {
				case <-ctx.Done():
					return
				case <-dirty:
				}
				// Batch rollout events so that event storms cannot trigger an
				// inventory read per object. Buffer further changes during a read.
				select {
				case <-ctx.Done():
					return
				case <-time.After(min(10*time.Second, a.refresh)):
				}
				a.mu.Lock()
				if e := a.cache[k]; e != nil && !e.at.IsZero() {
					delete(a.cache, k)
				}
				close(t.next)
				t.next = make(chan struct{})
				a.mu.Unlock()
			}
		}(t)
	}
	t.refs++
	return t, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		t.refs--
		if t.refs == 0 {
			t.cancel()
			delete(a.topics, k)
		}
	}
}

func (a *App) changed(t *topic) <-chan struct{} {
	if t == nil {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return t.next
}
