//go:build darwin || linux || windows

package main

import (
	"context"
	"encoding/json"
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
	path := socketPath(strings.TrimSpace(string(label)))
	profile, err := resolveProfile(i.dir, false)
	if err != nil {
		t.Fatal(err)
	}
	i.path = path
	i.client = &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return dialIPC(ctx, path, filepath.Join(profile, "mgrd"))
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
	exe := filepath.Join(root, "mgrd-bin.exe")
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
