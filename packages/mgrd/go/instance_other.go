//go:build !darwin && !linux

package main

import (
	"errors"
	"net"
	"os"
)

func listenInstance(profile, dir string) (net.Listener, *os.File, error) {
	return nil, nil, errors.New("supervised mgrd instances require macOS or Linux")
}
