package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"net/http"
	"strings"
	"time"
	"unicode"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

type status int

func (s status) Error() string { return http.StatusText(int(s)) }

type badRequest string

func (e badRequest) Error() string { return string(e) }

type api struct {
	s        *store
	identity object
	stopping <-chan struct{}
}

func (a api) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	result, err := a.handle(r)
	http.NewResponseController(w).SetWriteDeadline(time.Now().Add(30 * time.Second))
	if err != nil {
		var code status
		var reason badRequest
		switch {
		case errors.As(err, &reason):
			http.Error(w, string(reason), http.StatusBadRequest)
			return
		case errors.As(err, &code):
		case errors.Is(err, sql.ErrNoRows):
			code = 404
		default:
			log.Printf("mgrd request failed: %v", err)
			code = 500
		}
		w.WriteHeader(int(code))
		return
	}
	if code, ok := result.(status); ok {
		w.WriteHeader(int(code))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(result); err != nil {
		log.Printf("mgrd response failed: %v", err)
	}
}

func body(r *http.Request, media string) (any, []byte, error) {
	kind, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	if !strings.EqualFold(strings.TrimSpace(kind), media) {
		return nil, nil, status(415)
	}
	const limit = 1 << 20
	b, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, nil, badRequest("incomplete request body")
	}
	if len(b) > limit {
		return nil, nil, status(413)
	}
	var value any
	if err := json.Unmarshal(b, &value); err != nil {
		return nil, nil, badRequest("body is not valid JSON")
	}
	return value, b, nil
}

func (a api) pull(r *http.Request, name string) (any, error) {
	for {
		wake := a.s.changes()
		rows, err := a.s.pending(name)
		if err != nil {
			return nil, err
		}
		if len(rows) > 0 {
			return object{"events": rows}, nil
		}
		select {
		case <-wake:
		case <-r.Context().Done():
			return nil, status(408)
		case <-a.stopping:
			return nil, status(503)
		}
	}
}

func integer(v any) (int64, bool) {
	n, ok := v.(float64)
	return int64(n), ok && math.Abs(n) <= 1<<53-1 && math.Trunc(n) == n
}

func (a api) handle(r *http.Request) (any, error) {
	s := a.s
	method := r.Method
	switch r.RequestURI {
	case "/":
		if method != "GET" {
			return nil, status(405)
		}
		return a.identity, nil
	case "/subscriptions":
		if method != "GET" {
			return nil, status(405)
		}
		return s.list()
	case "/events":
		if method != "POST" {
			return nil, status(405)
		}
		v, b, err := body(r, "application/cloudevents+json")
		if err != nil {
			return nil, err
		}
		if !validEvent(v) {
			return nil, badRequest("invalid CloudEvent: check required attributes, time and nesting depth")
		}
		err = affected(s.Exec(`INSERT INTO events(event,received_at) VALUES(?,?) ON CONFLICT(source,id) DO NOTHING`, string(b), time.Now().UnixMilli()))
		if errors.Is(err, sql.ErrNoRows) {
			return status(200), nil
		}
		if err != nil {
			var e *sqlite.Error
			if errors.As(err, &e) && e.Code() == sqlite3.SQLITE_CONSTRAINT_CHECK {
				return nil, badRequest("event violates the CloudEvent storage constraints")
			}
			return nil, err
		}
		s.wake()
		return status(201), nil
	}
	path, ok := strings.CutPrefix(r.RequestURI, "/subscriptions/")
	if !ok {
		return nil, status(404)
	}
	name, resource, sub := strings.Cut(path, "/")
	if name == "" {
		return nil, status(404)
	}
	if !sub {
		if method != "DELETE" {
			return nil, status(405)
		}
		err := s.move(name, "")
		if err == nil {
			s.wake()
		}
		return status(204), err
	}
	columns := map[string]string{"rules": "rules", "instructions": "instructions", "worker-model": "pi_worker_model", "responsibility": "responsibility"}
	column, config := columns[resource]
	if !config && resource != "events" && resource != "ack" && resource != "rename" {
		return nil, status(404)
	}
	if method == "GET" {
		if resource == "events" {
			return a.pull(r, name)
		}
		if !config {
			return nil, status(405)
		}
		var raw sql.NullString
		if err := s.QueryRow(`SELECT `+column+` FROM subscription WHERE name=?`, name).Scan(&raw); err != nil {
			return nil, err
		}
		if !raw.Valid {
			return nil, nil
		}
		if resource == "worker-model" || resource == "responsibility" {
			return raw.String, nil
		}
		return json.RawMessage(raw.String), nil
	}
	if !(config && method == "PUT" || (resource == "ack" || resource == "rename") && method == "POST") {
		return nil, status(405)
	}
	v, _, err := body(r, "application/json")
	if err != nil {
		return nil, err
	}
	obj, _ := v.(object)
	switch resource {
	case "ack":
		seq, ok := integer(obj["seq"])
		if !ok {
			return nil, badRequest("seq must be a safe integer")
		}
		var mode string
		var count int64
		if t, set := obj["turn"]; set {
			turn, _ := t.(object)
			mode, _ = turn["mode"].(string)
			count, ok = integer(turn["events"])
			if (mode != "turn" && mode != "steer") || !ok || count < 1 {
				return nil, badRequest("turn requires a turn or steer mode and a positive event count")
			}
		}
		err = s.ack(name, seq, mode, count)
	case "rename":
		to, _ := obj["name"].(string)
		if !subscriptionName.MatchString(to) {
			return nil, badRequest("name must use lowercase letters, digits or hyphens")
		}
		err = s.move(name, to)
		if err == nil {
			s.wake()
		}
	case "rules":
		err = transaction(s.DB, func(tx *sql.Tx) error {
			if r.Header.Get("If-None-Match") == "*" {
				found, err := exists(tx, name)
				if err != nil {
					return err
				}
				if found {
					return status(412)
				}
			}
			rules, ok := parseRules(v)
			if !ok {
				return badRequest("invalid rule list, level or filter")
			}
			if !subscriptionName.MatchString(name) {
				return badRequest("name must use lowercase letters, digits or hyphens")
			}
			raw, err := json.Marshal(rules)
			if err != nil {
				return err
			}
			_, err = tx.Exec(`INSERT INTO subscription(name,rules,cursor) VALUES(?,?,coalesce((SELECT seq FROM sqlite_sequence WHERE name='events'),0)) ON CONFLICT(name) DO UPDATE SET rules=excluded.rules`, name, string(raw))
			return err
		})
	case "responsibility":
		value, ok := v.(string)
		if !ok || strings.ContainsAny(value, "\r\n\u2028\u2029") {
			return nil, badRequest("responsibility must be a single line of text")
		}
		err = affected(s.Exec(`UPDATE subscription SET responsibility=? WHERE name=?`, strings.TrimSpace(value), name))
	case "worker-model":
		model, ok := v.(string)
		if !ok || strings.TrimSpace(model) == "" || len(model) > 512 || strings.IndexFunc(model, unicode.IsControl) >= 0 {
			return nil, badRequest("worker model must be nonblank, at most 512 bytes and without control characters")
		}
		err = affected(s.Exec(`UPDATE subscription SET pi_worker_model=? WHERE name=?`, model, name))
	case "instructions":
		if obj == nil {
			return nil, badRequest("instructions must be an object")
		}
		for level, val := range obj {
			text, ok := val.(string)
			if !validLevel(level) || !ok || strings.TrimSpace(text) == "" {
				return nil, badRequest("instructions require a known level and nonblank text")
			}
		}
		raw, err := json.Marshal(obj)
		if err != nil {
			return nil, err
		}
		return status(204), affected(s.Exec(`UPDATE subscription SET instructions=? WHERE name=?`, string(raw), name))
	}
	return status(204), err
}
