//go:build darwin || linux

package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestFailedBridgeLeavesProfileServing(t *testing.T) {
	home := t.TempDir()
	exe := filepath.Join(home, "mgrd")
	if out, err := exec.Command("go", "build", "-o", exe, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %s: %v", out, err)
	}
	a := instance{dir: filepath.Join(home, "agent"), exe: exe}
	a.start(t)
	a.request(t, "PUT", "/subscriptions/observer/rules", `[{"level":"low","filter":{"exact":{"source":"github"}}}]`, 204)
	before := a.request(t, "GET", "/", "", 200)
	if err := os.WriteFile(filepath.Join(home, "gh"), []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "github-bridge")
	cmd.Env = []string{"PATH=" + home, "HOME=" + home, "PI_CODING_AGENT_DIR=" + a.dir}
	if err := cmd.Run(); err == nil || cmd.ProcessState.ExitCode() != 1 {
		t.Fatal("expected failed bridge exit", err)
	}
	var batch struct{ Events []struct{ Event object } }
	if err := json.Unmarshal([]byte(a.request(t, "GET", "/subscriptions/observer/events", "", 200)), &batch); err != nil {
		t.Fatal(err)
	}
	if len(batch.Events) != 1 || batch.Events[0].Event["type"] != "com.github.bridge.failed" || batch.Events[0].Event["id"] != "state:failed:never" {
		t.Fatalf("unexpected failure delivery: %v", batch)
	}
	if a.request(t, "GET", "/", "", 200) != before {
		t.Fatal("mgrd identity changed")
	}
}
