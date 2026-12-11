package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/coder/websocket"
)

const beeperOrigin = "http://127.0.0.1:23373"

var breaks = regexp.MustCompile(`(?i)<br\s*/?>|</(?:p|div|li|blockquote|h\d)>`)
var tags = regexp.MustCompile(`<[^>]*>`)
var entities = regexp.MustCompile(`(?i)&(#x[\da-f]+|#\d+|[a-z]+);`)
var namedEntities = map[string]string{"amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " "}

func excerpt(text string) string {
	plain := entities.ReplaceAllStringFunc(tags.ReplaceAllString(breaks.ReplaceAllString(text, " "), ""), func(s string) string {
		name := strings.ToLower(s[1 : len(s)-1])
		if v, ok := namedEntities[name]; ok {
			return v
		}
		if strings.HasPrefix(name, "#") {
			n, base := name[1:], 10
			if strings.HasPrefix(n, "x") {
				n = n[1:]
				base = 16
			}
			if i, err := strconv.ParseUint(n, base, 32); err == nil && i <= 0x10ffff {
				return string(rune(i))
			}
		}
		return s
	})
	plain = strings.Join(strings.Fields(plain), " ")
	units := utf16.Encode([]rune(plain))
	if len(units) > 200 {
		return string(utf16.Decode(units[:200])) + "…"
	}
	return plain
}
func mentionsSelf(v any, self map[string]bool) bool {
	items, _ := v.([]any)
	for _, item := range items {
		if o := obj(item); o != nil {
			item = o["id"]
			if item == nil {
				item = o["userID"]
			}
		}
		id := strings.ToLower(str(item))
		if self[id] {
			return true
		}
		for user := range self {
			if strings.Contains(id, "_"+user+":") {
				return true
			}
		}
	}
	return false
}

type beeper struct {
	bridge
	token    string
	upstream *http.Client
	chats    map[string]object
	self     map[string]bool
	started  time.Time
}

func (p *beeper) get(ctx context.Context, path string, dst any) error {
	req, err := http.NewRequestWithContext(ctx, "GET", beeperOrigin+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+p.token)
	r, err := p.upstream.Do(req)
	if err != nil {
		return errors.New("Beeper Desktop is not reachable")
	}
	defer r.Body.Close()
	if r.StatusCode < 200 || r.StatusCode >= 300 {
		return fmt.Errorf("Beeper Desktop API returned %d for %s", r.StatusCode, path)
	}
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, dst)
}
func (p *beeper) accounts(ctx context.Context) error {
	var rows []struct {
		AccountID, Status string
		User              struct{ ID string }
	}
	if err := p.get(ctx, "/v1/accounts", &rows); err != nil {
		return err
	}
	if rows == nil {
		return errors.New("unexpected Beeper accounts response")
	}
	for _, row := range rows {
		if row.Status != "connected" {
			return fmt.Errorf("account %s status is %s", row.AccountID, row.Status)
		}
		if row.User.ID != "" {
			p.self[strings.ToLower(row.User.ID)] = true
		}
	}
	return nil
}
func (p *beeper) message(ctx context.Context, m object) error {
	stamp, hasTime := m["timestamp"]
	if hasTime {
		if !validTime(stamp) {
			log.Printf("skipping message %s: invalid timestamp", str(m["id"]))
			return nil
		}
		parsed, err := time.Parse(time.RFC3339Nano, strings.ToUpper(str(stamp)))
		if err == nil && parsed.UnixMilli() < p.started.UnixMilli() {
			return nil
		}
	}
	chatID := str(m["chatID"])
	chat, ok := p.chats[chatID]
	if !ok {
		if err := p.get(ctx, "/v1/chats/"+url.PathEscape(chatID), &chat); err != nil {
			return err
		}
		p.chats[chatID] = chat
	}
	data := object{"excerpt": excerpt(str(m["text"]))}
	copyString(data, "chat", m, "chatID")
	copyString(data, "account", m, "accountID")
	copyString(data, "message", m, "id")
	e := object{"id": chatID + ":" + str(m["id"]), "type": "com.beeper.message", "mentionsme": mentionsSelf(m["mentions"], p.self), "data": data}
	copyString(e, "time", m, "timestamp")
	copyString(e, "subject", chat, "title")
	copyString(e, "chattype", chat, "type")
	copyString(e, "network", chat, "network")
	copyString(e, "sender", m, "senderID")
	copyString(e, "sender", m, "senderName")
	if m["isSender"] == true {
		e["sender"] = "me"
	}
	return p.post(ctx, e)
}

type beeperFrame struct {
	Type, Message string
	Entries       []object
}

func readFrames(ctx context.Context, ws *websocket.Conn, frames chan<- beeperFrame) error {
	for {
		kind, data, err := ws.Read(ctx)
		if err != nil {
			code := websocket.CloseStatus(err)
			if code == -1 {
				code = websocket.StatusAbnormalClosure
			}
			return fmt.Errorf("WebSocket closed (%d)", code)
		}
		if kind != websocket.MessageText {
			continue
		}
		var event beeperFrame
		if err = json.Unmarshal(data, &event); err != nil {
			return err
		}
		switch event.Type {
		case "ready":
			send, stop := context.WithTimeout(ctx, 10*time.Second)
			err = ws.Write(send, websocket.MessageText, []byte(`{"type":"subscriptions.set","requestID":"all","chatIDs":["*"]}`))
			stop()
			if err != nil {
				return err
			}
			continue
		case "error":
			return fmt.Errorf("Beeper WebSocket error: %s", event.Message)
		case "subscriptions.updated", "message.upserted":
		default:
			continue
		}
		select {
		case frames <- event:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
func beeperToken(parent context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "/usr/bin/security", "find-generic-password", "-a", os.Getenv("USER"), "-s", "beeper-desktop-api", "-w").Output()
	if err != nil {
		return "", errors.New("Beeper Desktop API token is missing from the login keychain")
	}
	return strings.TrimSpace(string(raw)), nil
}

func runBeeper(parent context.Context, b bridge) error {
	p := beeper{bridge: b, upstream: &http.Client{Timeout: 10 * time.Second}, started: time.Now(), chats: map[string]object{}, self: map[string]bool{}}
	token, err := beeperToken(parent)
	if err != nil {
		return err
	}
	p.token = token
	if err = p.accounts(parent); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	ws, _, err := websocket.Dial(ctx, strings.Replace(beeperOrigin, "http:", "ws:", 1)+"/v1/ws", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + p.token}}})
	cancel()
	if err != nil {
		return fmt.Errorf("Beeper WebSocket: %w", err)
	}
	defer ws.CloseNow()
	ws.SetReadLimit(-1)
	ctx, fail := context.WithCancelCause(parent)
	defer fail(nil)
	frames := make(chan beeperFrame)
	jobs := make(chan beeperFrame)
	go func() { fail(readFrames(ctx, ws, frames)) }()
	go func() { fail(p.deliver(ctx, jobs)) }()
	var queue []beeperFrame
	for {
		var send chan<- beeperFrame
		var next beeperFrame
		if len(queue) > 0 {
			send = jobs
			next = queue[0]
		}
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case f := <-frames:
			queue = append(queue, f)
		case send <- next:
			queue[0] = beeperFrame{}
			queue = queue[1:]
		}
	}
}

func (p *beeper) deliver(ctx context.Context, jobs <-chan beeperFrame) error {
	timer := time.NewTicker(time.Minute)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			if err := p.accounts(ctx); err != nil {
				return err
			}
		case event := <-jobs:
			switch event.Type {
			case "subscriptions.updated":
				if err := p.connected(ctx, "Messages sent since the previous beeper event may be missing."); err != nil {
					return err
				}
			case "message.upserted":
				for _, m := range event.Entries {
					if ctx.Err() != nil {
						return ctx.Err()
					}
					if err := p.message(ctx, m); err != nil {
						return err
					}
				}
			}
		}
	}
}
