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

	// 3. Swap the binary inside the raw ext4 via debugfs (no mount needed).
	if err := replaceFileInExt4(rootfs, agentGuestPath, agentBin, 0o100755); err != nil {
		return nil, fmt.Errorf("swap_agent: %w", err)
	}

	// 4. Tidy the in-place inode rewrite. A non-zero exit just means e2fsck fixed
	//    something; the rootfs is consistent afterward (mirrors the overlay path).
	_ = exec.Command("e2fsck", "-fy", rootfs).Run()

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
