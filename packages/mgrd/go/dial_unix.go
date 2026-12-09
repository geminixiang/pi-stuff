//go:build !windows

package main

import (
	"context"
	"net"
)

func dialIPC(ctx context.Context, path, _ string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, "unix", path)
}
