package main

// Agent-only template fast path (Phase 2 / Option B of the smarter-rebuild plan).
//
// The kortix-sandbox-agent-server binary is baked into EVERY template's runtime
// layer, and its bytes feed every template's content hash on the Kortix side, so
// a single agent-server change re-mints every template name and forces a FULL
// podman rebuild of all of them — apt + npm opencode + two opencode warm-boots
// (up to 180s/300s) + Chromium + mkfs — just to swap one ~100 MB file.
//
// swapTemplateAgent skips that rebuild entirely: it reassembles the predecessor
// template's rootfs from CAS, replaces ONLY /usr/local/bin/kortix-agent inside
// the raw ext4 via debugfs (no mount, no rebuild), and re-chunk-uploads as the
// new template. CAS HEAD-before-PUT means only the agent's changed chunks ship.
//
// Scope: this primitive is provider-specific to Platinum (it owns the host
// filesystem + CAS) — Daytona has no rootfs handle and keeps doing a full
// rebuild. COLD templates are fully covered here. STATEFUL templates ALSO need
// their warm snapshot dropped + re-captured (the frozen memory dump still runs
// the OLD agent); the CP drives that via template.drop_snapshot, exactly as it
// already does for a normal rebuild.

import (
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// agentGuestPath is where the kortix-agent daemon binary lives inside every
// template rootfs (COPY'd to /usr/local/bin by the Kortix runtime layer — see
// comp apps/api/src/snapshots/dockerfile-layer.ts). swapTemplateAgent rewrites
// exactly this file.
const agentGuestPath = "/usr/local/bin/kortix-agent"

// swapTemplateAgent builds the NEW template (newTemplateID) from an EXISTING
// template's rootfs by replacing only the kortix-agent binary, then chunk-uploads
// it. Returns the manifest fields the CP persists on the new template row (same
// shape as a build_from_* result). Never mutates the source template.
func swapTemplateAgent(ctx context.Context, newTemplateID, sourceTemplateID, sourceManifestS3Key string, sourceTotalSize int64, agentS3Key string) (map[string]any, error) {
	if s3Client == nil {
		return nil, fmt.Errorf("swap_agent: S3 not configured on this host")
	}
	if casMat == nil {
		return nil, fmt.Errorf("swap_agent: CAS materializer not initialized")
	}
	if newTemplateID == "" || sourceManifestS3Key == "" || agentS3Key == "" {
		return nil, fmt.Errorf("swap_agent: newTemplateId, sourceManifestS3Key and agentS3Key are required")
	}

	// Work in a private temp dir: Materialize maintains a same-path etag cache
	// keyed to the SOURCE manifest, so we must NOT reassemble onto the source's
	// (or the new template's) canonical rootfs path — that would corrupt the
	// source cache or mis-tag the result. The new template materializes fresh
	// from CAS on first spawn (its chunks are already in S3 after the upload).
	work, err := os.MkdirTemp("", "aec-swap-*")
	if err != nil {
		return nil, fmt.Errorf("swap_agent: temp dir: %w", err)
	}
	defer os.RemoveAll(work)
	rootfs := filepath.Join(work, "rootfs.ext4")

	// 1. Reassemble the predecessor's rootfs from CAS. Chunk-cache-fast when this
	//    host already carries the source chunks (a recent build/spawn), else it
	//    downloads them once.
	if err := casMat.Materialize(ctx, sourceTemplateID, sourceManifestS3Key, rootfs, sourceTotalSize); err != nil {
		return nil, fmt.Errorf("swap_agent: materialize source rootfs (template=%s): %w", sourceTemplateID, err)
	}

	// 2. Fetch + decompress the new agent binary to the work dir.
	agentBin := filepath.Join(work, "kortix-agent")
	if err := downloadAndGunzip(ctx, agentS3Key, agentBin); err != nil {
		return nil, fmt.Errorf("swap_agent: stage new agent (%s): %w", agentS3Key, err)
	}

	// 2b. Validate the payload IS a plausible executable before baking it in. An
	//     empty/truncated dist (e.g. an interrupted `bun build`) gzips + gunzips
	//     cleanly, and a COLD template never execs the agent before it's served —
	//     so without this a dead control daemon would ship as a `ready` template.
	agentSize, err := assertValidAgentBinary(agentBin)
	if err != nil {
		return nil, fmt.Errorf("swap_agent: %w", err)
	}

	// 3. Swap the binary inside the raw ext4 via debugfs (no mount needed).
	if err := replaceFileInExt4(rootfs, agentGuestPath, agentBin, 0o100755); err != nil {
		return nil, fmt.Errorf("swap_agent: %w", err)
	}

	// 4. Repair the in-place inode rewrite. e2fsck's exit is a BITMASK: 0=clean,
	//    1/2=errors corrected (fine), but 4=errors LEFT UNCORRECTED, 8=operational
	//    error (e2fsck missing / couldn't open the image), 16=usage. Unlike a
	//    normal build there is NO downstream resize2fs integrity gate here, so
	//    e2fsck IS the check — anything past "corrected" must fail the swap.
	if err := fsckExt4(rootfs); err != nil {
		return nil, fmt.Errorf("swap_agent: %w", err)
	}

	// 4b. debugfs SCRIPT mode exits 0 even when an inner `write` fails (e.g. ENOSPC
	//     on a near-full image), so confirm the new agent actually landed: its size
	//     inside the ext4 must equal the staged binary's size.
	if got, err := ext4FileSize(rootfs, agentGuestPath); err != nil {
		return nil, fmt.Errorf("swap_agent: post-swap verify: %w", err)
	} else if got != agentSize {
		return nil, fmt.Errorf("swap_agent: post-swap size mismatch for %s: in-fs=%d staged=%d (debugfs write likely failed)", agentGuestPath, got, agentSize)
	}

	// 5. Chunk-upload the modified rootfs as the NEW template. HEAD-before-PUT
	//    transfers only the agent's changed chunks, not the whole rootfs.
	extra := maybeChunkUpload(ctx, newTemplateID, rootfs)
	if extra == nil {
		return nil, fmt.Errorf("swap_agent: chunk-upload failed (S3 unset or upload error — see host-agent logs)")
	}
	return extra, nil
}

// debugfsReplaceScript builds the debugfs command script that swaps a single
// file inside a raw ext4 image: drop the old inode, write the host file, then set
// the full i_mode (incl. the regular-file type bit). debugfs `write` lands a
// 0644 file, so an executable must be restored to e.g. 0100755 or the entrypoint
// can't exec it. Pure (unit-tested).
func debugfsReplaceScript(guestPath, hostSrc string, mode uint32) string {
	return fmt.Sprintf("rm %s\nwrite %s %s\nsif %s mode 0%o\n", guestPath, hostSrc, guestPath, guestPath, mode)
}

// replaceFileInExt4 swaps a single file inside a raw ext4 image via debugfs (no
// mount; debugfs ships with e2fsprogs and operates on the raw image). Mirrors
// writeEnvIntoOverlay's primitive.
func replaceFileInExt4(ext4Path, guestPath, hostSrc string, mode uint32) error {
	cmd := exec.Command("debugfs", "-w", "-f", "-", ext4Path)
	cmd.Stdin = strings.NewReader(debugfsReplaceScript(guestPath, hostSrc, mode))
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("debugfs replace %s in %s: %w: %s", guestPath, ext4Path, err, out)
	}
	return nil
}

// assertValidAgentBinary checks the staged agent is a non-empty, plausible
// executable (an ELF binary or a shebang script) and returns its size for the
// post-swap verification. Guards against a 0-byte / truncated / non-executable
// payload that would otherwise ship as a dead control daemon (a cold template
// never execs the agent before serving, so nothing else would catch it).
func assertValidAgentBinary(path string) (int64, error) {
	fi, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	if fi.Size() == 0 {
		return 0, fmt.Errorf("agent binary %s is empty — refusing to swap", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	magic := make([]byte, 4)
	n, _ := io.ReadFull(f, magic)
	isELF := n >= 4 && magic[0] == 0x7f && magic[1] == 'E' && magic[2] == 'L' && magic[3] == 'F'
	isShebang := n >= 2 && magic[0] == '#' && magic[1] == '!'
	if !isELF && !isShebang {
		return 0, fmt.Errorf("agent binary %s is neither ELF nor a shebang script (magic %x) — refusing to swap", path, magic[:n])
	}
	return fi.Size(), nil
}

// fsckExt4 runs e2fsck and interprets its BITMASK exit: 0=clean, 1/2=errors
// corrected (acceptable); anything else — 4=uncorrected, 8=operational, 16=usage,
// or -1=couldn't run — fails the swap so a corrupt image never ships.
func fsckExt4(ext4Path string) error {
	cmd := exec.Command("e2fsck", "-fy", ext4Path)
	out, err := cmd.CombinedOutput()
	if cmd.ProcessState == nil {
		return fmt.Errorf("e2fsck failed to run on %s: %w", ext4Path, err)
	}
	if code := cmd.ProcessState.ExitCode(); code < 0 || code > 2 {
		return fmt.Errorf("e2fsck exit=%d (uncorrected corruption / operational error) on %s: %s", code, ext4Path, truncateBytes(out, 400))
	}
	return nil
}

var debugfsSizeRe = regexp.MustCompile(`Size:\s+(\d+)`)

// ext4FileSize returns a file's size inside a raw ext4 image via `debugfs stat` —
// used to confirm the swap wrote the FULL binary (debugfs script mode hides an
// inner write failure behind a 0 exit code).
func ext4FileSize(ext4Path, guestPath string) (int64, error) {
	out, err := exec.Command("debugfs", "-R", "stat "+guestPath, ext4Path).CombinedOutput()
	if err != nil {
		return 0, fmt.Errorf("debugfs stat %s: %w: %s", guestPath, err, truncateBytes(out, 200))
	}
	m := debugfsSizeRe.FindSubmatch(out)
	if m == nil {
		return 0, fmt.Errorf("debugfs stat %s: no Size field in output", guestPath)
	}
	return strconv.ParseInt(string(m[1]), 10, 64)
}

func truncateBytes(b []byte, n int) string {
	if len(b) > n {
		return string(b[:n]) + "…"
	}
	return string(b)
}

// downloadAndGunzip fetches a gzip-compressed S3 object and writes the
// decompressed bytes to destPath (mode 0755). The new kortix-agent is shipped as
// .gz — identical to the build context's kortix-agent.gz — to keep the upload
// small over the cross-cloud link.
func downloadAndGunzip(ctx context.Context, s3Key, destPath string) error {
	gzPath := destPath + ".gz"
	if _, err := s3Client.Download(ctx, s3Key, gzPath); err != nil {
		return fmt.Errorf("download %s: %w", s3Key, err)
	}
	defer os.Remove(gzPath)

	gzf, err := os.Open(gzPath)
	if err != nil {
		return err
	}
	defer gzf.Close()
	zr, err := gzip.NewReader(gzf)
	if err != nil {
		return fmt.Errorf("gunzip %s: %w", s3Key, err)
	}
	defer zr.Close()

	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err := io.Copy(out, zr); err != nil {
		return fmt.Errorf("decompress %s: %w", s3Key, err)
	}
	return nil
}
