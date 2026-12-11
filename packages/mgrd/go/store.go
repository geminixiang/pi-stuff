package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

type store struct {
	*sql.DB
	mu      sync.Mutex
	changed chan struct{}
}

func (s *store) wake() {
	s.mu.Lock()
	defer s.mu.Unlock()
	close(s.changed)
	s.changed = make(chan struct{})
}
func (s *store) changes() <-chan struct{} { s.mu.Lock(); defer s.mu.Unlock(); return s.changed }

func transaction(db *sql.DB, fn func(*sql.Tx) error) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type rowQuery interface{ QueryRow(string, ...any) *sql.Row }

func version(q rowQuery) (int, error) {
	var ver int
	var tables bool
	err := q.QueryRow(`SELECT user_version, EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table') FROM pragma_user_version`).Scan(&ver, &tables)
	if err == nil && ver != 5 && ver != 4 && (ver != 0 || tables) {
		return ver, fmt.Errorf("unsupported mgrd schema version %d", ver)
	}
	return ver, err
}

func openStore(path string) (*store, error) {
	uriPath := filepath.ToSlash(path)
	if vol := filepath.VolumeName(path); len(vol) == 2 && strings.HasSuffix(vol, ":") {
		uriPath = "/" + uriPath
	}
	u := url.URL{Scheme: "file", Path: uriPath, RawQuery: "_pragma=busy_timeout(5000)&_pragma=foreign_keys(on)&_txlock=immediate"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err = version(db); err == nil {
		_, err = db.Exec("PRAGMA journal_mode=WAL")
	}
	if err == nil {
		err = transaction(db, func(tx *sql.Tx) error {
			v, err := version(tx)
			if err != nil || v == 5 {
				return err
			}
			if v == 4 {
				_, err = tx.Exec(`ALTER TABLE subscription ADD COLUMN responsibility TEXT NOT NULL DEFAULT ''; PRAGMA user_version=5;`)
				return err
			}
			_, err = tx.Exec(schema)
			return err
		})
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return &store{DB: db, changed: make(chan struct{})}, nil
}

type delivery struct {
	Seq   int64           `json:"seq"`
	Level string          `json:"level"`
	Event json.RawMessage `json:"event"`
}

func (s *store) pending(name string) ([]delivery, error) {
	var batch []delivery
	err := transaction(s.DB, func(tx *sql.Tx) error {
		var raw string
		var cursor int64
		if err := tx.QueryRow(`SELECT rules,cursor FROM subscription WHERE name=?`, name).Scan(&raw, &cursor); err != nil {
			return err
		}
		rules, ok := storedRules(raw)
		if !ok {
			return errors.New("invalid stored rules")
		}
		rows, err := tx.Query(`SELECT e.seq,e.event,coalesce(c.level,'') FROM events e LEFT JOIN classified c ON c.seq=e.seq AND c.subscription=? WHERE e.seq>? ORDER BY e.seq`, name, cursor)
		if err != nil {
			return err
		}
		defer rows.Close()
		var skipped int64
		var fresh []int
		for rows.Next() {
			var d delivery
			var data []byte
			if err := rows.Scan(&d.Seq, &data, &d.Level); err != nil {
				return err
			}
			if d.Level == "" {
				var event object
				if err := json.Unmarshal(data, &event); err != nil {
					return err
				}
				for _, r := range rules {
					if matches(r.Filter, event) {
						d.Level = r.Level
						break
					}
				}
				if d.Level == "" {
					if len(batch) == 0 {
						skipped = d.Seq
					}
					continue
				}
				fresh = append(fresh, len(batch))
			}
			d.Event = data
			batch = append(batch, d)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		for _, i := range fresh {
			d := batch[i]
			if _, err := tx.Exec(`INSERT INTO classified(subscription,seq,level,at) VALUES(?,?,?,?)`, name, d.Seq, d.Level, now); err != nil {
				return err
			}
		}
		if skipped != 0 {
			_, err = tx.Exec(`UPDATE subscription SET cursor=? WHERE name=?`, skipped, name)
		}
		return err
	})
	return batch, err
}

func affected(result sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return err
}
func exists(tx *sql.Tx, name string) (bool, error) {
	var found bool
	err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM subscription WHERE name=?)`, name).Scan(&found)
	return found, err
}

func (s *store) ack(name string, seq int64, mode string, count int64) error {
	return transaction(s.DB, func(tx *sql.Tx) error {
		err := affected(tx.Exec(`UPDATE subscription SET cursor=?1 WHERE name=?2 AND cursor<?1 AND ?1<=(SELECT max(seq) FROM classified WHERE subscription=?2)`, seq, name))
		if errors.Is(err, sql.ErrNoRows) {
			ok, e := exists(tx, name)
			if e != nil {
				return e
			}
			if ok {
				return badRequest("seq is outside the unacknowledged delivery range")
			}
		}
		if err != nil {
			return err
		}
		if mode != "" {
			_, err = tx.Exec(`INSERT INTO turns VALUES(?,?,?,?)`, name, time.Now().UnixMilli(), mode, count)
		}
		return err
	})
}

func (s *store) move(name, to string) error {
	return transaction(s.DB, func(tx *sql.Tx) error {
		var raw string
		if err := tx.QueryRow(`SELECT rules FROM subscription WHERE name=?`, name).Scan(&raw); err != nil {
			return err
		}
		if to != "" {
			ok, err := exists(tx, to)
			if err != nil {
				return err
			}
			if ok {
				return status(409)
			}
			if rules, ok := storedRules(raw); ok {
				for _, r := range rules {
					renameOwner(r.Filter, name, to)
				}
				b, err := json.Marshal(rules)
				if err != nil {
					return err
				}
				raw = string(b)
			}
			if _, err := tx.Exec(`INSERT INTO subscription(name,rules,cursor,instructions,pi_worker_model,responsibility) SELECT ?,?,cursor,instructions,pi_worker_model,responsibility FROM subscription WHERE name=?`, to, raw, name); err != nil {
				return err
			}
		}
		for _, table := range []string{"classified", "turns"} {
			var err error
			if to == "" {
				_, err = tx.Exec(`DELETE FROM `+table+` WHERE subscription=?`, name)
			} else {
				_, err = tx.Exec(`UPDATE `+table+` SET subscription=? WHERE subscription=?`, to, name)
			}
			if err != nil {
				return err
			}
		}
		_, err := tx.Exec(`DELETE FROM subscription WHERE name=?`, name)
		return err
	})
}

type summary struct {
	Name           string `json:"name"`
	Cursor         int64  `json:"cursor"`
	Backlog        int64  `json:"backlog"`
	Instructions   bool   `json:"instructions"`
	Responsibility string `json:"responsibility,omitempty"`
}

func (s *store) list() ([]summary, error) {
	rows, err := s.Query(`SELECT name,cursor,(SELECT count(*) FROM events WHERE seq>cursor),instructions<>'{}',responsibility FROM subscription ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []summary{}
	for rows.Next() {
		var e summary
		if err := rows.Scan(&e.Name, &e.Cursor, &e.Backlog, &e.Instructions, &e.Responsibility); err != nil {
			return nil, err
		}
		list = append(list, e)
	}
	return list, rows.Err()
}
