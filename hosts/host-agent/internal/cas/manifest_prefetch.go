package cas

import "context"

// ManifestPrefetch owns one bounded transport operation, never a decoded or
// trusted manifest. Only the same materializer, source bucket and key may use
// it. The owner must cancel and join it even if CAS takes a local fast path.
// No cache, global state, output mutation or authoritative validation lives
// here: doMaterialize still checks size/digest/structure in its original order.
type ManifestPrefetch struct {
	owner       *Materializer
	bucket, key string
	cancel      context.CancelFunc
	done        chan struct{}
	body        []byte
	etag        string
	err         error
}

func (m *Materializer) PrefetchManifest(ctx context.Context, bucket, key string) *ManifestPrefetch {
	if m == nil || key == "" {
		return nil
	}
	if bucket == "" {
		bucket = m.bucket
	}
	ctx, cancel := context.WithCancel(ctx)
	p := &ManifestPrefetch{owner: m, bucket: bucket, key: key, cancel: cancel, done: make(chan struct{})}
	go func() { defer close(p.done); p.body, p.etag, p.err = m.fetchManifest(ctx, bucket, key) }()
	return p
}
func (p *ManifestPrefetch) matches(m *Materializer, bucket, key string) bool {
	return p != nil && p.owner == m && p.bucket == bucket && p.key == key
}
func (p *ManifestPrefetch) result(ctx context.Context) ([]byte, string, error) {
	select {
	case <-ctx.Done():
		return nil, "", ctx.Err()
	case <-p.done:
		return p.body, p.etag, p.err
	}
}
func (p *ManifestPrefetch) Close() {
	if p != nil {
		p.cancel()
		<-p.done
	}
}
