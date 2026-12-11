//go:build darwin || linux

package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

func TestMailExecutableReplacement(t *testing.T) {
	if os.Args[len(os.Args)-1] == "mail-bridge" {
		profile, err := instanceDir(false)
		if err != nil {
			t.Fatal(err)
		}
		der, err := os.ReadFile(filepath.Join(profile, "ca.der"))
		if err != nil {
			t.Fatal(err)
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			t.Fatal(err)
		}
		roots := x509.NewCertPool()
		roots.AddCert(cert)
		x509.SetFallbackRoots(roots)
		keyring.MockInit()
		b := bridge{source: "mail", dir: filepath.Join(profile, "mgrd")}
		for _, label := range []string{"idle", "poll", "pending"} {
			a, err := readMailAccount(b, label)
			if err != nil {
				t.Fatal(err)
			}
			if err := keyring.Set(serviceName(profile)+".mail-bridge", a.Registration, "fixture"); err != nil {
				t.Fatal(err)
			}
		}
		if err := run([]string{"mail-bridge"}); err != nil {
			t.Fatal(err)
		}
		return
	}
	root := t.TempDir()
	profile, err := resolveProfile(root, true)
	if err != nil {
		t.Fatal(err)
	}
	b := bridge{source: "mail", dir: filepath.Join(profile, "mgrd")}
	listener, lease, err := listenInstance(socketPath(serviceName(profile)), b.dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	ingress := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var e object
		if err := json.NewDecoder(r.Body).Decode(&e); err != nil || e["type"] != "com.mail.bridge.connected" {
			t.Errorf("unexpected event %v: %v", e, err)
		}
		w.WriteHeader(http.StatusCreated)
	})}
	go ingress.Serve(listener)
	defer ingress.Close()
	server := httptest.NewTLSServer(nil)
	server.Close()
	if err := os.WriteFile(filepath.Join(profile, "ca.der"), server.Certificate().Raw, 0600); err != nil {
		t.Fatal(err)
	}
	ready := make(chan error, 3)
	var checkpoint string
	for _, label := range []string{"idle", "poll", "pending"} {
		ln, err := tls.Listen("tcp4", "127.0.0.1:0", server.TLS)
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		a := mailAccount{Label: label, Address: label + "@example.invalid", Server: ln.Addr().String(), Registration: rand.Text()}
		data, err := json.Marshal(a)
		if err != nil {
			t.Fatal(err)
		}
		if err = b.write("account-"+label, string(data)); err != nil {
			t.Fatal(err)
		}
		caps := "IMAP4rev1 IDLE"
		if label == "poll" {
			caps = "IMAP4rev1"
		}
		steps := []mailWireStep{{fmt.Sprintf(`LOGIN "%s" "fixture"`, a.Address), "{tag} OK [CAPABILITY " + caps + "] login\r\n"}, {"CAPABILITY", "* CAPABILITY " + caps + "\r\n{tag} OK caps\r\n"}, examineMail(7, 11)}
		switch label {
		case "idle":
			steps = append(steps, mailWireStep{"IDLE", "+ idling\r\n"})
		case "pending":
			checkpoint = "checkpoint-" + a.Registration
			if err := b.write(checkpoint, `{"Validity":7,"UID":9}`); err != nil {
				t.Fatal(err)
			}
			steps = append(steps, searchMail(10, 10, "10"), mailWireStep{fetchMail(10)[0].command, ""})
		}
		go func() {
			conn, err := ln.Accept()
			if err != nil {
				ready <- err
				return
			}
			defer conn.Close()
			ready <- serveMailSteps(conn, steps)
			io.Copy(io.Discard, conn)
		}()
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	installed := filepath.Join(profile, "installed")
	if err = os.Symlink(exe, installed); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, installed, "-test.run=^TestMailExecutableReplacement$", "--", "mail-bridge")
	cmd.Env = append(os.Environ(), "PI_CODING_AGENT_DIR="+profile, "GODEBUG=x509usefallbackroots=1")
	var log strings.Builder
	cmd.Stdout = &log
	cmd.Stderr = &log
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait(); close(done) }()
	defer func() { cancel(); <-done }()
	for range 3 {
		select {
		case err := <-ready:
			if err != nil {
				t.Fatal(err)
			}
		case err := <-done:
			t.Fatalf("exited before update: %v: %s", err, log.String())
		case <-ctx.Done():
			t.Fatal("mail sessions did not reach IDLE, poll and FETCH")
		}
	}
	next := installed + ".next"
	if err = os.WriteFile(next, []byte("replacement"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(next, installed); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil || !strings.Contains(log.String(), "installed executable changed") {
		t.Fatalf("expected clean replacement exit: %v: %s", err, log.String())
	}
	if raw, err := b.read(checkpoint); err != nil || raw != `{"Validity":7,"UID":9}` {
		t.Fatalf("checkpoint after interrupted FETCH: %q, %v", raw, err)
	}
}
