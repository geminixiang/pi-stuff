package main

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func listenInstance(path, dir string) (net.Listener, *os.File, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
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
	ln, err := listenPipe(path)
	if err != nil {
		lease.Close()
		return nil, nil, err
	}
	return ln, lease, nil
}

func listenPipe(path string) (net.Listener, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return winio.ListenPipe(path, &winio.PipeConfig{SecurityDescriptor: "D:P(A;;GA;;;" + user.User.Sid.String() + ")"})
}
func dialIPC(ctx context.Context, path string) (net.Conn, error) {
	return winio.DialPipeContext(ctx, path)
}
