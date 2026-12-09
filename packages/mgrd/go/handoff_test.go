//go:build darwin || linux

package main

import (
	"bufio"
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

func TestInstancesAndInstalledUpdate(t *testing.T) {
	root := t.TempDir()
	var err error
	build := func(name string) string {
		p := filepath.Join(root, name)
		out, err := exec.Command("go", "build", "-ldflags=-buildid="+name, "-o", p, ".").CombinedOutput()
		if err != nil {
			t.Fatalf("build: %s: %v", out, err)
		}
		return p
	}
	first, next := build("first"), build("next")
	installed := filepath.Join(root, "installed")
	if err = os.Symlink(first, installed); err != nil {
		t.Fatal(err)
	}
	a := instance{dir: filepath.Join(root, "a"), exe: installed}
	b := instance{dir: filepath.Join(root, "b"), exe: first}
	nameA, err := a.command("service-name").Output()
	if err != nil {
		t.Fatal(err)
	}
	nameB, err := b.command("service-name").Output()
	if err != nil || string(nameA) == string(nameB) {
		t.Fatalf("service names: %q %q: %v", nameA, nameB, err)
	}
	a.start(t)
	b.start(t)
	a.expectBusy(t)
	original := a.code(t)
	for _, i := range []*instance{&a, &b} {
		i.request(t, "PUT", "/subscriptions/sub/rules", `[{"level":"low","filter":{"prefix":{"source":""}}}]`, 204)
	}
	a.request(t, "POST", "/events", `{"specversion":"1.0","id":"a","source":"s","type":"t"}`, 201)
	pending := a.request(t, "GET", "/subscriptions/sub/events", "", 200)
	other := b.request(t, "GET", "/subscriptions", "", 200)
	if !strings.Contains(other, `"backlog":0`) {
		t.Fatal(other)
	}
	if err = os.Chtimes(first, time.Now(), time.Now()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(11 * time.Second)
	if a.code(t) != original || b.code(t) != original {
		t.Fatal("time-only update changed identity")
	}
	swap := filepath.Join(root, "swap")
	if err = os.Symlink(next, swap); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(swap, installed); err != nil {
		t.Fatal(err)
	}
	select {
	case err = <-a.exit:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("replacement did not drain and exit")
	}
	a.start(t)
	sum, err := digest(next)
	if err != nil || sum == original || a.code(t) != sum {
		t.Fatal("did not load replacement")
	}
	if a.request(t, "GET", "/subscriptions/sub/events", "", 200) != pending {
		t.Fatal("lost unacknowledged delivery")
	}
	time.Sleep(11 * time.Second)
	if a.code(t) != sum || b.code(t) != original || b.request(t, "GET", "/subscriptions", "", 200) != other {
		t.Fatal("unstable replacement or cross-instance change")
	}
	b.cmd.Process.Kill()
	<-b.exit
	b.start(t)
	if b.request(t, "GET", "/subscriptions", "", 200) != other {
		t.Fatal("failed stale socket recovery")
	}
}
