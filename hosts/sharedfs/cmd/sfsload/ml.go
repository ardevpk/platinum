package main

// ML-style workloads on one shared volume, through the client (no kernel):
//
//	sfsload ingest  -vol ml -src /data/model -dst model -par 8 -manifest model.jsonl
//	sfsload ingest  -vol ml -urls urls.txt -dst model -par 8 -manifest model.jsonl
//	sfsload readers -vol ml -manifest model.jsonl -hosts 50 -per-host 20
//	sfsload ckpt    -vol ml -writers 300 -hosts 30 -size 1G -n 2 -manifest ckpt.jsonl
//	sfsload verify  -vol ml -manifest model.jsonl,ckpt.jsonl -par 8
//
// ingest streams a directory tree, or a list of URLs (one per line: URL
// [path in the volume] [sha256]), into the volume with -par files in flight,
// hashing each file as it streams. Every file is a line of -manifest (path,
// size, sha256, and the published sha256 it was checked against). A re-run
// skips the files the manifest already has.
//
// readers is an inference fleet's cold start: -hosts clients (one per
// emulated host, as the host agent runs one client per host and volume),
// each with -per-host readers; every reader reads every manifest file in
// full and checks its sha256. The readers of a host share its client, so a
// chunk is fetched once per host; a file's data cache is dropped once all of
// its host's readers have read it (-forget), so a host holds about one file
// at a time. It reports aggregate throughput, the time until the first and
// the last reader held the whole model, per-file read times, the clients'
// chunk fetches and, given -metad-stats, the change of metad's counters
// (local hits, S3 reads) over the run.
//
// ckpt is a training job: -writers writers over -hosts clients, each
// writing -n checkpoints of -size bytes (unique bytes: no dedupe) the way a
// trainer saves one (write a temp file, fsync, rename over the final name,
// fsync the dir), while appending a log line every -log-every to its own
// log and to one log all writers share. Checkpoint checksums go to
// -manifest; at the end every log is read back and its lines counted.
//
// verify reads manifest files through one fresh client and compares sizes
// and checksums.
//
// -start-at (unix seconds) lines up processes on several machines: clients
// attach first, the load starts at that time. -host-from numbers this
// process's hosts so several processes emulate one fleet.

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"math/rand"
	randv2 "math/rand/v2"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// mfile is one manifest line.
type mfile struct {
	Path   string  `json:"path"` // in the volume, no leading slash
	Size   int64   `json:"size"`
	Sha256 string  `json:"sha256"`
	Expect string  `json:"expect,omitempty"` // the published checksum it was checked against
	Src    string  `json:"src,omitempty"`
	Ms     float64 `json:"ms,omitempty"` // time to write it
}

func readManifests(list string) ([]mfile, error) {
	var out []mfile
	seen := map[string]int{}
	for _, p := range strings.Split(list, ",") {
		if p = strings.TrimSpace(p); p == "" {
			continue
		}
		f, err := os.Open(p)
		if err != nil {
			return nil, err
		}
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		for sc.Scan() {
			if len(bytes.TrimSpace(sc.Bytes())) == 0 {
				continue
			}
			var m mfile
			if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
				f.Close()
				return nil, fmt.Errorf("%s: %v", p, err)
			}
			if i, ok := seen[m.Path]; ok { // a later line for a path wins
				out[i] = m
				continue
			}
			seen[m.Path] = len(out)
			out = append(out, m)
		}
		f.Close()
		if err := sc.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

type manifestW struct {
	mu sync.Mutex
	f  *os.File
}

func openManifest(p string) (*manifestW, error) {
	if p == "" {
		return &manifestW{}, nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	return &manifestW{f: f}, nil
}

func (m *manifestW) add(r mfile) {
	if m.f == nil {
		return
	}
	b, _ := json.Marshal(r)
	m.mu.Lock()
	m.f.Write(append(b, '\n'))
	m.f.Sync()
	m.mu.Unlock()
}

func splitPath(p string) []string {
	var out []string
	for _, s := range strings.Split(p, "/") {
		if s != "" && s != "." {
			out = append(out, s)
		}
	}
	return out
}

// resolver caches the inode of every dir it walked (one per client).
type resolver struct {
	cl   *client2.Client
	mu   sync.Mutex
	dirs map[string]uint64
}

func newResolver(cl *client2.Client) *resolver {
	return &resolver{cl: cl, dirs: map[string]uint64{"": wire2.RootIno}}
}

// dir: the inode of dir path d, made when create.
func (r *resolver) dir(d string, create bool) (uint64, syscall.Errno) {
	d = strings.Join(splitPath(d), "/")
	r.mu.Lock()
	ino, ok := r.dirs[d]
	r.mu.Unlock()
	if ok {
		return ino, 0
	}
	parts := splitPath(d)
	var errno syscall.Errno
	if create {
		ino, errno = mkdirP(r.cl, parts)
	} else {
		ino, errno = lookupP(r.cl, parts, false)
	}
	if errno != 0 {
		return 0, errno
	}
	r.mu.Lock()
	r.dirs[d] = ino
	r.mu.Unlock()
	return ino, 0
}

func waitStart(at int64) {
	if at <= 0 {
		return
	}
	if d := time.Until(time.Unix(at, 0)); d > 0 {
		emit(map[string]any{"waiting_start_s": d.Seconds()})
		time.Sleep(d)
	}
}

// metadStats fetches each metad's GET /stats (comma list of base URLs).
func metadStats(list string) map[string]any {
	if list == "" {
		return nil
	}
	out := map[string]any{}
	hc := &http.Client{Timeout: 20 * time.Second}
	for _, u := range strings.Split(list, ",") {
		if u = strings.TrimSpace(u); u == "" {
			continue
		}
		if !strings.HasPrefix(u, "http") {
			u = "http://" + u
		}
		u = strings.TrimSuffix(strings.TrimSuffix(u, "/"), "/stats") + "/stats"
		resp, err := hc.Get(u)
		if err != nil {
			out[u] = map[string]any{"error": err.Error()}
			continue
		}
		var v map[string]any
		err = json.NewDecoder(resp.Body).Decode(&v)
		resp.Body.Close()
		if err != nil {
			out[u] = map[string]any{"error": err.Error()}
			continue
		}
		out[u] = v
	}
	return out
}

// statsDelta: after - before of every numeric leaf that changed.
func statsDelta(before, after map[string]any) map[string]float64 {
	fb, fa := map[string]float64{}, map[string]float64{}
	flatten("", before, fb)
	flatten("", after, fa)
	out := map[string]float64{}
	for k, a := range fa {
		if d := a - fb[k]; d != 0 {
			out[k] = d
		}
	}
	return out
}

func flatten(pre string, v any, out map[string]float64) {
	switch t := v.(type) {
	case map[string]any:
		for k, x := range t {
			flatten(pre+"/"+k, x, out)
		}
	case float64:
		out[pre] = t
	}
}

func sumClientStats(cls []*client2.Client, keys ...string) map[string]int64 {
	out := map[string]int64{}
	for _, cl := range cls {
		if cl == nil {
			continue
		}
		st := cl.LibStats()
		for _, k := range keys {
			switch v := st[k].(type) {
			case int64:
				out[k] += v
			case int:
				out[k] += int64(v)
			case float64:
				out[k] += int64(v)
			}
		}
	}
	return out
}

var clientCounters = []string{"bytes_fetched", "chunk_fetches", "bytes_sent", "forgets"}

// attachHosts starts n clients (host indexes from..from+n-1), conc at a time.
func (c *common) attachHosts(vol, kind string, from, n, conc int, noLeases bool) ([]*client2.Client, []time.Duration, error) {
	cls := make([]*client2.Client, n)
	att := make([]time.Duration, n)
	var wg sync.WaitGroup
	var first atomic.Value
	sem := make(chan struct{}, max(1, conc))
	for i := range cls {
		wg.Add(1)
		sem <- struct{}{}
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			t0 := time.Now()
			var cl *client2.Client
			var err error
			for try := 0; try < 5; try++ {
				if cl, err = c.client(vol, fmt.Sprintf("%s%05d", kind, from+i), noLeases); err == nil {
					break
				}
				time.Sleep(time.Duration(try+1) * time.Second)
			}
			if err != nil {
				first.CompareAndSwap(nil, err)
				return
			}
			cls[i], att[i] = cl, time.Since(t0)
		}(i)
	}
	wg.Wait()
	if err, _ := first.Load().(error); err != nil {
		for _, cl := range cls {
			if cl != nil {
				cl.Close()
			}
		}
		return nil, nil, err
	}
	return cls, att, nil
}

func durStats(ds []time.Duration) map[string]any {
	if len(ds) == 0 {
		return map[string]any{"n": 0}
	}
	s := append([]time.Duration(nil), ds...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	return map[string]any{"n": len(s), "p50_s": pct(s, .5) / 1000, "p90_s": pct(s, .9) / 1000, "p99_s": pct(s, .99) / 1000, "max_s": pct(s, 1) / 1000}
}

// ---------------- ingest ----------------

type ingestItem struct {
	rel    string // path under -dst
	src    string // local path or URL
	url    bool
	size   int64 // -1: unknown until fetched
	expect string
}

func listIngest(src, urls string) ([]ingestItem, error) {
	var items []ingestItem
	if src != "" {
		err := filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if !d.Type().IsRegular() {
				return nil
			}
			fi, err := d.Info()
			if err != nil {
				return err
			}
			rel, _ := filepath.Rel(src, p)
			items = append(items, ingestItem{rel: filepath.ToSlash(rel), src: p, size: fi.Size()})
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	if urls != "" {
		b, err := os.ReadFile(urls)
		if err != nil {
			return nil, err
		}
		for _, ln := range strings.Split(string(b), "\n") {
			f := strings.Fields(ln)
			if len(f) == 0 || strings.HasPrefix(f[0], "#") {
				continue
			}
			it := ingestItem{src: f[0], url: true, size: -1}
			if len(f) > 1 {
				it.rel = f[1]
			} else {
				it.rel = path.Base(strings.SplitN(f[0], "?", 2)[0])
			}
			if len(f) > 2 {
				it.expect = strings.ToLower(f[2])
			}
			items = append(items, it)
		}
	}
	// largest first: the long files start early and the tail is short
	sort.SliceStable(items, func(i, j int) bool { return items[i].size > items[j].size })
	return items, nil
}

type countW struct{ n *atomic.Int64 }

func (w countW) Write(p []byte) (int, error) { w.n.Add(int64(len(p))); return len(p), nil }

func openSource(it ingestItem, hc *http.Client) (io.ReadCloser, int64, error) {
	if !it.url {
		f, err := os.Open(it.src)
		if err != nil {
			return nil, 0, err
		}
		fi, err := f.Stat()
		if err != nil {
			f.Close()
			return nil, 0, err
		}
		return f, fi.Size(), nil
	}
	resp, err := hc.Get(it.src)
	if err != nil {
		return nil, 0, err
	}
	if resp.StatusCode != 200 {
		resp.Body.Close()
		return nil, 0, fmt.Errorf("GET %s: %s", it.src, resp.Status)
	}
	return resp.Body, resp.ContentLength, nil
}

func ingestOne(cl *client2.Client, rs *resolver, dst string, it ingestItem, hc *http.Client, moved *atomic.Int64) (mfile, error) {
	full := strings.Join(append(splitPath(dst), splitPath(it.rel)...), "/")
	dir, name := path.Split(full)
	pino, errno := rs.dir(dir, true)
	if errno != 0 {
		return mfile{}, fmt.Errorf("mkdir %s: %v", dir, errno)
	}
	ino, errno := cl.LibCreate(pino, name, 0o644)
	if errno == syscall.EEXIST {
		var in *wire2.Inode
		if in, errno = cl.LibLookup(pino, name); errno == 0 {
			ino = in.Ino
		}
	}
	if errno != 0 {
		return mfile{}, fmt.Errorf("create %s: %v", full, errno)
	}
	t0 := time.Now()
	body, want, err := openSource(it, hc)
	if err != nil {
		return mfile{}, err
	}
	defer body.Close()
	h := sha256.New()
	var srcErr error
	r := io.TeeReader(&errReader{r: body, err: &srcErr}, io.MultiWriter(h, countW{moved}))
	n, errno := cl.LibWriteFrom(ino, r)
	if srcErr != nil {
		return mfile{}, fmt.Errorf("read %s: %v", it.src, srcErr)
	}
	if errno != 0 {
		return mfile{}, fmt.Errorf("write %s: %v", full, errno)
	}
	if errno := cl.LibFsync(ino); errno != 0 {
		return mfile{}, fmt.Errorf("fsync %s: %v", full, errno)
	}
	cl.LibForget(ino)
	if want >= 0 && n != want {
		return mfile{}, fmt.Errorf("%s: %d bytes, source has %d", full, n, want)
	}
	m := mfile{Path: full, Size: n, Sha256: hex.EncodeToString(h.Sum(nil)), Expect: it.expect, Src: it.src,
		Ms: float64(time.Since(t0).Microseconds()) / 1000}
	if it.expect != "" && it.expect != m.Sha256 {
		return m, fmt.Errorf("%s: sha256 %s, published %s", full, m.Sha256, it.expect)
	}
	return m, nil
}

// errReader keeps the source's own error (LibWriteFrom turns any into EIO).
type errReader struct {
	r   io.Reader
	err *error
}

func (e *errReader) Read(p []byte) (int, error) {
	n, err := e.r.Read(p)
	if err != nil && err != io.EOF {
		*e.err = err
	}
	return n, err
}

func runIngest(args []string) error {
	var c common
	fs := flag.NewFlagSet("ingest", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "ml", "volume")
	src := fs.String("src", "", "local directory to copy in")
	urls := fs.String("urls", "", "file of URLs to stream in: URL [path] [sha256] per line")
	dst := fs.String("dst", "", "directory in the volume")
	par := fs.Int("par", 8, "files in flight")
	nclients := fs.Int("clients", 1, "clients the files are spread over (emulated hosts)")
	man := fs.String("manifest", "", "manifest out (JSON lines; files already in it are skipped)")
	every := fs.Duration("every", 10*time.Second, "report interval")
	fs.Parse(args)
	c.start()
	if *src == "" && *urls == "" {
		return errors.New("ingest: -src or -urls")
	}
	items, err := listIngest(*src, *urls)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	if *man != "" {
		if old, err := readManifests(*man); err == nil {
			for _, m := range old {
				have[m.Path] = m.Expect == "" || m.Expect == m.Sha256
			}
		}
	}
	var todo []ingestItem
	var known int64
	for _, it := range items {
		full := strings.Join(append(splitPath(*dst), splitPath(it.rel)...), "/")
		if !have[full] {
			todo = append(todo, it)
			known += max(it.size, 0)
		}
	}
	mw, err := openManifest(*man)
	if err != nil {
		return err
	}
	cls, _, err := c.attachHosts(*vol, "ingest", 0, max(1, *nclients), 16, false)
	if err != nil {
		return err
	}
	rss := make([]*resolver, len(cls))
	for i, cl := range cls {
		rss[i] = newResolver(cl)
	}
	emit(map[string]any{"ingest": *vol, "files": len(items), "todo": len(todo), "known_bytes": known, "par": *par, "clients": len(cls)})
	hc := &http.Client{Transport: &http.Transport{ResponseHeaderTimeout: time.Minute, MaxIdleConnsPerHost: *par}}
	var moved, nfiles, nfail atomic.Int64
	stop := make(chan struct{})
	t0 := time.Now()
	go func() {
		tk := time.NewTicker(*every)
		defer tk.Stop()
		last, lastT := int64(0), t0
		for {
			select {
			case <-stop:
				return
			case now := <-tk.C:
				n := moved.Load()
				emit(map[string]any{"ingest_progress": int(now.Sub(t0).Seconds()), "bytes": n, "files": nfiles.Load(),
					"mb_s": float64(n-last) / now.Sub(lastT).Seconds() / 1e6})
				last, lastT = n, now
			}
		}
	}()
	q := make(chan ingestItem)
	go func() {
		for _, it := range todo {
			q <- it
		}
		close(q)
	}()
	var wg sync.WaitGroup
	var total atomic.Int64
	for w := 0; w < max(1, *par); w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			cl, rs := cls[w%len(cls)], rss[w%len(cls)]
			for it := range q {
				var m mfile
				var err error
				for try := 0; try < 5; try++ {
					before := moved.Load()
					if m, err = ingestOne(cl, rs, *dst, it, hc, &moved); err == nil || strings.Contains(err.Error(), "published") {
						break
					}
					moved.Add(before - moved.Load()) // bytes of a failed try are not counted
					emit(map[string]any{"error": err.Error(), "try": try})
					time.Sleep(time.Duration(try+1) * 3 * time.Second)
				}
				if err != nil {
					nfail.Add(1)
					emit(map[string]any{"failed": it.rel, "error": err.Error()})
					continue
				}
				mw.add(m)
				nfiles.Add(1)
				total.Add(m.Size)
			}
		}(w)
	}
	wg.Wait()
	close(stop)
	el := time.Since(t0).Seconds()
	var st *wire2.Statfs
	st, _ = cls[0].Statfs()
	for _, cl := range cls {
		cl.ReleaseAll()
		cl.Close()
	}
	emit(map[string]any{"ingest_done": *vol, "files": nfiles.Load(), "failed": nfail.Load(), "bytes": total.Load(), "s": el,
		"mb_s": float64(total.Load()) / el / 1e6, "volume": st})
	if nfail.Load() > 0 {
		return fmt.Errorf("ingest: %d files failed", nfail.Load())
	}
	return nil
}

// ---------------- readers ----------------

type readHost struct {
	cl   *client2.Client
	rs   *resolver
	refs []atomic.Int32 // readers done with file i
}

func runReaders(args []string) error {
	var c common
	fs := flag.NewFlagSet("readers", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "ml", "volume")
	man := fs.String("manifest", "", "manifest(s) of the files every reader reads (comma list)")
	match := fs.String("match", "", "only manifest paths with this prefix")
	hosts := fs.Int("hosts", 10, "emulated hosts (one client each)")
	hostFrom := fs.Int("host-from", 0, "index of this process's first host")
	perHost := fs.Int("per-host", 10, "readers per host")
	order := fs.String("order", "same", "file order of a host's readers: same | rotate | shuffle")
	bufKB := fs.Int("buf-kb", 1024, "read size (KiB)")
	verify := fs.Bool("verify", true, "check every file's sha256")
	forget := fs.Bool("forget", true, "drop a file's data cache on its host once all the host's readers read it")
	noLeases := fs.Bool("no-leases", false, "clients without delegations")
	attachConc := fs.Int("attach-conc", 64, "clients attached at once")
	startAt := fs.Int64("start-at", 0, "start reading at this unix time (0 = once attached)")
	statsURL := fs.String("metad-stats", "", "metad chunk HTTP base URLs, comma list: their /stats before and after")
	every := fs.Duration("every", 10*time.Second, "report interval")
	out := fs.String("out", "", "write the final report here too (JSON)")
	fs.Parse(args)
	c.start()
	files, err := readManifests(*man)
	if err != nil {
		return err
	}
	if *match != "" {
		var f2 []mfile
		for _, m := range files {
			if strings.HasPrefix(m.Path, *match) {
				f2 = append(f2, m)
			}
		}
		files = f2
	}
	if len(files) == 0 {
		return errors.New("readers: no files in the manifest")
	}
	var modelBytes int64
	for _, m := range files {
		modelBytes += m.Size
	}
	ta := time.Now()
	cls, att, err := c.attachHosts(*vol, "rh", *hostFrom, *hosts, *attachConc, *noLeases)
	if err != nil {
		return err
	}
	hs := make([]*readHost, len(cls))
	for i, cl := range cls {
		hs[i] = &readHost{cl: cl, rs: newResolver(cl), refs: make([]atomic.Int32, len(files))}
	}
	emit(map[string]any{"readers_attached": len(cls), "attach_all_s": time.Since(ta).Seconds(), "attach": durStats(att),
		"files": len(files), "model_bytes": modelBytes, "readers": len(cls) * *perHost})
	cs0 := sumClientStats(cls, clientCounters...)
	waitStart(*startAt)
	ms0 := metadStats(*statsURL)
	l := newLat()
	var readBytes, filesDone, readersDone, mismatch, rerrs atomic.Int64
	loads := make([]time.Duration, len(cls)**perHost)
	var firstFull atomic.Int64
	stop := make(chan struct{})
	t0 := time.Now()
	go func() {
		tk := time.NewTicker(*every)
		defer tk.Stop()
		last, lastT := int64(0), t0
		for {
			select {
			case <-stop:
				return
			case now := <-tk.C:
				n := readBytes.Load()
				emit(map[string]any{"readers_progress": int(now.Sub(t0).Seconds()), "gb": float64(n) / 1e9,
					"gb_s": float64(n-last) / now.Sub(lastT).Seconds() / 1e9, "files": filesDone.Load(),
					"readers_done": readersDone.Load(), "errors": rerrs.Load(), "mismatch": mismatch.Load()})
				last, lastT = n, now
			}
		}
	}()
	var wg sync.WaitGroup
	var emu sync.Mutex
	errKinds := map[string]int{}
	note := func(k string) {
		if len(k) > 160 {
			k = k[:160]
		}
		emu.Lock()
		errKinds[k]++
		emu.Unlock()
	}
	for hi, h := range hs {
		for r := 0; r < *perHost; r++ {
			wg.Add(1)
			go func(hi, r int, h *readHost) {
				defer wg.Done()
				idx := make([]int, len(files))
				for i := range idx {
					idx[i] = i
				}
				switch *order {
				case "rotate":
					k := r % len(files)
					idx = append(idx[k:], idx[:k]...)
				case "shuffle":
					rand.New(rand.NewSource(int64(hi*7919+r))).Shuffle(len(idx), func(i, j int) { idx[i], idx[j] = idx[j], idx[i] })
				}
				buf := make([]byte, *bufKB<<10)
				ok := true
				for _, i := range idx {
					m := files[i]
					tf := time.Now()
					got, n, ino, err := readOne(h, m, buf, *verify, &readBytes)
					d := time.Since(tf)
					switch {
					case err != nil:
						ok = false
						rerrs.Add(1)
						note(err.Error())
						l.add("file", d, syscall.EIO)
					case *verify && got != m.Sha256:
						ok = false
						mismatch.Add(1)
						note("sha256 mismatch " + m.Path)
						l.add("file", d, syscall.EBADMSG)
					case n != m.Size:
						ok = false
						mismatch.Add(1)
						note(fmt.Sprintf("size %d != %d %s", n, m.Size, m.Path))
						l.add("file", d, syscall.EBADMSG)
					default:
						l.add("file", d, 0)
						if m.Size >= 64<<20 {
							l.add("file_per_gb", time.Duration(float64(d)*1e9/float64(m.Size)), 0)
						}
						filesDone.Add(1)
					}
					if int(h.refs[i].Add(1)) == *perHost && *forget && ino != 0 {
						h.cl.LibForget(ino)
					}
				}
				if ok {
					el := time.Since(t0)
					loads[hi**perHost+r] = el
					firstFull.CompareAndSwap(0, int64(el))
					readersDone.Add(1)
				}
			}(hi, r, h)
		}
	}
	wg.Wait()
	wall := time.Since(t0)
	close(stop)
	ms1 := metadStats(*statsURL)
	cs1 := sumClientStats(cls, clientCounters...)
	var done []time.Duration
	for _, d := range loads {
		if d > 0 {
			done = append(done, d)
		}
	}
	cd := map[string]int64{}
	for k, v := range cs1 {
		cd[k] = v - cs0[k]
	}
	rep := l.report("readers")
	rep["vol"] = *vol
	rep["hosts"], rep["per_host"], rep["readers"] = len(cls), *perHost, len(cls)**perHost
	rep["files"], rep["model_bytes"] = len(files), modelBytes
	rep["read_bytes"] = readBytes.Load()
	rep["wall_s"] = wall.Seconds()
	rep["agg_gb_s"] = float64(readBytes.Load()) / wall.Seconds() / 1e9
	rep["first_full_load_s"] = time.Duration(firstFull.Load()).Seconds()
	rep["full_loads"] = durStats(done)
	rep["readers_done"], rep["read_errors"], rep["mismatches"] = readersDone.Load(), rerrs.Load(), mismatch.Load()
	if len(errKinds) > 0 {
		rep["error_kinds"] = errKinds
	}
	rep["client"] = cd
	rep["fetched_per_host_gb"] = float64(cd["bytes_fetched"]) / float64(len(cls)) / 1e9
	if ms0 != nil {
		d := map[string]any{}
		for u, a := range ms1 {
			am, _ := a.(map[string]any)
			bm, _ := ms0[u].(map[string]any)
			d[u] = statsDelta(bm, am)
		}
		rep["metad_delta"] = d
	}
	emit(rep)
	if *out != "" {
		b, _ := json.MarshalIndent(rep, "", " ")
		os.WriteFile(*out, b, 0o644)
	}
	for _, cl := range cls {
		cl.Close()
	}
	if rerrs.Load() > 0 || mismatch.Load() > 0 {
		return fmt.Errorf("readers: %d errors, %d mismatches", rerrs.Load(), mismatch.Load())
	}
	return nil
}

// readOne reads m in full through h's client: its sha256 (when verify),
// bytes read and inode.
func readOne(h *readHost, m mfile, buf []byte, verify bool, moved *atomic.Int64) (string, int64, uint64, error) {
	dir, name := path.Split(m.Path)
	pino, errno := h.rs.dir(dir, false)
	if errno != 0 {
		return "", 0, 0, fmt.Errorf("lookup %s: %v", dir, errno)
	}
	var f *client2.File
	for try := 0; ; try++ {
		f, errno = h.cl.OpenName(pino, name, false)
		if errno == 0 || try >= 3 || (errno != syscall.ETIMEDOUT && errno != syscall.EIO && errno != syscall.EAGAIN) {
			break
		}
		time.Sleep(time.Second)
	}
	if errno != 0 {
		return "", 0, 0, fmt.Errorf("open %s: %v", m.Path, errno)
	}
	defer f.Close()
	hh := sha256.New()
	var off int64
	for {
		n, errno := f.ReadAt(buf, off)
		if n > 0 {
			if verify {
				hh.Write(buf[:n])
			}
			off += int64(n)
			moved.Add(int64(n))
		}
		if errno != 0 {
			return "", off, f.Ino, fmt.Errorf("read %s at %d: %v", m.Path, off, errno)
		}
		if n < len(buf) {
			break
		}
	}
	return hex.EncodeToString(hh.Sum(nil)), off, f.Ino, nil
}

// ---------------- checkpoints ----------------

func parseBytes(s string) (int64, error) {
	s = strings.TrimSpace(strings.ToUpper(s))
	mult := int64(1)
	for _, u := range []struct {
		suf string
		m   int64
	}{{"T", 1 << 40}, {"G", 1 << 30}, {"M", 1 << 20}, {"K", 1 << 10}} {
		if strings.HasSuffix(s, u.suf) || strings.HasSuffix(s, u.suf+"B") || strings.HasSuffix(s, u.suf+"IB") {
			s = strings.TrimSuffix(strings.TrimSuffix(strings.TrimSuffix(s, "B"), "I"), u.suf)
			mult = u.m
			break
		}
	}
	var f float64
	if _, err := fmt.Sscanf(s, "%g", &f); err != nil {
		return 0, fmt.Errorf("bad size %q", s)
	}
	return int64(f * float64(mult)), nil
}

// ckptStream: the bytes of checkpoint (seed, writer, n): unique per
// checkpoint, so the store dedupes none of them.
func ckptStream(seed int64, w, n int) *randv2.ChaCha8 {
	var k [32]byte
	binary.LittleEndian.PutUint64(k[0:], uint64(seed))
	binary.LittleEndian.PutUint64(k[8:], uint64(w))
	binary.LittleEndian.PutUint64(k[16:], uint64(n))
	copy(k[24:], "sfsckpt!")
	return randv2.NewChaCha8(k)
}

type logFile struct {
	mu    sync.Mutex
	f     *client2.File
	lines int64
}

func runCkpt(args []string) error {
	var c common
	fs := flag.NewFlagSet("ckpt", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "ml", "volume")
	dirName := fs.String("dir", "train", "directory in the volume")
	writers := fs.Int("writers", 100, "writers (training ranks) in this process")
	writerFrom := fs.Int("writer-from", 0, "index of this process's first writer")
	hosts := fs.Int("hosts", 10, "emulated hosts the writers are spread over (one client each)")
	hostFrom := fs.Int("host-from", 0, "index of this process's first host")
	sizeS := fs.String("size", "1G", "checkpoint size")
	n := fs.Int("n", 1, "checkpoints per writer")
	conc := fs.Int("conc", 0, "checkpoints being written at once (0 = every writer; bounds the client caches' disk)")
	logEvery := fs.Duration("log-every", time.Second, "each writer appends a log line this often (0 = no logs)")
	sharedLog := fs.String("shared-log", "all.log", "log every writer also appends to (\"\" = none)")
	man := fs.String("manifest", "", "checkpoint manifest out (JSON lines)")
	startAt := fs.Int64("start-at", 0, "start at this unix time (0 = once attached)")
	statsURL := fs.String("metad-stats", "", "metad chunk HTTP base URLs: their /stats before and after")
	every := fs.Duration("every", 10*time.Second, "report interval")
	out := fs.String("out", "", "write the final report here too (JSON)")
	fs.Parse(args)
	c.start()
	size, err := parseBytes(*sizeS)
	if err != nil {
		return err
	}
	mw, err := openManifest(*man)
	if err != nil {
		return err
	}
	cls, att, err := c.attachHosts(*vol, "wh", *hostFrom, *hosts, 64, false)
	if err != nil {
		return err
	}
	rss := make([]*resolver, len(cls))
	for i, cl := range cls {
		rss[i] = newResolver(cl)
	}
	emit(map[string]any{"ckpt_attached": len(cls), "attach": durStats(att), "writers": *writers, "size": size, "n": *n})
	// one handle on the shared log per host, appended by its writers
	shared := make([]*logFile, len(cls))
	if *sharedLog != "" && *logEvery > 0 {
		for i, cl := range cls {
			d, errno := rss[i].dir(*dirName, true)
			if errno != 0 {
				return fmt.Errorf("mkdir %s: %v", *dirName, errno)
			}
			f, _, errno := cl.Create(d, *sharedLog, 0o644, false, false)
			if errno != 0 {
				return fmt.Errorf("open shared log: %v", errno)
			}
			shared[i] = &logFile{f: f}
		}
	}
	waitStart(*startAt)
	ms0 := metadStats(*statsURL)
	l := newLat()
	var written, ckDone, ckFail, appends, appendFail atomic.Int64
	sem := make(chan struct{}, max(1, *conc))
	if *conc <= 0 {
		sem = make(chan struct{}, *writers)
	}
	stop, logStop := make(chan struct{}), make(chan struct{})
	t0 := time.Now()
	go func() {
		tk := time.NewTicker(*every)
		defer tk.Stop()
		last, lastT := int64(0), t0
		for {
			select {
			case <-stop:
				return
			case now := <-tk.C:
				b := written.Load()
				emit(map[string]any{"ckpt_progress": int(now.Sub(t0).Seconds()), "gb": float64(b) / 1e9,
					"gb_s": float64(b-last) / now.Sub(lastT).Seconds() / 1e9, "ckpts": ckDone.Load(), "failed": ckFail.Load(),
					"appends": appends.Load(), "append_fail": appendFail.Load()})
				last, lastT = b, now
			}
		}
	}()
	own := make([]*logFile, *writers)
	var wg, lwg sync.WaitGroup
	appendLine := func(lf *logFile, line string, op string) {
		if lf == nil {
			return
		}
		t := time.Now()
		lf.mu.Lock()
		e := lf.f.Append([]byte(line))
		if e == 0 {
			e = lf.f.Fsync()
		}
		if e == 0 {
			lf.lines++
		}
		lf.mu.Unlock()
		l.add(op, time.Since(t), e)
		if e != 0 {
			appendFail.Add(1)
		} else {
			appends.Add(1)
		}
	}
	for w := 0; w < *writers; w++ {
		wi := *writerFrom + w
		hi := w % len(cls)
		cl, rs := cls[hi], rss[hi]
		wdir := fmt.Sprintf("%s/w%05d", *dirName, wi)
		d, errno := rs.dir(wdir, true)
		if errno != 0 {
			return fmt.Errorf("mkdir %s: %v", wdir, errno)
		}
		if *logEvery > 0 {
			f, _, errno := cl.Create(d, "train.log", 0o644, false, false)
			if errno != 0 {
				return fmt.Errorf("open %s/train.log: %v", wdir, errno)
			}
			own[w] = &logFile{f: f}
			lwg.Add(1)
			go func(w, wi int, lf, sh *logFile) {
				defer lwg.Done()
				tk := time.NewTicker(*logEvery)
				defer tk.Stop()
				step := 0
				for {
					select {
					case <-logStop:
						return
					case <-tk.C:
					}
					step++
					line := fmt.Sprintf("w%05d step=%d loss=%.4f t=%d\n", wi, step, 2.0/float64(step+1), time.Now().UnixMilli())
					appendLine(lf, line, "append_own")
					appendLine(sh, line, "append_shared")
				}
			}(w, wi, own[w], shared[hi])
		}
		wg.Add(1)
		go func(wi int, cl *client2.Client, d uint64, wdir string) {
			defer wg.Done()
			buf := make([]byte, wire2.ChunkSize)
			for k := 0; k < *n; k++ {
				sem <- struct{}{}
				m, err := writeCkpt(cl, d, wdir, c.seed, wi, k, size, buf, &written, l)
				<-sem
				if err != nil {
					ckFail.Add(1)
					emit(map[string]any{"error": err.Error()})
					continue
				}
				ckDone.Add(1)
				mw.add(m)
			}
		}(wi, cl, d, wdir)
	}
	wg.Wait()
	wall := time.Since(t0)
	close(logStop)
	lwg.Wait()
	close(stop)
	// close the logs, then read every one back and count its lines
	var logBad atomic.Int64
	var wantShared int64
	for _, lf := range own {
		if lf != nil {
			if e := lf.f.Close(); e != 0 {
				logBad.Add(1)
			}
		}
	}
	for _, lf := range shared {
		if lf != nil {
			wantShared += lf.lines
			if e := lf.f.Close(); e != 0 {
				logBad.Add(1)
			}
		}
	}
	countLines := func(cl *client2.Client, rs *resolver, p string) (int64, error) {
		dir, name := path.Split(p)
		pino, errno := rs.dir(dir, false)
		if errno != 0 {
			return 0, fmt.Errorf("lookup %s: %v", dir, errno)
		}
		f, errno := cl.OpenName(pino, name, false)
		if errno != 0 {
			return 0, fmt.Errorf("open %s: %v", p, errno)
		}
		defer f.Close()
		b, _, errno := f.ReadAll()
		if errno != 0 {
			return 0, fmt.Errorf("read %s: %v", p, errno)
		}
		return int64(bytes.Count(b, []byte("\n"))), nil
	}
	logCheck := map[string]any{}
	if *logEvery > 0 {
		var short int
		for w, lf := range own {
			if lf == nil {
				continue
			}
			p := fmt.Sprintf("%s/w%05d/train.log", *dirName, *writerFrom+w)
			got, err := countLines(cls[w%len(cls)], rss[w%len(cls)], p)
			if err != nil || got != lf.lines {
				short++
				if short <= 5 {
					emit(map[string]any{"log_mismatch": p, "want": lf.lines, "got": got, "err": fmt.Sprint(err)})
				}
			}
		}
		logCheck["own_logs"], logCheck["own_logs_wrong"] = len(own), short
		if *sharedLog != "" {
			got, err := countLines(cls[0], rss[0], *dirName+"/"+*sharedLog)
			// with several processes the shared log also holds the others' lines
			logCheck["shared_lines_this_process"], logCheck["shared_lines_in_file"] = wantShared, got
			if err != nil {
				logCheck["shared_err"] = err.Error()
			}
		}
	}
	ms1 := metadStats(*statsURL)
	st, _ := cls[0].Statfs()
	rep := l.report("ckpt")
	rep["vol"], rep["writers"], rep["hosts"], rep["size"], rep["n"] = *vol, *writers, len(cls), size, *n
	rep["ckpts"], rep["ckpt_failed"] = ckDone.Load(), ckFail.Load()
	rep["written_bytes"] = written.Load()
	rep["wall_s"] = wall.Seconds()
	rep["agg_gb_s"] = float64(written.Load()) / wall.Seconds() / 1e9
	rep["appends"], rep["append_failed"], rep["logs"] = appends.Load(), appendFail.Load(), logCheck
	rep["log_close_errors"] = logBad.Load()
	rep["volume"] = st
	if ms0 != nil {
		d := map[string]any{}
		for u, a := range ms1 {
			am, _ := a.(map[string]any)
			bm, _ := ms0[u].(map[string]any)
			d[u] = statsDelta(bm, am)
		}
		rep["metad_delta"] = d
	}
	emit(rep)
	if *out != "" {
		b, _ := json.MarshalIndent(rep, "", " ")
		os.WriteFile(*out, b, 0o644)
	}
	for _, cl := range cls {
		cl.ReleaseAll()
		cl.Close()
	}
	if ckFail.Load() > 0 || appendFail.Load() > 0 || logBad.Load() > 0 {
		return fmt.Errorf("ckpt: %d checkpoints failed, %d appends failed, %d log closes failed", ckFail.Load(), appendFail.Load(), logBad.Load())
	}
	if s, _ := logCheck["own_logs_wrong"].(int); s > 0 {
		return fmt.Errorf("ckpt: %d logs hold the wrong line count", s)
	}
	return nil
}

// writeCkpt saves one checkpoint as a trainer does: temp file, fsync,
// rename over the final name, fsync the dir.
func writeCkpt(cl *client2.Client, d uint64, wdir string, seed int64, wi, k int, size int64, buf []byte,
	written *atomic.Int64, l *lat) (mfile, error) {
	name := fmt.Sprintf("ckpt-%04d.bin", k)
	tmp := name + ".tmp"
	t0 := time.Now()
	f, _, errno := cl.Create(d, tmp, 0o644, false, true)
	if errno != 0 {
		return mfile{}, fmt.Errorf("create %s/%s: %v", wdir, tmp, errno)
	}
	rng := ckptStream(seed, wi, k)
	h := sha256.New()
	var off int64
	for off < size {
		b := buf[:min(int64(len(buf)), size-off)]
		rng.Read(b)
		h.Write(b)
		if errno := f.WriteAt(b, off); errno != 0 {
			f.Close()
			return mfile{}, fmt.Errorf("write %s/%s at %d: %v", wdir, tmp, off, errno)
		}
		off += int64(len(b))
		written.Add(int64(len(b)))
	}
	tw := time.Now()
	if errno := f.Fsync(); errno != 0 {
		f.Close()
		return mfile{}, fmt.Errorf("fsync %s/%s: %v", wdir, tmp, errno)
	}
	l.add("ckpt_fsync", time.Since(tw), 0)
	ino := f.Ino
	if errno := f.Close(); errno != 0 {
		return mfile{}, fmt.Errorf("close %s/%s: %v", wdir, tmp, errno)
	}
	if errno := cl.Rename(d, tmp, d, name, 0); errno != 0 {
		return mfile{}, fmt.Errorf("rename %s/%s: %v", wdir, tmp, errno)
	}
	if errno := cl.LibFsync(d); errno != 0 {
		return mfile{}, fmt.Errorf("fsync dir %s: %v", wdir, errno)
	}
	cl.LibForget(ino)
	el := time.Since(t0)
	l.add("ckpt", el, 0)
	if size >= 64<<20 {
		l.add("ckpt_per_gb", time.Duration(float64(el)*1e9/float64(size)), 0)
	}
	return mfile{Path: wdir + "/" + name, Size: size, Sha256: hex.EncodeToString(h.Sum(nil)),
		Ms: float64(el.Microseconds()) / 1000}, nil
}

// ---------------- verify ----------------

func runVerify(args []string) error {
	var c common
	fs := flag.NewFlagSet("verify", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "ml", "volume")
	man := fs.String("manifest", "", "manifest(s) to check (comma list)")
	par := fs.Int("par", 8, "files read at once")
	fs.Parse(args)
	c.start()
	files, err := readManifests(*man)
	if err != nil {
		return err
	}
	cl, err := c.client(*vol, fmt.Sprintf("verify%d", os.Getpid()), false)
	if err != nil {
		return err
	}
	defer cl.Close()
	h := &readHost{cl: cl, rs: newResolver(cl)}
	q := make(chan mfile)
	go func() {
		for _, m := range files {
			q <- m
		}
		close(q)
	}()
	var ok, bad atomic.Int64
	var moved atomic.Int64
	var wg sync.WaitGroup
	t0 := time.Now()
	for w := 0; w < max(1, *par); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, 1<<20)
			for m := range q {
				got, n, ino, err := readOne(h, m, buf, true, &moved)
				if ino != 0 {
					cl.LibForget(ino)
				}
				if err != nil || got != m.Sha256 || n != m.Size {
					bad.Add(1)
					emit(map[string]any{"verify_bad": m.Path, "want": m.Sha256, "got": got, "size": n, "want_size": m.Size, "err": fmt.Sprint(err)})
					continue
				}
				ok.Add(1)
			}
		}()
	}
	wg.Wait()
	st, _ := cl.Statfs()
	emit(map[string]any{"verify_done": *vol, "ok": ok.Load(), "bad": bad.Load(), "bytes": moved.Load(),
		"s": time.Since(t0).Seconds(), "volume": st})
	if bad.Load() > 0 {
		return fmt.Errorf("verify: %d of %d files wrong", bad.Load(), len(files))
	}
	return nil
}
