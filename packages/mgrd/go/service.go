package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const serviceUsage = `Usage: mgrd service enable|disable <daemon|github-bridge|beeper-bridge|mail-bridge>

  enable    Install or update the login service, start it, and check its health.
  disable   Stop and remove the login service without deleting profile data.`

var errServiceUsage = errors.New(serviceUsage)

type serviceHost struct {
	platform, home, config, user, uid string
	run                               func(context.Context, string, ...string) (string, error)
}

type serviceDefinition struct {
	role, label, profile, bin, command, ghDir, file, content string
}

type serviceState struct {
	exists, running, active bool
	definition              string
}

type serviceBackend interface {
	inspect(context.Context, serviceDefinition) (serviceState, error)
	owns(context.Context, serviceDefinition, string) (bool, error)
	enable(context.Context, serviceDefinition, serviceState, bool) error
	disable(context.Context, serviceDefinition, serviceState) error
}

func runService(args []string) error {
	if len(args) == 0 || len(args) == 1 && helpArg(args[0]) {
		fmt.Println(serviceUsage)
		return nil
	}
	if len(args) != 2 || args[0] != "enable" && args[0] != "disable" || !validService(args[1]) {
		return errServiceUsage
	}
	role := args[1]
	if role == "beeper-bridge" && runtime.GOOS != "darwin" {
		return errors.New("Beeper bridge requires macOS and a signed-in Beeper Desktop account")
	}
	profile, err := instanceDir(true)
	if err != nil {
		return err
	}
	state := filepath.Join(profile, "mgrd")
	bin := filepath.Join(state, "bin", "mgrd")
	if runtime.GOOS == "windows" {
		bin += ".exe"
	}
	if args[0] == "enable" {
		if role == "mail-bridge" {
			accounts, err := readMailAccounts(bridge{source: "mail", dir: state})
			if err != nil {
				return err
			}
			if len(accounts) == 0 {
				return errors.New("No mail accounts configured. Run mgrd mail-bridge add first.")
			}
		}
		if _, err := os.Stat(bin); err != nil {
			return errors.New("Install the mgrd executable in the selected profile before enabling a service.")
		}
	}
	current, err := user.Current()
	if err != nil {
		return err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	host := serviceHost{platform: runtime.GOOS, home: home, user: current.Username, uid: current.Uid, config: os.Getenv("XDG_CONFIG_HOME"), run: serviceExec}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Second)
	defer cancel()
	ghDir := ""
	if args[0] == "enable" && role == "github-bridge" {
		gh, err := exec.LookPath("gh")
		if err != nil {
			return errors.New("Install gh and run gh auth login --hostname github.com before enabling the GitHub bridge.")
		}
		if _, err := host.run(ctx, gh, "auth", "status", "--hostname", "github.com"); err != nil {
			return errors.New("Sign in first with gh auth login --hostname github.com and confirm gh auth status succeeds for this user.")
		}
		ghDir = filepath.Dir(gh)
	}
	if args[0] == "enable" && role == "beeper-bridge" {
		if _, err := beeperToken(ctx); err != nil {
			return errors.New("Open Beeper Desktop and make its local API credential available in your login Keychain before enabling the bridge.")
		}
	}
	d := serviceDefinition{role: role, label: serviceName(profile), profile: profile, bin: bin, command: "serve", ghDir: ghDir}
	if role != "daemon" {
		d.label += "." + role
		d.command = role
	}
	return manageService(ctx, host, d, args[0] == "enable")
}

func defineService(h serviceHost, d *serviceDefinition) (serviceBackend, error) {
	var backend serviceBackend
	switch h.platform {
	case "darwin":
		*d, backend = launchdService{h}.definition(*d)
	case "linux":
		if !filepath.IsAbs(h.config) {
			h.config = filepath.Join(h.home, ".config")
		}
		*d, backend = systemdService{h}.definition(*d)
	case "windows":
		*d, backend = taskService{h}.definition(*d)
	default:
		return nil, fmt.Errorf("service management is not supported on %s", h.platform)
	}
	return backend, nil
}

func absoluteSearchPath(value string) bool {
	for entry := range strings.SplitSeq(value, ":") {
		if !path.IsAbs(entry) || strings.ContainsAny(entry, "\r\n\x00") {
			return false
		}
	}
	return true
}

func validService(role string) bool {
	switch role {
	case "daemon", "github-bridge", "beeper-bridge", "mail-bridge":
		return true
	}
	return false
}

func serviceExec(ctx context.Context, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	result := strings.TrimSpace(string(out))
	if err != nil {
		return result, fmt.Errorf("%s: %w: %s", name, err, result)
	}
	return result, nil
}

func manageService(ctx context.Context, h serviceHost, d serviceDefinition, enable bool) error {
	lock, err := lockService(ctx, filepath.Join(d.profile, "mgrd", d.label+".service-lock"))
	if err != nil {
		return err
	}
	defer lock.Close()
	backend, err := defineService(h, &d)
	if err != nil {
		return err
	}
	s, err := backend.inspect(ctx, d)
	if err != nil {
		return err
	}
	info, err := os.Lstat(d.file)
	hasFile := err == nil
	var old []byte
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if hasFile {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("refusing to replace or remove non-regular service definition %s", d.file)
		}
		old, err = os.ReadFile(d.file)
		if err != nil {
			return err
		}
		if launch, ok := backend.(launchdService); ok {
			d, err = launch.adopt(ctx, d, string(old))
			if err != nil {
				return fmt.Errorf("refusing to change %s: %w", d.file, err)
			}
		} else {
			ok, err := backend.owns(ctx, d, string(old))
			if err != nil {
				return err
			}
			if !ok {
				return fmt.Errorf("refusing to change %s: existing file does not match the managed profile, command or service settings", d.file)
			}
		}
	}
	if s.exists && s.definition == "" && !hasFile {
		return fmt.Errorf("refusing to change loaded service %s: no owned definition at %s", d.label, d.file)
	}
	if s.definition != "" {
		ok, err := backend.owns(ctx, d, s.definition)
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("refusing to change loaded service %s: its definition differs from the managed profile or command at %s", d.label, d.file)
		}
	}
	if !enable {
		if err := backend.disable(ctx, d, s); err != nil {
			return err
		}
		if d.role == "daemon" {
			fmt.Println("Bridge services are separate; disable them individually if they are still running.")
		}
		fmt.Printf("Disabled %s. Profile data was kept.\n", d.label)
		return nil
	}
	changed := !hasFile || string(old) != d.content
	var after int64
	remote := bridge{dir: filepath.Join(d.profile, "mgrd"), client: ingressClient(socketPath(serviceName(d.profile)), filepath.Join(d.profile, "mgrd"))}
	defer remote.client.CloseIdleConnections()
	if d.role != "daemon" {
		if err := serviceDaemonOK(ctx, remote); err != nil {
			return errors.New("Start mgrd first with mgrd service enable daemon.")
		}
		after, err = bridgeServiceSequence(ctx, remote.dir)
		if err != nil {
			return fmt.Errorf("read bridge health baseline: %w", err)
		}
	}
	if changed {
		if err := putServiceFile(d, hasFile); err != nil {
			return err
		}
	}
	if err := backend.enable(ctx, d, s, changed); err != nil {
		if launch, ok := backend.(launchdService); ok && changed && hasFile {
			return launch.rollback(ctx, d, string(old), s, err)
		}
		return err
	}
	healthy, err := waitService(ctx, backend, d, remote, after, 25*time.Second)
	if err != nil {
		return err
	}
	if healthy {
		fmt.Printf("Enabled %s. Health check passed.\n", d.label)
	} else {
		fmt.Printf("Enabled %s. Waiting for a connected event from this enable attempt.\n", d.label)
	}
	return nil
}

func serviceDaemonOK(ctx context.Context, b bridge) error {
	req, err := http.NewRequestWithContext(ctx, "GET", "http://mgrd/", nil)
	if err != nil {
		return err
	}
	res, err := b.client.Do(req)
	if err != nil {
		return err
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("mgrd get / returned HTTP %d", res.StatusCode)
	}
	return nil
}

func bridgeHealthDB(dir string) (*sql.DB, error) {
	path := filepath.Join(dir, "state.db")
	uriPath := filepath.ToSlash(path)
	if vol := filepath.VolumeName(path); len(vol) == 2 && strings.HasSuffix(vol, ":") {
		uriPath = "/" + uriPath
	}
	u := url.URL{Scheme: "file", Path: uriPath, RawQuery: "mode=ro&_pragma=busy_timeout(1000)"}
	return sql.Open("sqlite", u.String())
}

func bridgeServiceSequence(ctx context.Context, dir string) (int64, error) {
	db, err := bridgeHealthDB(dir)
	if err != nil {
		return 0, err
	}
	defer db.Close()
	var seq int64
	err = db.QueryRowContext(ctx, "SELECT coalesce(max(seq),0) FROM events").Scan(&seq)
	return seq, err
}

func bridgeServiceHealthy(ctx context.Context, dir, source string, after int64) (bool, error) {
	db, err := bridgeHealthDB(dir)
	if err != nil {
		return false, err
	}
	defer db.Close()
	var healthy bool
	err = db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM events c WHERE c.source=? AND c.seq>? AND c.event ->> '$.type'=? AND NOT EXISTS (SELECT 1 FROM events f WHERE f.source=c.source AND f.seq>c.seq AND f.event ->> '$.type'=? AND (f.event ->> '$.account') IS (c.event ->> '$.account')))`, source, after, "com."+source+".bridge.connected", "com."+source+".bridge.failed").Scan(&healthy)
	return healthy, err
}

func waitService(parent context.Context, backend serviceBackend, d serviceDefinition, b bridge, after int64, limit time.Duration) (bool, error) {
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	var last error
	var pending bool
	for {
		s, err := backend.inspect(ctx, d)
		if ctx.Err() != nil {
			break
		}
		pending = false
		last = err
		if err == nil {
			switch {
			case !s.running:
				last = errors.New("service manager does not report a running process")
			case d.role == "daemon":
				last = serviceDaemonOK(ctx, b)
			default:
				healthy, err := bridgeServiceHealthy(ctx, b.dir, strings.TrimSuffix(d.role, "-bridge"), after)
				if ctx.Err() != nil && parent.Err() == nil {
					return false, nil
				}
				last = err
				pending = err == nil && !healthy
			}
			if last == nil && !pending {
				return true, nil
			}
		}
		select {
		case <-ctx.Done():
		case <-tick.C:
			continue
		}
		break
	}
	if parent.Err() != nil {
		return false, parent.Err()
	}
	if d.role != "daemon" && (pending || last == nil) {
		return false, nil
	}
	if last == nil {
		last = ctx.Err()
	}
	return false, fmt.Errorf("%s did not become healthy: %w", d.label, last)
}

func lockService(ctx context.Context, path string) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		locked, err := tryServiceLock(f)
		if err != nil {
			f.Close()
			return nil, err
		}
		if locked {
			return f, nil
		}
		select {
		case <-ctx.Done():
			f.Close()
			return nil, fmt.Errorf("waiting for another service operation: %w", ctx.Err())
		case <-tick.C:
		}
	}
}

func putServiceFile(d serviceDefinition, replacing bool) error {
	if err := os.MkdirAll(filepath.Dir(d.file), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(d.file), ".mgrd-service-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, writeErr := f.WriteString(d.content)
	closeErr := f.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	if replacing {
		return os.Rename(f.Name(), d.file)
	}
	return os.Link(f.Name(), d.file)
}

func removeServiceFile(path string) error {
	err := os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
