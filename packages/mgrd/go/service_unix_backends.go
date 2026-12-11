package main

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

func xmlText(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

type launchdService struct{ serviceHost }

func (h launchdService) domain() string                    { return "gui/" + h.uid }
func (h launchdService) target(d serviceDefinition) string { return h.domain() + "/" + d.label }
func sameLaunchdPath(reported, expected string) bool {
	if !filepath.IsAbs(reported) || !filepath.IsAbs(expected) {
		return false
	}
	a, err := filepath.EvalSymlinks(reported)
	if err != nil {
		return false
	}
	b, err := filepath.EvalSymlinks(expected)
	return err == nil && a == b
}

func (h launchdService) inspect(ctx context.Context, d serviceDefinition) (serviceState, error) {
	out, err := h.run(ctx, "launchctl", "print", h.target(d))
	if err != nil {
		if _, domainErr := h.run(ctx, "launchctl", "print", h.domain()); domainErr != nil {
			return serviceState{}, fmt.Errorf("no launchd GUI domain for this login user: %w", domainErr)
		}
		if ctx.Err() != nil {
			return serviceState{}, ctx.Err()
		}
		if !strings.Contains(strings.ToLower(err.Error()), "could not find service") {
			return serviceState{}, err
		}
		return serviceState{}, nil
	}
	s := serviceState{exists: true}
	path, program := "", ""
	var args []string
	inArgs := false
	for line := range strings.SplitSeq(out, "\n") {
		line = strings.TrimSpace(line)
		if inArgs {
			if line == "}" {
				inArgs = false
			} else {
				args = append(args, line)
			}
			continue
		}
		if line == "arguments = {" {
			inArgs = true
			continue
		}
		k, v, ok := strings.Cut(strings.TrimSpace(line), " = ")
		if !ok {
			continue
		}
		if k == "path" && path == "" {
			path = v
		}
		if k == "program" && program == "" {
			program = v
		}
		if k == "state" && v == "running" {
			s.running = true
		}
	}
	if !sameLaunchdPath(path, d.file) || program != "" && !sameLaunchdPath(program, d.bin) || len(args) != 0 && (len(args) != 2 || !sameLaunchdPath(args[0], d.bin) || args[1] != d.command) {
		return s, fmt.Errorf("loaded LaunchAgent at %q does not match expected definition %q or command %q %s", path, d.file, d.bin, d.command)
	}
	return s, nil
}
func (h launchdService) owns(ctx context.Context, d serviceDefinition, raw string) (bool, error) {
	_, err := h.adopt(ctx, d, raw)
	return err == nil, err
}

func (h launchdService) adopt(ctx context.Context, d serviceDefinition, raw string) (serviceDefinition, error) {
	if raw == d.content {
		return d, nil
	}
	out, err := h.run(ctx, "/usr/bin/plutil", "-convert", "json", "-o", "-", "--", d.file)
	if err != nil {
		return d, err
	}
	var keys map[string]json.RawMessage
	if err := json.Unmarshal([]byte(out), &keys); err != nil {
		return d, err
	}
	for key := range keys {
		switch key {
		case "Label", "ProgramArguments", "EnvironmentVariables", "KeepAlive", "ThrottleInterval", "StandardErrorPath", "StandardOutPath":
		default:
			return d, fmt.Errorf("unrecognized LaunchAgent key %s in %s", key, d.file)
		}
	}
	var p struct {
		Label                              string
		ProgramArguments                   []string
		EnvironmentVariables               map[string]string
		KeepAlive                          bool
		ThrottleInterval                   *int
		StandardErrorPath, StandardOutPath string
	}
	if err := json.Unmarshal([]byte(out), &p); err != nil {
		return d, err
	}
	env := p.EnvironmentVariables
	if p.Label != d.label || !p.KeepAlive || !slices.Equal(p.ProgramArguments, []string{d.bin, d.command}) || env["PI_CODING_AGENT_DIR"] != d.profile || p.ThrottleInterval != nil && *p.ThrottleInterval != 60 {
		return d, fmt.Errorf("LaunchAgent %s does not match a managed profile, command, restart policy, or log path", d.file)
	}
	legacyName := d.role
	if d.role == "daemon" {
		legacyName = d.label
	}
	legacyLog := filepath.Join(h.home, "Library", "Logs", legacyName+".log")
	managedLog := filepath.Join(d.profile, "mgrd", d.label+".log")
	miniLog := filepath.Join(h.home, "Library", "Logs", "pi-stuff", "github-bridge.log")
	known := p.StandardOutPath == "" && (p.StandardErrorPath == legacyLog || p.StandardErrorPath == managedLog)
	known = known || d.role == "github-bridge" && p.StandardErrorPath == miniLog && p.StandardOutPath == miniLog
	if !known {
		return d, fmt.Errorf("custom LaunchAgent log configuration (StandardErrorPath=%q, StandardOutPath=%q); leaving it untouched", p.StandardErrorPath, p.StandardOutPath)
	}
	for key, value := range env {
		switch key {
		case "PI_CODING_AGENT_DIR":
		case "USER":
			if d.role != "beeper-bridge" || value != h.user {
				return d, fmt.Errorf("unexpected USER in %s", d.file)
			}
		case "PATH":
			if d.role != "github-bridge" && d.role != "mail-bridge" || !absoluteSearchPath(value) {
				return d, fmt.Errorf("unexpected PATH in %s", d.file)
			}
		default:
			return d, fmt.Errorf("unrecognized environment key %s in %s", key, d.file)
		}
	}
	if d.ghDir != "" {
		dirs := []string{d.ghDir}
		oldPath := env["PATH"]
		if oldPath == "" {
			oldPath = "/usr/bin:/bin:/usr/sbin:/sbin"
		}
		for _, dir := range strings.Split(oldPath, ":") {
			if !slices.Contains(dirs, dir) {
				dirs = append(dirs, dir)
			}
		}
		env["PATH"] = strings.Join(dirs, ":")
	}
	d.content = launchdContent(d, env["PATH"], env["USER"], p.StandardErrorPath, p.StandardOutPath)
	return d, nil
}
func (h launchdService) stop(ctx context.Context, d serviceDefinition) error {
	if _, err := h.run(ctx, "launchctl", "bootout", h.target(d)); err != nil {
		return err
	}
	stop, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	timer := time.NewTicker(100 * time.Millisecond)
	defer timer.Stop()
	for {
		state, err := h.inspect(stop, d)
		if err != nil {
			return err
		}
		if !state.exists {
			return nil
		}
		select {
		case <-stop.Done():
			return fmt.Errorf("waiting for LaunchAgent to unload: %w", stop.Err())
		case <-timer.C:
		}
	}
}
func (h launchdService) enable(ctx context.Context, d serviceDefinition, s serviceState, changed bool) error {
	if s.exists && changed {
		if err := h.stop(ctx, d); err != nil {
			return err
		}
		s = serviceState{}
	}
	if s.running {
		return nil
	}
	if !s.exists {
		if _, err := h.run(ctx, "launchctl", "bootstrap", h.domain(), d.file); err != nil {
			return fmt.Errorf("could not bootstrap the login agent (check whether it is disabled): %w", err)
		}
		return nil
	}
	_, err := h.run(ctx, "launchctl", "kickstart", h.target(d))
	return err
}
func (h launchdService) rollback(ctx context.Context, d serviceDefinition, old string, previous serviceState, cause error) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	d.content = old
	if err := putServiceFile(d, true); err != nil {
		return errors.Join(cause, fmt.Errorf("restore previous LaunchAgent at %s: %w", d.file, err))
	}
	if !previous.exists {
		return fmt.Errorf("%w; restored the previous LaunchAgent", cause)
	}
	state, err := h.inspect(ctx, d)
	if err == nil && !state.exists {
		_, err = h.run(ctx, "launchctl", "bootstrap", h.domain(), d.file)
	}
	if err != nil {
		return errors.Join(cause, fmt.Errorf("previous definition restored but could not reload it: %w", err))
	}
	return fmt.Errorf("%w; restored the previous LaunchAgent and ensured it was loaded", cause)
}

func (h launchdService) disable(ctx context.Context, d serviceDefinition, s serviceState) error {
	if s.exists {
		if err := h.stop(ctx, d); err != nil {
			return err
		}
	}
	return removeServiceFile(d.file)
}
func (h launchdService) definition(d serviceDefinition) (serviceDefinition, serviceBackend) {
	d.file = filepath.Join(h.home, "Library", "LaunchAgents", d.label+".plist")
	path := ""
	if d.ghDir != "" {
		path = d.ghDir + ":/usr/bin:/bin:/usr/sbin:/sbin"
	}
	user := ""
	if d.role == "beeper-bridge" {
		user = h.user
	}
	d.content = launchdContent(d, path, user, filepath.Join(d.profile, "mgrd", d.label+".log"), "")
	return d, h
}

func launchdContent(d serviceDefinition, path, user, stderr, stdout string) string {
	var optional string
	if path != "" {
		optional += "<key>PATH</key><string>" + xmlText(path) + "</string>"
	}
	if user != "" {
		optional += "<key>USER</key><string>" + xmlText(user) + "</string>"
	}
	stdoutKey := ""
	if stdout != "" {
		stdoutKey = "  <key>StandardOutPath</key><string>" + xmlText(stdout) + "</string>\n"
	}
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>%s</string>
  <key>ProgramArguments</key><array><string>%s</string><string>%s</string></array>
  <key>EnvironmentVariables</key><dict><key>PI_CODING_AGENT_DIR</key><string>%s</string>%s</dict>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardErrorPath</key><string>%s</string>
%s</dict>
</plist>
`, d.label, xmlText(d.bin), d.command, xmlText(d.profile), optional, xmlText(stderr), stdoutKey)
}

type systemdService struct{ serviceHost }

func (h systemdService) call(ctx context.Context, args ...string) (string, error) {
	return h.run(ctx, "systemctl", append([]string{"--user"}, args...)...)
}
func (h systemdService) inspect(ctx context.Context, d serviceDefinition) (serviceState, error) {
	out, err := h.call(ctx, "show", d.label+".service", "--property=LoadState,FragmentPath,ActiveState,DropInPaths")
	if err != nil {
		return serviceState{}, fmt.Errorf("could not query systemd user manager; use a login session with a user bus, or run in the foreground: %w", err)
	}
	p := map[string]string{}
	for line := range strings.SplitSeq(out, "\n") {
		k, v, ok := strings.Cut(line, "=")
		if ok {
			p[k] = v
		}
	}
	if p["LoadState"] == "not-found" {
		return serviceState{}, nil
	}
	if p["LoadState"] != "loaded" || p["DropInPaths"] != "" || p["FragmentPath"] != d.file {
		return serviceState{}, fmt.Errorf("systemd definition differs: state %q, file %q (expected %q), drop-ins %q", p["LoadState"], p["FragmentPath"], d.file, p["DropInPaths"])
	}
	return serviceState{exists: true, running: p["ActiveState"] == "active"}, nil
}
func (h systemdService) owns(_ context.Context, d serviceDefinition, raw string) (bool, error) {
	if raw == d.content {
		return true, nil
	}
	if d.role == "github-bridge" {
		for line := range strings.SplitSeq(raw, "\n") {
			value, ok := strings.CutPrefix(line, `Environment="PATH=`)
			if !ok {
				continue
			}
			value, ok = strings.CutSuffix(value, `:/usr/local/bin:/usr/bin:/bin"`)
			if !ok {
				return false, nil
			}
			value, err := strconv.Unquote(`"` + value + `"`)
			value = strings.ReplaceAll(value, "%%", "%")
			if err != nil || !path.IsAbs(value) || strings.ContainsAny(value, ":\r\n\x00") {
				return false, nil
			}
			candidate := d
			candidate.ghDir = value
			candidate, _ = h.definition(candidate)
			return raw == candidate.content, nil
		}
	}
	if d.role != "daemon" {
		return false, nil
	}
	legacy := strings.Replace(d.content, "Description=mgrd daemon", "Description=mgrd manager event store", 1)
	legacy = strings.Replace(legacy, "RestartSec=5\n", "", 1)
	return raw == legacy, nil
}
func (h systemdService) enable(ctx context.Context, d serviceDefinition, s serviceState, changed bool) error {
	if _, err := h.call(ctx, "daemon-reload"); err != nil {
		return err
	}
	if _, err := h.call(ctx, "enable", "--now", d.label+".service"); err != nil {
		return err
	}
	if changed && s.running {
		_, err := h.call(ctx, "restart", d.label+".service")
		return err
	}
	return nil
}
func (h systemdService) disable(ctx context.Context, d serviceDefinition, s serviceState) error {
	if _, err := os.Stat(d.file); err == nil || s.exists {
		if _, err := h.call(ctx, "disable", "--now", d.label+".service"); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := removeServiceFile(d.file); err != nil {
		return err
	}
	_, err := h.call(ctx, "daemon-reload")
	return err
}
func unitQuote(s string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, `%`, `%%`, "\n", `\n`, "\r", `\r`).Replace(s) + `"`
}
func (h systemdService) definition(d serviceDefinition) (serviceDefinition, serviceBackend) {
	d.file = filepath.Join(h.config, "systemd", "user", d.label+".service")
	path := ""
	if d.ghDir != "" {
		path = "Environment=" + unitQuote("PATH="+d.ghDir+":/usr/local/bin:/usr/bin:/bin") + "\n"
	}
	d.content = fmt.Sprintf("[Unit]\nDescription=mgrd %s\n\n[Service]\nEnvironment=%s\n%sExecStart=%s %s\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n", d.role, unitQuote("PI_CODING_AGENT_DIR="+d.profile), path, unitQuote(strings.ReplaceAll(d.bin, "$", "$$")), d.command)
	return d, h
}
