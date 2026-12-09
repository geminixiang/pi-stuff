//go:build darwin || linux

package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestProfileHandoff(t *testing.T) {
	home := t.TempDir()
	exe := filepath.Join(home, "mgrd-test-bin")
	if out, err := exec.Command("go", "build", "-o", exe, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %s: %v", out, err)
	}
	t.Setenv("HOME", home)
	profile := filepath.Join(home, strings.Repeat("long-profile-", 10), ".pi", "agent")
	state := filepath.Join(profile, "mgrd")
	if err := os.MkdirAll(state, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(state, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(profile, filepath.Join(home, "alias")); err != nil {
		t.Fatal(err)
	}
	a := instance{dir: "~/alias", exe: exe}
	b := instance{dir: profile, exe: exe}
	x, err := a.command("service-name").Output()
	if err != nil {
		t.Fatal(err)
	}
	y, err := b.command("service-name").Output()
	if err != nil || string(x) != string(y) {
		t.Fatalf("different labels: %q %q: %v", x, y, err)
	}
	a.start(t)
	if len(a.path) >= 104 || len(profile) <= 104 {
		t.Fatalf("unexpected byte lengths: profile=%d endpoint=%d", len(profile), len(a.path))
	}
	t.Logf("connected: profile %d bytes, endpoint %d bytes", len(profile), len(a.path))
	for path, mode := range map[string]os.FileMode{state: 0700, filepath.Dir(a.path): 0700, a.path: 0600} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != mode {
			t.Fatalf("mode %04o, expected %04o", info.Mode().Perm(), mode)
		}
	}
	const sub = "/subscriptions/handoff"
	a.request(t, "PUT", sub+"/rules", `[{"level":"general","filter":{"exact":{"source":"handoff"}}}]`, 204)
	event := `{"specversion":"1.0","source":"handoff","type":"test","id":"drained"}`
	conn, err := net.DialTimeout("unix", a.path, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err = conn.SetDeadline(time.Now().Add(12 * time.Second)); err != nil {
		t.Fatal(err)
	}
	req := &http.Request{Method: "POST"}
	reader := bufio.NewReader(conn)
	if _, err = fmt.Fprintf(conn, "POST /events HTTP/1.1\r\nHost: instance\r\nContent-Type: application/cloudevents+json\r\nContent-Length: %d\r\nExpect: 100-continue\r\n\r\n%s", len(event), event[:len(event)-1]); err != nil {
		t.Fatal(err)
	}
	readStatus := func(want int) {
		t.Helper()
		r, err := http.ReadResponse(reader, req)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if r.StatusCode != want {
			t.Fatalf("expected %d, got %s", want, r.Status)
		}
	}
	readStatus(100)
	if err = a.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		_, err := os.Lstat(a.path)
		if errors.Is(err, os.ErrNotExist) {
			break
		}
		if err != nil || time.Now().After(deadline) {
			t.Fatalf("listener did not close: %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
	b.expectBusy(t)
	if _, err = io.WriteString(conn, event[len(event)-1:]); err != nil {
		t.Fatal(err)
	}
	readStatus(201)
	select {
	case err = <-a.exit:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("old process did not exit")
	}
	b.start(t)
	if a.path != b.path {
		t.Fatal("handoff changed endpoint")
	}
	if data := b.request(t, "GET", sub+"/events", "", 200); !strings.Contains(data, `"id":"drained"`) {
		t.Fatal(data)
	}
	if reason := b.request(t, "POST", sub+"/ack", `{"seq":2}`, 400); !strings.Contains(reason, "delivery range") {
		t.Fatal("missing ack diagnostic:", reason)
	}
	b.request(t, "POST", sub+"/ack", `{"seq":1}`, 204)
	b.request(t, "POST", "/events", strings.Replace(event, `"source":"handoff"`, `"source":"skip"`, 1), 201)
	result := make(chan string, 1)
	go func() {
		r, err := b.client.Get("http://instance" + sub + "/events")
		if err != nil {
			result <- err.Error()
			return
		}
		defer r.Body.Close()
		data, err := io.ReadAll(r.Body)
		if err != nil {
			result <- err.Error()
			return
		}
		result <- string(data)
	}()
	deadline = time.Now().Add(2 * time.Second)
	for !strings.Contains(b.request(t, "GET", "/subscriptions", "", 200), `"backlog":0`) {
		if time.Now().After(deadline) {
			t.Fatal("long poll did not consume skipped prefix")
		}
		time.Sleep(5 * time.Millisecond)
	}
	b.request(t, "POST", "/events", strings.Replace(event, "drained", "wake", 1), 201)
	if data := <-result; !strings.Contains(data, `"id":"wake"`) {
		t.Fatal("long poll did not wake:", data)
	}
}

func (i *instance) expectBusy(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	probe := exec.CommandContext(ctx, i.exe, "serve")
	probe.Env = i.command().Env
	out, err := probe.CombinedOutput()
	if err == nil || ctx.Err() != nil || !strings.Contains(string(out), "already running or draining") {
		t.Fatalf("expected prompt refusal: %s: %v", out, err)
	}
}
