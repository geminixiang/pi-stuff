//go:build darwin || linux

package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
)

func socketPath(profile string) string {
	return filepath.Join("/tmp", fmt.Sprintf("mgrd-%d", os.Geteuid()), serviceName(profile)+".sock")
}

func privateDir(path string) (*os.File, error) {
	if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err == nil {
		if info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
			err = fmt.Errorf("not owner of %s", path)
		} else {
			err = file.Chmod(0700)
		}
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func listenInstance(profile, dir string) (net.Listener, *os.File, error) {
	lease, err := privateDir(dir)
	if err != nil {
		return nil, nil, err
	}
	if err = syscall.Flock(int(lease.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lease.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, nil, errors.New("instance already running or draining")
		}
		return nil, nil, err
	}
	ln, err := socket(socketPath(profile))
	if err != nil {
		lease.Close()
		return nil, nil, err
	}
	return ln, lease, nil
}

func socket(path string) (net.Listener, error) {
	parent, err := privateDir(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	info, err := os.Lstat(path)
	switch {
	case err == nil:
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("not a socket: %s", path)
		}
		if err = os.Remove(path); err != nil {
			return nil, err
		}
	case !errors.Is(err, os.ErrNotExist):
		return nil, err
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}
