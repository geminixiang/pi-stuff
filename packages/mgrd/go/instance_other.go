//go:build !darwin && !linux && !windows

package main

import (
	"errors"
	"net"
	"os"
)

func listenInstance(profile, dir string) (net.Listener, *os.File, error) {
	return nil, nil, errors.New("supervised mgrd instances require macOS, Linux or Windows")
}
