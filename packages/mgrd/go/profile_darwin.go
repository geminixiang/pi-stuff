package main

import (
	"bytes"
	"os"
	"syscall"
	"unsafe"
)

func canonicalProfile(path string) (string, error) {
	dir, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return "", err
	}
	defer dir.Close()
	const maxPathLen = 1024
	var buf [maxPathLen]byte
	_, _, errno := syscall.Syscall(syscall.SYS_FCNTL, dir.Fd(), syscall.F_GETPATH, uintptr(unsafe.Pointer(&buf[0])))
	if errno != 0 {
		return "", &os.PathError{Op: "fcntl F_GETPATH", Path: path, Err: errno}
	}
	n := bytes.IndexByte(buf[:], 0)
	if n < 0 {
		return "", syscall.ENAMETOOLONG
	}
	return string(buf[:n]), nil
}
