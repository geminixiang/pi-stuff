//go:build !darwin

package main

import "path/filepath"

func canonicalProfile(path string) (string, error) { return filepath.EvalSymlinks(path) }
