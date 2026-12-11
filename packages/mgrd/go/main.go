package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

func instanceDir(create bool) (string, error) {
	return resolveProfile(os.Getenv("PI_CODING_AGENT_DIR"), create)
}

func resolveProfile(dir string, create bool) (string, error) {
	dir = filepath.ToSlash(dir)
	if dir == "" {
		dir = "~/.pi/agent"
	}
	if dir == "~" || strings.HasPrefix(dir, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(home, strings.TrimPrefix(strings.TrimPrefix(dir, "~"), "/"))
	} else if strings.HasPrefix(strings.ToLower(dir), "file:") {
		if !strings.HasPrefix(dir, "file://") {
			return "", errors.New("invalid local file URL for agent directory")
		}
		u, err := url.Parse(dir)
		if err != nil {
			return "", err
		}
		path := u.Path
		if runtime.GOOS == "windows" && len(path) >= 4 && path[0] == '/' && path[2:4] == ":/" {
			path = path[1:]
		}
		if u.RawQuery != "" || u.Fragment != "" || strings.HasPrefix(path, "//") || (runtime.GOOS == "windows" && strings.Contains(strings.ToLower(u.EscapedPath()), "%5c")) || u.User != nil || (u.Host != "" && !strings.EqualFold(u.Host, "localhost")) || !filepath.IsAbs(path) || strings.Contains(strings.ToLower(u.EscapedPath()), "%2f") {
			return "", errors.New("invalid local file URL for agent directory")
		}
		dir = path
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if create {
		if err = os.MkdirAll(abs, 0700); err != nil {
			return "", err
		}
	}
	return canonicalProfile(abs)
}
func serviceName(dir string) string {
	sum := sha256.Sum256([]byte(dir))
	return fmt.Sprintf("mgrd-%x", sum[:16])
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
				log.Print("installed executable changed; stopping for restart")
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

func get(target string) error {
	if !strings.HasPrefix(target, "/") || strings.HasPrefix(target, "//") {
		return errors.New("expected a local HTTP path starting with /")
	}
	profile, err := instanceDir(false)
	if err != nil {
		return err
	}
	client := ingressClient(socketPath(serviceName(profile)), filepath.Join(profile, "mgrd"))
	defer client.CloseIdleConnections()
	res, err := client.Get("http://mgrd" + target)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("mgrd GET %s: %s", target, res.Status)
	}
	_, err = io.Copy(os.Stdout, res.Body)
	return err
}

const mgrdUsage = `Usage: mgrd COMMAND

  serve                 Start the profile event service.
  get PATH              Read a resource from the running service.
  service               Manage profile login services.
  service-name          Print the profile service name.
  beeper-bridge         Forward Beeper messages.
  github-bridge         Forward GitHub notifications.
  mail-bridge           Forward new INBOX mail.
  help                  Show this help.
`

const mailUsage = `Usage: mgrd mail-bridge [COMMAND]

Without a command, start forwarding new INBOX mail.

  list                                  List configured accounts and last reported status.
  add [LABEL [ADDRESS [HOST:PORT [ALIAS ...]]]]
                                        Add an account or update its app password.
  remove LABEL                          Remove an account and its local credentials.
  help                                  Show this help.
`

var errMgrdUsage = errors.New(mgrdUsage)

func helpArg(arg string) bool {
	return arg == "help" || arg == "-h" || arg == "--help"
}

func run(args []string) error {
	if len(args) == 0 || len(args) == 1 && helpArg(args[0]) {
		fmt.Print(mgrdUsage)
		return nil
	}
	if args[0] == "service" {
		return runService(args[1:])
	}
	if len(args) >= 2 && args[0] == "mail-bridge" {
		if len(args) == 2 && helpArg(args[1]) {
			fmt.Print(mailUsage)
			return nil
		}
		return configureMail(args[1:])
	}
	if len(args) == 2 && args[0] == "get" {
		return get(args[1])
	}
	started := time.Now().UTC()
	contract := len(args) == 2 && args[0] == "contract"
	label := len(args) == 1 && args[0] == "service-name"
	if label {
		dir, err := instanceDir(true)
		if err != nil {
			return err
		}
		fmt.Println(serviceName(dir))
		return nil
	}
	isBridge := len(args) == 1 && (args[0] == "beeper-bridge" || args[0] == "github-bridge" || args[0] == "mail-bridge")
	if !(len(args) == 1 && args[0] == "serve") && !contract && !isBridge {
		return errMgrdUsage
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
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go watch(ctx, installed, sum, 10*time.Second, cancel)
	if isBridge {
		return runBridge(ctx, args[0])
	}
	var dir string
	var listener net.Listener
	if contract {
		dir, err = filepath.Abs(args[1])
		if err != nil {
			return err
		}
		if err = os.MkdirAll(dir, 0700); err != nil {
			return err
		}
		listener, err = net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return err
		}
	} else {
		dir, err = instanceDir(true)
		if err != nil {
			return err
		}
		profile := dir
		dir = filepath.Join(profile, "mgrd")
		var lease *os.File
		path := socketPath(serviceName(profile))
		listener, lease, err = listenInstance(path, dir)
		if err != nil {
			return err
		}
		defer lease.Close()
	}
	defer listener.Close()
	s, err := openStore(filepath.Join(dir, "state.db"))
	if err != nil {
		return err
	}
	defer s.Close()
	if contract {
		fmt.Printf("http://%s\n", listener.Addr())
	}
	return serve(ctx, listener, s, object{"code": sum, "started": started.Format(time.RFC3339Nano)})
}

func main() {
	args := os.Args[1:]
	if err := run(args); err != nil {
		if errors.Is(err, errMgrdUsage) || len(args) > 0 && args[0] == "service" || len(args) >= 2 && args[0] == "mail-bridge" {
			fmt.Fprintln(os.Stderr, strings.TrimRight(err.Error(), "\n"))
			os.Exit(1)
		}
		log.Fatal(err)
	}
}
