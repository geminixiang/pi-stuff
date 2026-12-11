package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func socketPath(label string) string {
	if runtime.GOOS == "windows" {
		return `\\.\pipe\` + label
	}
	return filepath.Join("/tmp", fmt.Sprintf("mgrd-%d", os.Geteuid()), label+".sock")
}
func ingressClient(path, dir string) *http.Client {
	return &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return dialIPC(ctx, path, dir) }}}
}

type bridge struct {
	source, dir string
	client      *http.Client
}

func iso(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
func (b bridge) read(key string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(b.dir, b.source+"-bridge-"+key))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	return strings.TrimSpace(string(raw)), err
}

type bridgePollInterval struct {
	warned bool
}

func (p *bridgePollInterval) read(b bridge, fallback time.Duration, announce func(string) error) time.Duration {
	path := filepath.Join(b.dir, b.source+"-bridge-poll-interval")
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		p.warned = false
		return fallback
	}
	if err == nil {
		interval, parseErr := time.ParseDuration(strings.TrimSpace(string(raw)))
		if parseErr == nil && interval > 0 {
			p.warned = false
			return interval
		}
		err = errors.New("expected a positive duration such as 5m")
	}
	if !p.warned {
		var detail string
		if raw != nil {
			value := strings.TrimSpace(string(raw))
			if len(value) > 128 {
				value = value[:128] + "…"
			}
			detail = fmt.Sprintf("invalid value %q", value)
		} else {
			detail = err.Error()
		}
		note := fmt.Sprintf("Poll interval file %s: %s; using default %s.", path, detail, fallback)
		if err := announce(note); err != nil {
			log.Printf("%s Could not announce: %v", note, err)
		} else {
			p.warned = true
		}
	}
	return fallback
}

func (b bridge) write(key, value string) error {
	if err := os.MkdirAll(b.dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(b.dir, ".bridge-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString(value)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), filepath.Join(b.dir, b.source+"-bridge-"+key))
}
func (b bridge) post(ctx context.Context, e object) error {
	return b.postEvent(ctx, e, false)
}

func (b bridge) postEvent(ctx context.Context, e object, strict bool) error {
	e["source"] = b.source
	e["specversion"] = "1.0"
	raw, err := json.Marshal(e)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", "http://mgrd/events", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/cloudevents+json")
	res, err := b.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	switch res.StatusCode {
	case 200, 201:
		return nil
	case 400:
		if strict {
			return errors.New("mgrd rejected event (HTTP 400); checkpoint not advanced")
		}
		log.Printf("mgrd rejected %v: %s", e["id"], body)
		return nil
	default:
		if strict {
			return fmt.Errorf("mgrd answered HTTP %d", res.StatusCode)
		}
		return fmt.Errorf("mgrd answered %d: %s", res.StatusCode, body)
	}
}
func (b bridge) connected(ctx context.Context, note string) error {
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	if err := b.post(ctx, object{"id": "state:connected:" + stamp, "type": "com." + b.source + ".bridge.connected", "time": stamp, "data": object{"note": note}}); err != nil {
		return err
	}
	return b.write("connected", stamp)
}
func (b bridge) failed(reason error) error {
	id, err := b.read("connected")
	if err != nil {
		return err
	}
	if id == "" {
		id = "never"
	}
	what := "messages"
	if b.source == "github" {
		what = "notifications"
	}
	return b.post(context.Background(), object{"id": "state:failed:" + id, "type": "com." + b.source + ".bridge.failed", "time": iso(time.Now()), "data": object{"reason": reason.Error(), "note": "The bridge restarts automatically; " + what + " are not collected until a connected event follows."}})
}
func runBridge(ctx context.Context, name string) error {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && !(runtime.GOOS == "windows" && name != "beeper-bridge") {
		return errors.New("bridge not supported on this platform")
	}
	profile, err := instanceDir(true)
	if err != nil {
		return err
	}
	path := socketPath(serviceName(profile))
	dir := filepath.Join(profile, "mgrd")
	b := bridge{strings.TrimSuffix(name, "-bridge"), dir, ingressClient(path, dir)}
	defer b.client.CloseIdleConnections()
	if b.source == "mail" {
		return runMail(ctx, b, serviceName(profile))
	}
	if b.source == "beeper" {
		err = runBeeper(ctx, b)
	} else {
		err = runGitHub(ctx, b)
	}
	if ctx.Err() != nil {
		return nil
	}
	if err != nil {
		if reportErr := b.failed(err); reportErr != nil {
			log.Printf("reporting failure: %v", reportErr)
		}
	}
	return err
}
func str(v any) string { s, _ := v.(string); return s }
func obj(v any) object { o, _ := v.(object); return o }
func copyString(dst object, key string, src object, field string) {
	if v, ok := src[field].(string); ok {
		dst[key] = v
	}
}
