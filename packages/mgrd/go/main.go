package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

func instanceDir() (string, error) {
	dir, set := os.LookupEnv("PI_CODING_AGENT_DIR")
	if !set {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(home, ".pi", "agent")
	}
	if dir == "" {
		return "", errors.New("empty PI_CODING_AGENT_DIR")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if err = os.MkdirAll(abs, 0700); err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(abs)
}
func serviceName(dir string) string {
	sum := sha256.Sum256([]byte(dir))
	return fmt.Sprintf("mgrd-%x", sum[:16])
}

func socket(s *store, path string) (net.Listener, error) {
	var listener net.Listener
	err := transaction(s.DB, func(tx *sql.Tx) error {
		var err error
		listener, err = net.Listen("unix", path)
		if !errors.Is(err, syscall.EADDRINUSE) {
			return err
		}
		st, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if st.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("not a socket: %s", path)
		}
		conn, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			conn.Close()
			return errors.New("instance already listening")
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			return err
		}
		if err = os.Remove(path); err != nil {
			return err
		}
		listener, err = net.Listen("unix", path)
		return err
	})
	if err != nil && listener != nil {
		listener.Close()
	}
	return listener, err
}

func digest(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}
func watch(ctx context.Context, path, original string, interval time.Duration, stop context.CancelFunc) {
	timer := time.NewTicker(interval)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			sum, err := digest(path)
			if err != nil {
				log.Printf("cannot check installed executable: %v", err)
				continue
			}
			if sum != original {
				stop()
				return
			}
		}
	}
}

func serve(ctx context.Context, listener net.Listener, s *store, identity object) error {
	srv := &http.Server{Handler: api{s, identity, ctx.Done()}, ReadTimeout: 30 * time.Second}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(listener) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return srv.Shutdown(context.Background())
	}
}

func run(args []string) error {
	started := time.Now().UTC()
	contract := len(args) == 2 && args[0] == "contract"
	label := len(args) == 1 && args[0] == "service-name"
	if len(args) != 0 && !contract && !label {
		return errors.New("usage: mgrd [service-name | contract STATE_DIR]")
	}
	var dir string
	var err error
	if contract {
		dir, err = filepath.Abs(args[1])
	} else {
		dir, err = instanceDir()
		if err == nil && label {
			fmt.Println(serviceName(dir))
			return nil
		}
		dir = filepath.Join(dir, "mgrd")
	}
	if err != nil {
		return err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	installed, err := exec.LookPath(os.Args[0])
	if err != nil {
		return err
	}
	installed, err = filepath.Abs(installed)
	if err != nil {
		return err
	}
	running, err := os.Executable()
	if err != nil {
		return err
	}
	sum, err := digest(running)
	if err != nil {
		return err
	}
	s, err := openStore(filepath.Join(dir, "state.db"))
	if err != nil {
		return err
	}
	defer s.Close()
	var listener net.Listener
	if contract {
		listener, err = net.Listen("tcp4", "127.0.0.1:0")
	} else {
		listener, err = socket(s, filepath.Join(dir, "http.sock"))
	}
	if err != nil {
		return err
	}
	defer listener.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go watch(ctx, installed, sum, 10*time.Second, cancel)
	if contract {
		fmt.Printf("http://%s\n", listener.Addr())
	}
	return serve(ctx, listener, s, object{"code": sum, "started": started.Format(time.RFC3339Nano)})
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
