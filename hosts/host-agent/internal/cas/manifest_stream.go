package cas

import (
	"bytes"
	"encoding/json"
	"io"
)

// manifestReadObserver preserves a transport error even if Decoder completes a
// value from bytes returned with that error, or later drain reads return EOF.
type manifestReadObserver struct {
	r   io.Reader
	err error
}

func (r *manifestReadObserver) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	if err != nil && err != io.EOF && r.err == nil {
		r.err = err
	}
	return n, err
}

// readManifestWhileScanning overlaps standard-library JSON syntax scanning
// with bounded transport. Decoder still buffers a whole value before field
// decoding: this is not a custom streaming parser. Retain exact raw bytes for
// the authoritative digest, and always finish the bounded read before use.
// A nil manifest asks the caller to use the legacy decoder AFTER size/digest
// checks, retaining its exact invalid-input errors and fail-closed precedence.
func readManifestWhileScanning(src io.Reader, max int64) ([]byte, *Manifest, error) {
	observed := &manifestReadObserver{r: io.LimitReader(src, max+1)}
	var raw bytes.Buffer
	reader := io.TeeReader(observed, &raw)
	dec := json.NewDecoder(reader)
	var manifest Manifest
	decodeErr := dec.Decode(&manifest)
	_, drainErr := io.Copy(io.Discard, reader)
	if observed.err != nil {
		return nil, nil, observed.err
	}
	if drainErr != nil {
		return nil, nil, drainErr
	}
	body := raw.Bytes()
	if decodeErr != nil || int64(len(body)) > max {
		return body, nil, nil
	}
	// Decoder accepts multiple values; Unmarshal accepts just one and trailing
	// JSON whitespace. Inspect ALL trailing raw bytes, including buffered ones.
	for _, c := range body[dec.InputOffset():] {
		if c != ' ' && c != '\t' && c != '\r' && c != '\n' {
			return body, nil, nil
		}
	}
	return body, &manifest, nil
}
