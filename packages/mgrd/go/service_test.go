package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func serviceFixture(t *testing.T, platform string) (serviceHost, serviceDefinition) {
	t.Helper()
	home := t.TempDir()
	profile := filepath.Join(home, "profile '100% $a&b")
	return serviceHost{platform: platform, home: home, config: filepath.Join(home, "xdg"), user: `host\fixture`, uid: "501"}, serviceDefinition{role: "daemon", label: serviceName(profile), profile: profile, bin: filepath.Join(profile, "mgrd", "bin", "mgrd"), command: "serve"}
}

func TestLaunchdServiceUpgradesRecognizedBridgeDefinition(t *testing.T) {
	host, d := serviceFixture(t, "darwin")
	d.role, d.command = "mail-bridge", "mail-bridge"
	d.label += ".mail-bridge"
	var calls []string
	var running bool
	host.run = func(_ context.Context, cmd string, args ...string) (string, error) {
		calls = append(calls, cmd+" "+args[0])
		if cmd == "/usr/bin/plutil" {
			return fmt.Sprintf(`{"Label":%q,"ProgramArguments":[%q,"mail-bridge"],"EnvironmentVariables":{"PI_CODING_AGENT_DIR":%q},"KeepAlive":true}`, d.label, d.bin, d.profile), nil
		}
		switch args[0] {
		case "bootstrap":
			running = true
		case "bootout":
			running = false
		case "print":
			if args[1] == "gui/501" {
				return "domain", nil
			}
			if !running {
				return "", errors.New("Could not find service")
			}
			return "path = " + d.file + "\nstate = running", nil
		}
		return "", nil
	}
	backend, err := defineService(host, &d)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(d.content, "a&amp;b") || !strings.Contains(d.content, "<key>KeepAlive</key><true/>") {
		t.Fatal(d.content)
	}
	running = true
	owned, err := backend.owns(t.Context(), d, "legacy plist")
	if err != nil || !owned {
		t.Fatal("legacy bridge rejected", err)
	}
	state, err := backend.inspect(t.Context(), d)
	if err != nil || !state.running {
		t.Fatal(state, err)
	}
	if err := putServiceFile(d, false); err != nil {
		t.Fatal(err)
	}
	if err := backend.enable(t.Context(), d, state, true); err != nil {
		t.Fatal(err)
	}
	state, err = backend.inspect(t.Context(), d)
	if err != nil || !state.running {
		t.Fatal(state, err)
	}
	if err := backend.disable(t.Context(), d, state); err != nil {
		t.Fatal(err)
	}
	if running || !slices.Contains(calls, "launchctl bootstrap") || !slices.Contains(calls, "launchctl bootout") {
		t.Fatal(calls)
	}
	if _, err := os.Stat(d.file); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}

func TestSystemdServiceRefusesForeignDefinitionAndRestartsOwnedUnit(t *testing.T) {
	host, d := serviceFixture(t, "linux")
	var calls []string
	host.run = func(_ context.Context, cmd string, args ...string) (string, error) {
		if cmd != "systemctl" || args[0] != "--user" {
			t.Fatalf("unexpected command %s %v", cmd, args)
		}
		calls = append(calls, args[1])
		return "LoadState=loaded\nFragmentPath=" + d.file + "\nActiveState=active\n", nil
	}
	backend, err := defineService(host, &d)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(d.file, host.config) || !strings.Contains(d.content, "100%% $$a&b") || !strings.Contains(d.content, "Restart=always") {
		t.Fatal(d.file, d.content)
	}
	foreign := d
	foreign.content = "[Service]\nExecStart=/different\n"
	if err := putServiceFile(foreign, false); err != nil {
		t.Fatal(err)
	}
	if err := manageService(t.Context(), host, d, true); err == nil || !strings.Contains(err.Error(), "does not match") {
		t.Fatal(err)
	}
	if err := manageService(t.Context(), host, d, false); err == nil || !strings.Contains(err.Error(), "does not match") {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(d.file)
	if err != nil || string(raw) != foreign.content {
		t.Fatal(string(raw), err)
	}
	if !slices.Equal(calls, []string{"show", "show"}) {
		t.Fatal(calls)
	}
	if err := putServiceFile(d, true); err != nil {
		t.Fatal(err)
	}
	if err := backend.enable(t.Context(), d, serviceState{exists: true, running: true}, true); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(calls[2:], []string{"daemon-reload", "enable", "restart"}) {
		t.Fatal(calls)
	}
	if err := manageService(t.Context(), host, d, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(d.file); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}

func TestTaskServiceChecksActionAndLoginIdentity(t *testing.T) {
	host, d := serviceFixture(t, "windows")
	d.bin += ".exe"
	var calls []string
	running := false
	host.run = func(_ context.Context, cmd string, args ...string) (string, error) {
		if cmd == "powershell.exe" {
			if running {
				return "Running\nTrue", nil
			}
			return "Ready\nFalse", nil
		}
		calls = append(calls, args[0])
		switch args[0] {
		case "/Run":
			running = true
		case "/End":
			running = false
		case "/Query":
			if slices.Contains(args, "/XML") {
				return d.content, nil
			}
			return `"\` + d.label + `","Ready"`, nil
		}
		return "", nil
	}
	backend, err := defineService(host, &d)
	if err != nil {
		t.Fatal(err)
	}
	owned, err := backend.owns(t.Context(), d, d.content)
	if !owned || err != nil {
		t.Fatalf("own XML rejected: %v, %v", owned, err)
	}
	for _, foreign := range []string{strings.ReplaceAll(d.content, "LeastPrivilege", "HighestAvailable"), strings.ReplaceAll(d.content, "powershell.exe", "other.exe"), strings.ReplaceAll(d.content, "InteractiveToken", "ServiceAccount")} {
		owned, err := backend.owns(t.Context(), d, foreign)
		if owned || err != nil {
			t.Fatalf("foreign XML not rejected: %v, %v", owned, err)
		}
	}
	if err := putServiceFile(d, false); err != nil {
		t.Fatal(err)
	}
	if err := backend.enable(t.Context(), d, serviceState{}, true); err != nil {
		t.Fatal(err)
	}
	if !running || !slices.Equal(calls, []string{"/Create", "/Change", "/Run"}) {
		t.Fatal(calls)
	}
	if err := backend.disable(t.Context(), d, serviceState{exists: true, running: true}); err != nil {
		t.Fatal(err)
	}
	if running || calls[len(calls)-1] != "/Delete" {
		t.Fatal(calls)
	}
}

func TestServiceHealthRequiresDaemonResponseAndFreshBridgeEvent(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) }))
	defer server.Close()
	b := bridge{dir: t.TempDir(), client: &http.Client{Transport: intervalTestTransport{url: server.URL, next: http.DefaultTransport}}}
	if err := serviceDaemonOK(t.Context(), b); err == nil || !strings.Contains(err.Error(), "503") {
		t.Fatal(err)
	}
	db, err := openStore(filepath.Join(b.dir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	appendEvent := func(kind, id, account string) {
		t.Helper()
		event := fmt.Sprintf(`{"specversion":"1.0","id":%q,"source":"mail","type":%q,"account":%q}`, id, "com.mail.bridge."+kind, account)
		if _, err := db.Exec("INSERT INTO events(event, received_at) VALUES(?, 0)", event); err != nil {
			t.Fatal(err)
		}
	}
	appendEvent("connected", "a", "one")
	after, err := bridgeServiceSequence(t.Context(), b.dir)
	if err != nil {
		t.Fatal(err)
	}
	assertHealthy := func(want bool) {
		t.Helper()
		got, err := bridgeServiceHealthy(t.Context(), b.dir, "mail", after)
		if err != nil || got != want {
			t.Fatalf("health %v, %v; want %v", got, err, want)
		}
	}
	assertHealthy(false)
	appendEvent("connected", "b", "one")
	appendEvent("failed", "c", "two")
	assertHealthy(true)
	appendEvent("failed", "d", "one")
	assertHealthy(false)
}

func TestServiceOperationsSerializeInOneProfile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "service.lock")
	first, err := lockService(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	if second, err := lockService(ctx, path); err == nil {
		second.Close()
		t.Fatal("concurrent lock succeeded")
	}
	first.Close()
	next, err := lockService(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	next.Close()
}
