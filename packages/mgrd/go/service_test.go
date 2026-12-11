package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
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
			return fmt.Sprintf(`{"Label":%q,"ProgramArguments":[%q,"mail-bridge"],"EnvironmentVariables":{"PI_CODING_AGENT_DIR":%q,"PATH":"/opt/example/bin:/usr/bin:/bin"},"KeepAlive":true,"ThrottleInterval":60,"StandardErrorPath":%q}`, d.label, d.bin, d.profile, filepath.Join(host.home, "Library", "Logs", "mail-bridge.log")), nil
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
	adopted, err := (launchdService{host}).adopt(t.Context(), d, "legacy plist")
	if err != nil || !strings.Contains(adopted.content, "/opt/example/bin:/usr/bin:/bin") || !strings.Contains(adopted.content, filepath.Join(host.home, "Library", "Logs", "mail-bridge.log")) {
		t.Fatal("legacy bridge environment or log not preserved", err)
	}
	d = adopted
	if err := putServiceFile(d, false); err != nil {
		t.Fatal(err)
	}
	state, err := backend.inspect(t.Context(), d)
	if err != nil || !state.running {
		t.Fatal(state, err)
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

func TestLaunchdServiceWithSymlinkHome(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix home symlinks")
	}
	h, d := serviceFixture(t, "darwin")
	alias := filepath.Join(t.TempDir(), "home")
	if err := os.Symlink(h.home, alias); err != nil {
		t.Fatal(err)
	}
	d.bin = filepath.Join(alias, "mgrd")
	h.home = alias
	if err := os.WriteFile(d.bin, []byte("fixture"), 0700); err != nil {
		t.Fatal(err)
	}
	var loaded bool
	var out string
	h.run = func(_ context.Context, _ string, args ...string) (string, error) {
		switch args[0] {
		case "print":
			if args[1] == "gui/501" {
				return "domain", nil
			}
			if loaded {
				return out, nil
			}
			return "", errors.New("Could not find service")
		case "bootstrap":
			loaded = true
		case "bootout":
			loaded = false
		default:
			t.Fatalf("unexpected command %v", args)
		}
		return "", nil
	}
	backend, err := defineService(h, &d)
	if err != nil {
		t.Fatal(err)
	}
	if err := putServiceFile(d, false); err != nil {
		t.Fatal(err)
	}
	canonical := func(path string) string {
		t.Helper()
		p, err := filepath.EvalSymlinks(path)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	file, bin := canonical(d.file), canonical(d.bin)
	print := func(file, program, arg, command string) string {
		return fmt.Sprintf("path = %s\nprogram = %s\narguments = {\n%s\n%s\n}\nstate = running", file, program, arg, command)
	}
	if err := backend.enable(t.Context(), d, serviceState{}, true); err != nil {
		t.Fatal(err)
	}
	for _, foreign := range []string{print(bin, bin, bin, d.command), print(file, file, bin, d.command), print(file, bin, file, d.command), print(file, bin, bin, "other"), print(file+".missing", bin, bin, d.command)} {
		out = foreign
		if _, err := backend.inspect(t.Context(), d); err == nil {
			t.Fatal("accepted foreign or unresolved job", out)
		}
	}
	out = print(file, bin, bin, d.command)
	s, err := backend.inspect(t.Context(), d)
	if err != nil || !s.running {
		t.Fatal(s, err)
	}
	if err := backend.disable(t.Context(), d, s); err != nil {
		t.Fatal(err)
	}
	if loaded {
		t.Fatal("job is still loaded")
	}
	if _, err := os.Stat(file); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("plist still present", err)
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

func TestLaunchdRollsBackFailedBootstrap(t *testing.T) {
	h, d := serviceFixture(t, "darwin")
	const old = "legacy plist bytes"
	running := true
	starts := 0
	h.run = func(_ context.Context, cmd string, args ...string) (string, error) {
		if cmd == "/usr/bin/plutil" {
			return fmt.Sprintf(`{"Label":%q,"ProgramArguments":[%q,"serve"],"EnvironmentVariables":{"PI_CODING_AGENT_DIR":%q},"KeepAlive":true,"StandardErrorPath":%q}`, d.label, d.bin, d.profile, filepath.Join(h.home, "Library", "Logs", d.label+".log")), nil
		}
		switch args[0] {
		case "print":
			if args[1] == "gui/501" {
				return "domain", nil
			}
			if !running {
				return "", errors.New("Could not find service")
			}
			return "path = " + d.file + "\nstate = running", nil
		case "bootout":
			running = false
		case "bootstrap":
			starts++
			raw, err := os.ReadFile(d.file)
			if err != nil {
				t.Fatal(err)
			}
			if starts == 1 {
				if string(raw) == old {
					t.Fatal("new definition was not staged")
				}
				return "", errors.New("fixture bootstrap error")
			}
			if string(raw) != old {
				t.Fatal("previous definition was not restored before bootstrap")
			}
			running = true
		default:
			t.Fatalf("unexpected command: %v", args)
		}
		return "", nil
	}
	if _, err := defineService(h, &d); err != nil {
		t.Fatal(err)
	}
	previous := d
	previous.content = old
	if err := putServiceFile(previous, false); err != nil {
		t.Fatal(err)
	}
	err := manageService(t.Context(), h, d, true)
	if err == nil || !strings.Contains(err.Error(), "restored the previous LaunchAgent") || !running || starts != 2 {
		t.Fatalf("rollback: %v, running=%v, bootstrap count=%d", err, running, starts)
	}
}

func TestGitHubServiceDisableUsesInstalledPath(t *testing.T) {
	for _, platform := range []string{"linux", "windows"} {
		t.Run(platform, func(t *testing.T) {
			h, d := serviceFixture(t, platform)
			d.role, d.command = "github-bridge", "github-bridge"
			d.label += ".github-bridge"
			d.ghDir = filepath.Join(h.home, "other gh 'bin")
			if platform == "linux" {
				d.ghDir = "/opt/other gh 'bin"
			}
			var calls []string
			isRunning := true
			h.run = func(_ context.Context, cmd string, args ...string) (string, error) {
				calls = append(calls, cmd+" "+strings.Join(args, " "))
				switch cmd {
				case "systemctl":
					if args[1] == "show" {
						return "LoadState=loaded\nFragmentPath=" + d.file + "\nActiveState=active\n", nil
					}
				case "powershell.exe":
					if isRunning {
						return "Running\nTrue", nil
					}
					return "Ready\nFalse", nil
				case "schtasks":
					if slices.Contains(args, "/XML") {
						return d.content, nil
					}
					if args[0] == "/Query" {
						return `"\` + d.label + `","Ready"`, nil
					}
					if args[0] == "/End" {
						isRunning = false
					}
				}
				return "", nil
			}
			if _, err := defineService(h, &d); err != nil {
				t.Fatal(err)
			}
			if err := putServiceFile(d, false); err != nil {
				t.Fatal(err)
			}
			disable := d
			disable.ghDir = ""
			if err := manageService(t.Context(), h, disable, false); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(strings.Join(calls, "\n"), map[string]string{"linux": "disable --now", "windows": "/Delete /TN"}[platform]) {
				t.Fatal(calls)
			}
			if _, err := os.Stat(d.file); !errors.Is(err, os.ErrNotExist) {
				t.Fatal(err)
			}
		})
	}
}

func TestBridgeHealthDistinguishesPendingFailureAndConnected(t *testing.T) {
	h, d := serviceFixture(t, "linux")
	d.role, d.command = "github-bridge", "github-bridge"
	isRunning := true
	h.run = func(context.Context, string, ...string) (string, error) {
		state := "failed"
		if isRunning {
			state = "active"
		}
		return "LoadState=loaded\nFragmentPath=" + d.file + "\nActiveState=" + state + "\n", nil
	}
	backend, err := defineService(h, &d)
	if err != nil {
		t.Fatal(err)
	}
	b := bridge{dir: t.TempDir()}
	store, err := openStore(filepath.Join(b.dir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if healthy, err := waitService(t.Context(), backend, d, b, 0, 50*time.Millisecond); err != nil || healthy {
		t.Fatalf("expected pending: %v, %v", healthy, err)
	}
	isRunning = false
	if healthy, err := waitService(t.Context(), backend, d, b, 0, 30*time.Millisecond); err == nil || healthy {
		t.Fatalf("expected failure: %v, %v", healthy, err)
	}
	isRunning = true
	if _, err := store.Exec(`INSERT INTO events(event,received_at) VALUES('{"specversion":"1.0","id":"connected","source":"github","type":"com.github.bridge.connected"}',0)`); err != nil {
		t.Fatal(err)
	}
	if healthy, err := waitService(t.Context(), backend, d, b, 0, time.Second); err != nil || !healthy {
		t.Fatalf("expected healthy: %v, %v", healthy, err)
	}
	after, err := bridgeServiceSequence(t.Context(), b.dir)
	if err != nil || after == 0 {
		t.Fatalf("baseline: %d, %v", after, err)
	}
	if healthy, err := waitService(t.Context(), backend, d, b, after, 50*time.Millisecond); err != nil || healthy {
		t.Fatalf("stale event reported health: %v, %v", healthy, err)
	}
	inspect := h.run
	calls := 0
	h.run = func(ctx context.Context, cmd string, args ...string) (string, error) {
		calls++
		if calls == 2 {
			<-ctx.Done()
			return "", fmt.Errorf("no GUI domain: %w", ctx.Err())
		}
		return inspect(ctx, cmd, args...)
	}
	backend, err = defineService(h, &d)
	if err != nil {
		t.Fatal(err)
	}
	if healthy, err := waitService(t.Context(), backend, d, b, after, time.Second); err != nil || healthy || calls != 2 {
		t.Fatalf("deadline during supervisor inspection: %v, %v, calls=%d", healthy, err, calls)
	}
}

func TestLaunchdAdoptsOnlyKnownLogTemplates(t *testing.T) {
	for _, tc := range []struct {
		name, role, env, logDir string
		stdout                  bool
	}{
		{"primary daemon", "daemon", "", "", false},
		{"primary GitHub", "github-bridge", "PATH", "", false},
		{"primary Beeper", "beeper-bridge", "USER", "", false},
		{"primary Mail", "mail-bridge", "PATH", "", false},
		{"mini daemon", "daemon", "", "", false},
		{"mini GitHub", "github-bridge", "PATH", "pi-stuff", true},
		{"custom daemon", "daemon", "", "custom-service", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, d := serviceFixture(t, "darwin")
			if tc.role != "daemon" {
				d.role, d.command = tc.role, tc.role
				d.label += "." + d.role
			}
			name := d.role
			if d.role == "daemon" {
				name = d.label
			}
			if tc.name == "custom daemon" {
				name = "daemon-diagnostics"
			}
			log := filepath.Join(h.home, "Library", "Logs", tc.logDir, name+".log")
			env := map[string]string{"PI_CODING_AGENT_DIR": d.profile}
			if tc.env == "PATH" {
				env[tc.env] = "/opt/example/bin:/usr/bin:/bin"
			}
			if tc.env == "USER" {
				env[tc.env] = h.user
			}
			p := map[string]any{"Label": d.label, "ProgramArguments": []string{d.bin, d.command}, "KeepAlive": true, "EnvironmentVariables": env, "StandardErrorPath": log}
			if tc.stdout {
				p["StandardOutPath"] = log
			}
			if tc.env == "PATH" {
				p["ThrottleInterval"] = 60
			}
			raw, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			stopped := false
			h.run = func(_ context.Context, command string, args ...string) (string, error) {
				if command == "/usr/bin/plutil" {
					return string(raw), nil
				}
				if args[0] == "print" {
					if args[1] == "gui/501" {
						return "domain", nil
					}
					if stopped {
						return "", errors.New("Could not find service")
					}
					return "path = " + d.file + "\nstate = running", nil
				}
				if args[0] == "bootout" {
					stopped = true
					return "", nil
				}
				t.Fatalf("unexpected %v", args)
				return "", nil
			}
			if _, err := defineService(h, &d); err != nil {
				t.Fatal(err)
			}
			old := d
			old.content = string(raw)
			if err := putServiceFile(old, false); err != nil {
				t.Fatal(err)
			}
			err = manageService(t.Context(), h, d, false)
			if tc.name == "custom daemon" {
				if err == nil || !strings.Contains(err.Error(), "custom LaunchAgent log configuration") || stopped {
					t.Fatalf("custom definition changed: %v, stopped=%v", err, stopped)
				}
				if kept, err := os.ReadFile(d.file); err != nil || string(kept) != string(raw) {
					t.Fatalf("custom definition not kept: %v", err)
				}
			} else if err != nil || !stopped {
				t.Fatalf("known definition not stopped: %v", err)
			}
		})
	}
}
