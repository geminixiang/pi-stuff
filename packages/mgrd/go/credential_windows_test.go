package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestPublishCredentialWhileReaderHoldsPreviousFile(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "pipe.pem")
	if err := publishCredential(dir, []byte("previous")); err != nil {
		t.Fatal(err)
	}
	reader, err := os.Open(target)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	done := make(chan struct{})
	var publishErr error
	go func() {
		publishErr = publishCredential(dir, []byte("replacement"))
		close(done)
	}()
	defer func() {
		reader.Close()
		<-done
	}()

	deadline := time.Now().Add(time.Second)
	for {
		staged, err := filepath.Glob(filepath.Join(dir, ".pipe-*"))
		if err != nil {
			t.Fatal(err)
		}
		if len(staged) == 1 {
			break
		}
		select {
		case <-done:
			t.Fatalf("publication ended while the previous file was held: %v", publishErr)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("replacement was not staged")
		}
		time.Sleep(10 * time.Millisecond)
	}
	select {
	case <-done:
		t.Fatalf("publication ended while the previous file was held: %v", publishErr)
	case <-time.After(150 * time.Millisecond):
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	<-done
	if publishErr != nil {
		t.Fatal(publishErr)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "replacement" {
		t.Fatalf("published credential = %q, %v", data, err)
	}
}
