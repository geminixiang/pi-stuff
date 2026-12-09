//go:build darwin || linux

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type instance struct {
	dir, exe, path string
	cmd            *exec.Cmd
	exit           chan error
	client         *http.Client
}

func (i *instance) command(args ...string) *exec.Cmd {
	cmd := exec.Command(i.exe, args...)
	cmd.Env = append(os.Environ(), "PI_CODING_AGENT_DIR="+i.dir)
	return cmd
}
func (i *instance) start(t *testing.T) {
	t.Helper()
	cmd := i.command("serve")
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	i.cmd = cmd
	exit := make(chan error, 1)
	i.exit = exit
	go func() { exit <- cmd.Wait(); close(exit) }()
	t.Cleanup(func() { cmd.Process.Kill(); <-exit })
	i.connect(t)
	deadline := time.Now().Add(5 * time.Second)
	for {
		res, err := i.client.Get("http://instance/")
		if err == nil {
			res.Body.Close()
			return
		}
		select {
		case err := <-exit:
			t.Fatalf("early exit: %v", err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (i *instance) connect(t *testing.T) {
	t.Helper()
	label, err := i.command("service-name").Output()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("/tmp", fmt.Sprintf("mgrd-%d", os.Geteuid()), strings.TrimSpace(string(label))+".sock")
	i.path = path
	i.client = &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}}
	t.Cleanup(i.client.CloseIdleConnections)
}
func (i *instance) request(t *testing.T, method, path, body string, status int) string {
	t.Helper()
	req, err := http.NewRequest(method, "http://instance"+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	media := "application/json"
	if path == "/events" {
		media = "application/cloudevents+json"
	}
	req.Header.Set("Content-Type", media)
	resp, err := i.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != status {
		t.Fatalf("%s %s: %s", method, path, resp.Status)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}
func (i *instance) code(t *testing.T) string {
	t.Helper()
	var id struct{ Code string }
	if err := json.Unmarshal([]byte(i.request(t, "GET", "/", "", 200)), &id); err != nil {
		t.Fatal(err)
	}
	return id.Code
}
func TestProfileSpelling(t *testing.T) {
	root := t.TempDir()
	exe := filepath.Join(root, "mgrd-bin")
	if out, err := exec.Command("go", "build", "-o", exe, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %s: %v", out, err)
	}
	a := instance{dir: filepath.Join(root, "Profile"), exe: exe}
	b := instance{dir: filepath.Join(root, "profile"), exe: exe}
	a.start(t)
	a.request(t, "PUT", "/subscriptions/probe/rules", "[]", 204)
	if err := os.MkdirAll(b.dir, 0700); err != nil {
		t.Fatal(err)
	}
	first, err := os.Stat(a.dir)
	if err != nil {
		t.Fatal(err)
	}
	second, err := os.Stat(b.dir)
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(first, second) {
		b.connect(t)
		if a.path != b.path {
			t.Fatal("same directory has two endpoints")
		}
		b.request(t, "GET", "/subscriptions/probe/rules", "", 200)
		t.Log("both spellings reached the same running subscription")
	} else {
		b.start(t)
		if a.path == b.path {
			t.Fatal("distinct directories share an endpoint")
		}
		b.request(t, "GET", "/subscriptions/probe/rules", "", 404)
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
