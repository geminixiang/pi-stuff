package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestGhGet(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX fake gh")
	}
	for _, tc := range []struct {
		name, script, want, omit string
		timeout                  time.Duration
	}{
		{"no output before timeout", "exec sleep 30", "timed out after 100ms", "", 100 * time.Millisecond},
		{"stderr on failure", "printf 'discard this\none\ntwo\nthree\ngh: keychain unavailable\n' >&2; exit 1", "one\ntwo\nthree\ngh: keychain unavailable", "discard this", ghTimeout},
		{"successful response", "printf 'HTTP/2 200 OK\r\nETag: sample\r\n\r\n{\"ok\":true}'; echo warning >&2", "", "", ghTimeout},
		{"HTTP failure retains status", "printf 'HTTP/2 401 Unauthorized\r\n\r\n'; echo unauthorized >&2; exit 1", "", "", ghTimeout},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "gh"), []byte("#!/bin/sh\n"+tc.script+"\n"), 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
			res, err := ghGetWithTimeout(t.Context(), "/user", "", tc.timeout)
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) || (tc.omit != "" && strings.Contains(err.Error(), tc.omit)) {
					t.Fatalf("unexpected failure: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if tc.name == "HTTP failure retains status" {
				if res.status != 401 || res.checked("/user") == nil {
					t.Fatalf("unexpected response: %+v", res)
				}
				return
			}
			body, _ := res.body.(map[string]any)
			if res.status != 200 || res.headers.Get("ETag") != "sample" || body["ok"] != true {
				t.Fatalf("unexpected response: %+v", res)
			}
		})
	}
}

func TestGhStderrKeepsBoundedTail(t *testing.T) {
	var stderr ghStderr
	for _, chunk := range []string{strings.Repeat("a", 9000), strings.Repeat("b", 3000), "last"} {
		if n, err := stderr.Write([]byte(chunk)); n != len(chunk) || err != nil {
			t.Fatalf("Write = %d, %v", n, err)
		}
	}
	want := strings.Repeat("a", 1092) + strings.Repeat("b", 3000) + "last"
	if string(stderr.tail) != want {
		t.Fatalf("incorrect tail, got %d bytes", len(stderr.tail))
	}
}
