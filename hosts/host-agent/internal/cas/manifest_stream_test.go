package cas

import (
	"bytes"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
)

func streamResult(body []byte) (*Manifest, error) {
	raw, m, err := readManifestWhileScanning(bytes.NewReader(body), maxManifestBytes)
	if err != nil {
		return nil, err
	}
	if m == nil {
		return DecodeManifest(raw)
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return m, nil
}
func equalStreamDecode(t *testing.T, body []byte) {
	t.Helper()
	want, we := DecodeManifest(body)
	got, ge := streamResult(body)
	if (we == nil) != (ge == nil) || we != nil && we.Error() != ge.Error() || we == nil && !reflect.DeepEqual(want, got) {
		t.Fatalf("decode differs for %q: got=%+v/%v want=%+v/%v", body, got, ge, want, we)
	}
}
func TestManifestStreamEquivalence(t *testing.T) {
	valid := `{"version":1,"chunkSize":1,"totalSize":1,"chunkCount":1,"hashAlgo":"sha256","chunks":["` + strings.Repeat("a", 64) + `"]}`
	for _, s := range []string{valid, valid + " \n\t", valid + " {}", valid + " null", valid + "!", valid[:len(valid)-1], "null", "[]", "{}", `{"version":null}`, `{"chunks":[null]}`, strings.Replace(valid, `"version":1`, `"version":2,"version":1`, 1), strings.Replace(valid, `"chunks":`, `"chunks":[],"chunks":`, 1), strings.Replace(valid, `"chunks":`, `"chunks":null,"chunks":`, 1), strings.Replace(valid, strings.Repeat("a", 64), `\u0061`+strings.Repeat("a", 63), 1), strings.Replace(valid, `"version":1`, `"VERSION":1`, 1), strings.Replace(valid, `"version":1`, `"version":"1"`, 1), strings.Replace(valid, `"version":1`, `"unknown":{"x":[1,2]},"version":1`, 1)} {
		equalStreamDecode(t, []byte(s))
	}
}

type streamErrorReader struct {
	body []byte
	err  error
}

func (r *streamErrorReader) Read(p []byte) (int, error) {
	if len(r.body) == 0 {
		return 0, io.EOF
	}
	n := copy(p, r.body)
	r.body = r.body[n:]
	if len(r.body) == 0 {
		return n, r.err
	}
	return n, nil
}
func TestManifestStreamRetainsTransportErrorAndBound(t *testing.T) {
	sentinel := errors.New("body truncated after valid value")
	raw, m, err := readManifestWhileScanning(&streamErrorReader{[]byte(`{}`), sentinel}, 1024)
	if !errors.Is(err, sentinel) || m != nil || raw != nil {
		t.Fatalf("transport error lost: %q %v %v", raw, m, err)
	}
	raw, m, err = readManifestWhileScanning(strings.NewReader(`{}  `), 2)
	if err != nil || m != nil || len(raw) != 3 {
		t.Fatalf("bound: %q %v %v", raw, m, err)
	}
	raw, m, err = readManifestWhileScanning(strings.NewReader(`{}  `), 4)
	if err != nil || m == nil || len(raw) != 4 {
		t.Fatalf("complete body: %q %v %v", raw, m, err)
	}
}

// Decoder must consume transport before field decoding can complete, but its
// scanning readers use bounded chunks rather than a separate ReadAll pass.
func FuzzManifestStreamEquivalence(f *testing.F) {
	f.Add([]byte(`{"version":1,"chunkSize":1,"totalSize":0,"chunkCount":0,"hashAlgo":"sha256","chunks":[]}`))
	f.Add([]byte("null"))
	f.Add([]byte(`{"chunks":[null,"x"],"version":1}`))
	f.Fuzz(func(t *testing.T, body []byte) {
		if len(body) > 65536 {
			t.Skip()
		}
		equalStreamDecode(t, body)
	})
}
