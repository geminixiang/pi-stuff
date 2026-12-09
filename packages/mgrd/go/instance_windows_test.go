package main

import (
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWindowsInstalledUpdate(t *testing.T) {
	root := t.TempDir()
	t.Setenv("USERPROFILE", root)
	installed := filepath.Join(root, "installed")
	junction := func(name, target string) {
		t.Helper()
		if out, err := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", name, target).CombinedOutput(); err != nil {
			t.Fatalf("junction: %s: %v", out, err)
		}
	}
	build := func(version string) string {
		t.Helper()
		dir := filepath.Join(root, version)
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("go", "build", "-ldflags=-buildid="+version, "-o", filepath.Join(dir, "mgrd.exe"), ".").CombinedOutput(); err != nil {
			t.Fatalf("build: %s: %v", out, err)
		}
		return dir
	}
	first, next := build("first"), build("next")
	junction(installed, first)
	profile := filepath.Join(root, strings.Repeat("profile-", 18))
	if err := os.Mkdir(profile, 0700); err != nil {
		t.Fatal(err)
	}
	junction(filepath.Join(root, "alias"), profile)
	a := instance{dir: profile, exe: filepath.Join(installed, "mgrd.exe")}
	a.start(t)
	original := a.code(t)
	for _, spelling := range []string{"~/Alias", (&url.URL{Scheme: "file", Path: "/" + filepath.ToSlash(profile)}).String()} {
		alias := instance{dir: spelling, exe: a.exe}
		alias.connect(t)
		if alias.path != a.path || alias.code(t) != original {
			t.Fatal("different instance for", spelling)
		}
		alias.expectBusy(t)
	}
	const sub = "/subscriptions/sub"
	a.request(t, "PUT", sub+"/rules", `[{"level":"low","filter":{"exact":{"source":"s"}}}]`, 204)
	a.request(t, "POST", "/events", `{"specversion":"1.0","id":"1","source":"s","type":"t"}`, 201)
	pending := a.request(t, "GET", sub+"/events", "", 200)
	if err := os.Rename(installed, filepath.Join(root, "previous")); err != nil {
		t.Fatal(err)
	}
	junction(installed, next)
	select {
	case err := <-a.exit:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("installed replacement did not stop old image")
	}
	a.start(t)
	expected, err := digest(filepath.Join(next, "mgrd.exe"))
	if err != nil || a.code(t) != expected || expected == original {
		t.Fatal("wrong image after restart", err)
	}
	if err := a.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-a.exit
	a.start(t)
	if a.request(t, "GET", sub+"/events", "", 200) != pending {
		t.Fatal("lost pending delivery")
	}
	a.request(t, "POST", sub+"/ack", `{"seq":1}`, 204)
}
