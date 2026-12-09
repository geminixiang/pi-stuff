package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func listenInstance(path, dir string) (net.Listener, *os.File, error) {
	sid, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, nil, err
	}
	if err := privateState(dir, sid.User.Sid); err != nil {
		return nil, nil, err
	}
	lock := filepath.Join(dir, "instance.lock")
	name, err := windows.UTF16PtrFromString(lock)
	if err != nil {
		return nil, nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_ALWAYS, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		return nil, nil, errors.New("instance already running or draining")
	}
	if err != nil {
		return nil, nil, &os.PathError{Op: "lock", Path: lock, Err: err}
	}
	lease := os.NewFile(uintptr(h), lock)
	ln, err := listenPipe(path, dir, sid.User.Sid)
	if err != nil {
		lease.Close()
		return nil, nil, err
	}
	return ln, lease, nil
}

func listenPipe(base, dir string, sid *windows.SID) (net.Listener, error) {
	bundle, err := newPipeCredential()
	if err != nil {
		return nil, err
	}
	pair, err := tls.X509KeyPair(bundle, bundle)
	if err != nil {
		return nil, err
	}
	ln, err := winio.ListenPipe(pipeName(base, bundle), &winio.PipeConfig{SecurityDescriptor: "D:P(A;;GA;;;" + sid.String() + ")"})
	if err != nil {
		return nil, err
	}
	if err = publishCredential(dir, bundle); err != nil {
		ln.Close()
		return nil, err
	}
	return tls.NewListener(ln, &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS13}), nil
}
func pipeName(base string, bundle []byte) string {
	sum := sha256.Sum256(bundle)
	return fmt.Sprintf("%s-%x", base, sum[:16])
}
func dialIPC(ctx context.Context, base, dir string) (net.Conn, error) {
	bundle, err := os.ReadFile(filepath.Join(dir, "pipe.pem"))
	if err != nil {
		return nil, fmt.Errorf("pipe credential unavailable: %w", os.ErrNotExist)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(bundle) {
		return nil, errors.New("invalid pipe credential")
	}
	raw, err := winio.DialPipeContext(ctx, pipeName(base, bundle))
	if err != nil {
		return nil, err
	}
	c := tls.Client(raw, &tls.Config{RootCAs: pool, ServerName: "mgrd.localhost", MinVersion: tls.VersionTLS13})
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err = c.HandshakeContext(ctx); err != nil {
		raw.Close()
		return nil, err
	}
	return c, nil
}
