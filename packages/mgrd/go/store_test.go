package main

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testStore(t *testing.T) *store {
	t.Helper()
	s, err := openStore(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}
func TestRefuseBeforeChangingJournal(t *testing.T) {
	for _, setup := range []string{"pragma user_version=3", "create table unknown(x)"} {
		path := filepath.Join(t.TempDir(), "state.db")
		db, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = db.Exec(setup); err != nil {
			t.Fatal(err)
		}
		if _, err = openStore(path); err == nil {
			t.Fatal("accepted unsupported schema")
		}
		var mode string
		if err = db.QueryRow("pragma journal_mode").Scan(&mode); err != nil || mode != "delete" {
			t.Fatalf("journal %q: %v", mode, err)
		}
		db.Close()
	}
}
func TestUpgradeSubscriptionResponsibility(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	v4 := strings.Replace(strings.Replace(schema, ",\n    responsibility TEXT NOT NULL DEFAULT ''", "", 1), "user_version = 5", "user_version = 4", 1)
	if _, err = old.Exec(v4 + `INSERT INTO subscription(name,rules,cursor,pi_worker_model) VALUES('release','[]',8,'test/model');`); err != nil {
		t.Fatal(err)
	}
	if err = old.Close(); err != nil {
		t.Fatal(err)
	}
	s, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	v, err := version(s.DB)
	if err != nil || v != 5 {
		t.Fatalf("version %d: %v", v, err)
	}
	rows, err := s.list()
	if err != nil || len(rows) != 1 || rows[0].Name != "release" || rows[0].Cursor != 8 || rows[0].Responsibility != "" {
		t.Fatalf("migrated subscriptions: %+v, %v", rows, err)
	}
	var model string
	if err = s.QueryRow(`SELECT pi_worker_model FROM subscription WHERE name='release'`).Scan(&model); err != nil || model != "test/model" {
		t.Fatalf("migrated worker model %q: %v", model, err)
	}
}

func TestAckRollsBackOnMetricFailure(t *testing.T) {
	s := testStore(t)
	_, err := s.Exec(`INSERT INTO events(event,received_at) VALUES('{"specversion":"1.0","id":"1","source":"test","type":"test"}',0);INSERT INTO subscription(name,rules,cursor) VALUES('one','[]',0);INSERT INTO classified VALUES('one',1,'low',0);CREATE TRIGGER reject BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT,'test'); END;`)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ack("one", 1, "turn", 1); err == nil {
		t.Fatal("expected failed transaction")
	}
	rows, err := s.list()
	if err != nil || len(rows) != 1 || rows[0].Cursor != 0 {
		t.Fatalf("%v: %v", rows, err)
	}
	if err := s.ack("one", 1, "", 0); err != nil {
		t.Fatal(err)
	}
}

func TestDrainOutstandingWrite(t *testing.T) {
	s := testStore(t)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, ln, s, nil) }()
	conn, err := s.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	result := make(chan error, 1)
	go func() {
		resp, err := http.Post("http://"+ln.Addr().String()+"/events", "application/cloudevents+json", strings.NewReader(`{"specversion":"1.0","id":"1","source":"test","type":"test"}`))
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode != 201 {
				err = errors.New(resp.Status)
			}
		}
		result <- err
	}()
	deadline := time.Now().Add(3 * time.Second)
	for s.Stats().WaitCount == 0 {
		if time.Now().After(deadline) {
			t.Fatal("request did not reach the store")
		}
		time.Sleep(5 * time.Millisecond)
	}
	stop()
	conn.Close()
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var n int
	if err = s.QueryRow(`SELECT count(*) FROM events`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("events=%d: %v", n, err)
	}
}
