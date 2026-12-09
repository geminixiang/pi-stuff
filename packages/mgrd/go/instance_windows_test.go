package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"golang.org/x/sys/windows"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"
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
	state := filepath.Join(profile, "mgrd")
	cred := filepath.Join(state, "pipe.pem")
	data, err := os.ReadFile(cred)
	if err != nil {
		t.Fatal(err)
	}
	who, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{state, cred} {
		sd, err := windows.GetNamedSecurityInfo(p, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
		if err != nil {
			t.Fatal(err)
		}
		acl, _, err := sd.DACL()
		if err != nil || acl == nil || acl.AceCount != 1 {
			t.Fatalf("unexpected state ACL: %v %v", sd, err)
		}
		var ace *windows.ACCESS_ALLOWED_ACE
		if err = windows.GetAce(acl, 0, &ace); err != nil {
			t.Fatal(err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || !(*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(who.User.Sid) {
			t.Fatalf("not a user-only ACL: %v", sd)
		}
	}
	if err = os.Rename(cred, cred+".held"); err != nil {
		t.Fatal(err)
	}
	_, err = dialIPC(t.Context(), a.path, state)
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatal("expected missing credential before dial", err)
	}
	if err = os.Rename(cred+".held", cred); err != nil {
		t.Fatal(err)
	}
	b := instance{dir: filepath.Join(root, "other"), exe: a.exe}
	b.start(t)
	other, err := os.ReadFile(filepath.Join(b.dir, "mgrd", "pipe.pem"))
	if err != nil || pipeName(a.path, data) == pipeName(a.path, other) || a.path == b.path {
		t.Fatal("profiles did not get independent pipe credentials", err)
	}
	b.cmd.Process.Kill()
	<-b.exit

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
	conn, err := dialIPC(t.Context(), a.path, state)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err = conn.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
		t.Fatal(err)
	}
	event := `{"specversion":"1.0","id":"draining","source":"other","type":"test"}`
	reader := bufio.NewReader(conn)
	if _, err = fmt.Fprintf(conn, "POST /events HTTP/1.1\r\nHost: instance\r\nContent-Type: application/cloudevents+json\r\nContent-Length: %d\r\nExpect: 100-continue\r\n\r\n%s", len(event), event[:len(event)-1]); err != nil {
		t.Fatal(err)
	}
	status := func(want int) {
		t.Helper()
		res, err := http.ReadResponse(reader, &http.Request{Method: "POST"})
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Fatalf("status %d, want %d", res.StatusCode, want)
		}
	}
	status(100)
	junction(installed, next)
	deadline := time.Now().Add(20 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		c, err := dialIPC(ctx, a.path, state)
		cancel()
		if err != nil {
			break
		}
		c.Close()
		if time.Now().After(deadline) {
			t.Fatal("listener did not close during update")
		}
		time.Sleep(50 * time.Millisecond)
	}
	a.expectBusy(t)
	if _, err = io.WriteString(conn, event[len(event)-1:]); err != nil {
		t.Fatal(err)
	}
	status(201)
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
