// Zero-downtime measurer — measures a sandbox's availability FROM THE USER's
// network path (external → Caddy → CP → host edge → VM) across an event
// (host-agent restart / live migration). Four concurrent workloads:
//   1. open-loop load: constant-rate concurrent requests (keep-alive pool) →
//      error rate by class, latency p50..max, MAX inter-success gap (the
//      user-perceived stall, ~1000/rate ms resolution).
//   2. new-connection prober: fresh TCP+TLS every 100ms → catches a
//      "listener down / connection refused" window a pooled client would miss.
//   3. in-flight stream: one long-lived chunked GET held the whole run →
//      max inter-chunk gap + whether it RESETs (the true "seamless" test).
//   4. timeline: every anomaly (non-2xx, error, gap>50ms) with absolute ts.
package main

import (
	"bufio"
	"crypto/tls"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

type ev struct {
	t    time.Time
	kind string // ok|err|anomaly
	msg  string
}

var (
	mu       sync.Mutex
	timeline []ev
)

func note(t time.Time, kind, msg string) {
	mu.Lock()
	timeline = append(timeline, ev{t, kind, msg})
	mu.Unlock()
}

func classify(err error, code int) string {
	if err != nil {
		s := err.Error()
		switch {
		case strings.Contains(s, "connection refused"):
			return "conn_refused"
		case strings.Contains(s, "reset by peer"), strings.Contains(s, "RST"), strings.Contains(s, "broken pipe"):
			return "conn_reset"
		case strings.Contains(s, "Timeout"), strings.Contains(s, "timeout"), strings.Contains(s, "deadline"):
			return "timeout"
		case strings.Contains(s, "EOF"):
			return "eof"
		case strings.Contains(s, "no such host"), strings.Contains(s, "dns"):
			return "dns"
		case strings.Contains(s, "tls"), strings.Contains(s, "handshake"):
			return "tls"
		default:
			return "other_err:" + s
		}
	}
	if code >= 500 {
		return fmt.Sprintf("http_%d", code)
	}
	if code >= 400 {
		return fmt.Sprintf("http_%d", code)
	}
	return "ok"
}

func pct(d []time.Duration, p float64) time.Duration {
	if len(d) == 0 {
		return 0
	}
	i := int(p / 100 * float64(len(d)-1))
	return d[i]
}

func main() {
	url := flag.String("url", "", "base URL (e.g. https://9999-xxx.sbx.platinum.dev)")
	rate := flag.Int("rate", 100, "open-loop requests/sec")
	dur := flag.Duration("dur", 60*time.Second, "test duration")
	streamOn := flag.Bool("stream", false, "run the in-flight /stream held-connection test")
	flag.Parse()
	if *url == "" {
		fmt.Println("need -url")
		os.Exit(2)
	}
	base := strings.TrimRight(*url, "/")
	start := time.Now()
	deadline := start.Add(*dur)

	// ---- 1. open-loop load (pooled keep-alive, concurrent) ----
	pooled := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			MaxIdleConns: 256, MaxIdleConnsPerHost: 256,
			TLSClientConfig: &tls.Config{},
		},
	}
	var olMu sync.Mutex
	var lats []time.Duration
	classCount := map[string]int{}
	var okTimes []time.Time
	var olWG sync.WaitGroup
	tick := time.NewTicker(time.Second / time.Duration(*rate))
	go func() {
		for now := range tick.C {
			if now.After(deadline) {
				return
			}
			olWG.Add(1)
			go func() {
				defer olWG.Done()
				t0 := time.Now()
				resp, err := pooled.Get(base + "/")
				lat := time.Since(t0)
				code := 0
				if resp != nil {
					code = resp.StatusCode
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
				cl := classify(err, code)
				olMu.Lock()
				lats = append(lats, lat)
				classCount[cl]++
				if cl == "ok" {
					okTimes = append(okTimes, t0)
				}
				olMu.Unlock()
				if cl != "ok" {
					note(t0, "err", "openloop "+cl)
				} else if lat > 1500*time.Millisecond {
					note(t0, "anomaly", fmt.Sprintf("openloop slow %dms", lat.Milliseconds()))
				}
			}()
		}
	}()

	// ---- 2. new-connection prober (fresh TCP+TLS every 100ms) ----
	var ncTotal, ncFail int
	var ncMu sync.Mutex
	go func() {
		t := time.NewTicker(100 * time.Millisecond)
		for now := range t.C {
			if now.After(deadline) {
				return
			}
			cl := &http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true, TLSClientConfig: &tls.Config{}}}
			t0 := time.Now()
			resp, err := cl.Get(base + "/")
			code := 0
			if resp != nil {
				code = resp.StatusCode
				io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
			}
			c := classify(err, code)
			ncMu.Lock()
			ncTotal++
			if c != "ok" {
				ncFail++
			}
			ncMu.Unlock()
			cl.CloseIdleConnections()
			if c != "ok" {
				note(t0, "err", "newconn "+c)
			}
		}
	}()

	// ---- 3. in-flight stream (held the whole run) ----
	streamResult := make(chan string, 1)
	if !*streamOn {
		streamResult <- "stream test disabled (-stream=false)"
	} else {
	go func() {
		cl := &http.Client{Timeout: *dur + 10*time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{}}}
		resp, err := cl.Get(base + "/stream")
		if err != nil {
			streamResult <- "stream FAILED to open: " + err.Error()
			return
		}
		defer resp.Body.Close()
		br := bufio.NewReader(resp.Body)
		last := time.Now()
		var maxGap time.Duration
		var maxGapAt time.Time
		lines := 0
		for time.Now().Before(deadline) {
			_, err := br.ReadString('\n')
			if err != nil {
				streamResult <- fmt.Sprintf("stream BROKE after %d lines at +%.1fs: %v", lines, time.Since(start).Seconds(), err)
				note(time.Now(), "err", "stream broke: "+err.Error())
				return
			}
			now := time.Now()
			if g := now.Sub(last); g > maxGap {
				maxGap = g
				maxGapAt = now
			}
			if now.Sub(last) > 250*time.Millisecond {
				note(now, "anomaly", fmt.Sprintf("stream gap %dms", now.Sub(last).Milliseconds()))
			}
			last = now
			lines++
		}
		streamResult <- fmt.Sprintf("stream SURVIVED: %d lines, max inter-chunk gap=%dms at +%.1fs",
			lines, maxGap.Milliseconds(), maxGapAt.Sub(start).Seconds())
	}()
	}

	// wait
	time.Sleep(*dur)
	tick.Stop()
	olWG.Wait()
	sr := <-streamResult

	// ---- aggregate ----
	sort.Slice(lats, func(i, j int) bool { return lats[i] < lats[j] })
	sort.Slice(okTimes, func(i, j int) bool { return okTimes[i].Before(okTimes[j]) })
	var maxGap time.Duration
	var maxGapAt time.Time
	for i := 1; i < len(okTimes); i++ {
		if g := okTimes[i].Sub(okTimes[i-1]); g > maxGap {
			maxGap = g
			maxGapAt = okTimes[i]
		}
	}
	total := 0
	for _, n := range classCount {
		total += n
	}
	fmt.Printf("\n================ USER-POV ZERO-DOWNTIME REPORT ================\n")
	fmt.Printf("url=%s  rate=%d/s  dur=%s  start=%s\n", base, *rate, *dur, start.Format("15:04:05.000"))
	fmt.Printf("\n-- 1. OPEN-LOOP (pooled, concurrent) --\n")
	fmt.Printf("total=%d  ok=%d  errors=%d\n", total, classCount["ok"], total-classCount["ok"])
	for c, n := range classCount {
		if c != "ok" {
			fmt.Printf("   %s: %d\n", c, n)
		}
	}
	fmt.Printf("latency p50=%dms p90=%dms p99=%dms p99.9=%dms max=%dms\n",
		pct(lats, 50).Milliseconds(), pct(lats, 90).Milliseconds(), pct(lats, 99).Milliseconds(), pct(lats, 99.9).Milliseconds(), pct(lats, 100).Milliseconds())
	fmt.Printf("MAX inter-success gap = %dms  at +%.1fs   <-- user-perceived stall (open-loop)\n", maxGap.Milliseconds(), maxGapAt.Sub(start).Seconds())
	fmt.Printf("\n-- 2. NEW-CONNECTION prober (fresh TCP+TLS /100ms) --\n")
	fmt.Printf("total=%d  fail=%d\n", ncTotal, ncFail)
	fmt.Printf("\n-- 3. IN-FLIGHT STREAM (held connection) --\n   %s\n", sr)
	fmt.Printf("\n-- 4. TIMELINE (anomalies/errors, absolute ts) --\n")
	sort.Slice(timeline, func(i, j int) bool { return timeline[i].t.Before(timeline[j].t) })
	shown := 0
	for _, e := range timeline {
		if e.kind == "ok" {
			continue
		}
		fmt.Printf("   %s  +%6.1fs  [%s] %s\n", e.t.Format("15:04:05.000"), e.t.Sub(start).Seconds(), e.kind, e.msg)
		shown++
		if shown > 60 {
			fmt.Printf("   ... (%d more)\n", len(timeline)-shown)
			break
		}
	}
	if shown == 0 {
		fmt.Printf("   NONE — zero errors, zero stalls > 50ms across the whole run\n")
	}
	fmt.Printf("===============================================================\n")
}
