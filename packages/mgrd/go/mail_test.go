package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2/imapclient"
)

type mailWireStep struct{ command, response string }

func fakeMail(t *testing.T, steps ...mailWireStep) net.Conn {
	t.Helper()
	client, server := net.Pipe()
	t.Cleanup(func() { client.Close(); server.Close() })
	server.SetDeadline(time.Now().Add(5 * time.Second))
	done := make(chan error, 1)
	go func() {
		defer server.Close()
		fail := func(format string, args ...any) { done <- fmt.Errorf(format, args...) }
		if _, err := fmt.Fprint(server, "* OK [CAPABILITY IMAP4rev1 IDLE] mail fixture\r\n"); err != nil {
			done <- err
			return
		}
		in := bufio.NewReader(server)
		var idleTag string
		for _, step := range steps {
			line, err := in.ReadString('\n')
			if err != nil {
				done <- err
				return
			}
			line = strings.TrimSpace(line)
			tag, cmd, _ := strings.Cut(line, " ")
			if step.command == "DONE" {
				cmd, tag = line, idleTag
			}
			if step.command == "IDLE" {
				idleTag = tag
			}
			if !strings.EqualFold(cmd, step.command) {
				fail("IMAP command %q, want %q", cmd, step.command)
				return
			}
			if _, err := fmt.Fprint(server, strings.ReplaceAll(step.response, "{tag}", tag)); err != nil {
				done <- err
				return
			}
		}
		done <- nil
	}()
	t.Cleanup(func() {
		client.Close()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return client
}

func examineMail(validity, next int) mailWireStep {
	return mailWireStep{"EXAMINE INBOX", fmt.Sprintf("* 1 EXISTS\r\n* OK [UIDVALIDITY %d] validity\r\n* OK [UIDNEXT %d] next\r\n{tag} OK [READ-ONLY] done\r\n", validity, next)}
}

func searchMail(first, last int, found string) mailWireStep {
	return mailWireStep{fmt.Sprintf("UID SEARCH UID %d:%d", first, last), "* SEARCH " + found + "\r\n{tag} OK found\r\n"}
}

func fetchMail(uid int) []mailWireStep {
	body := `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 250 3 NIL ("INLINE" NIL) NIL NIL)("APPLICATION" "OCTET-STREAM" ("NAME" "file.bin") NIL NIL "BASE64" 20000 NIL ("ATTACHMENT" ("FILENAME" "file.bin")) NIL NIL) "MIXED" NIL NIL NIL NIL)`
	headers := "From: sender@example.invalid\r\nTo: alias@example.invalid\r\nSubject: Test\r\n\r\n"
	preview := strings.Repeat("é", 180)
	return []mailWireStep{
		{fmt.Sprintf(`UID FETCH %d (UID BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS ("From" "To" "Subject")])`, uid), fmt.Sprintf("* 1 FETCH (UID %d BODYSTRUCTURE %s BODY[HEADER.FIELDS (From To Subject)] {%d}\r\n%s)\r\n{tag} OK fetched\r\n", uid, body, len(headers), headers)},
		{fmt.Sprintf("UID FETCH %d (UID BODY.PEEK[1]<0.1024>)", uid), fmt.Sprintf("* 1 FETCH (UID %d BODY[1]<0> {%d}\r\n%s)\r\n{tag} OK fetched\r\n", uid, len(preview), preview)},
	}
}

func mailTestBridge(t *testing.T, handle func(http.ResponseWriter, object)) mailBridge {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var e object
		if err := json.NewDecoder(r.Body).Decode(&e); err != nil {
			w.WriteHeader(400)
			return
		}
		handle(w, e)
	}))
	t.Cleanup(s.Close)
	client := s.Client()
	client.Transport = intervalTestTransport{url: s.URL, next: http.DefaultTransport}
	a := mailAccount{Label: "work", Address: "work@example.invalid", Server: "example.invalid:993", Aliases: []string{"alias@example.invalid"}}
	return mailBridge{bridge: bridge{source: "mail", dir: t.TempDir(), client: client}, account: a, scope: a.identity()}
}

func TestMailUIDCheckpointAndBoundedPeek(t *testing.T) {
	received := make(map[string]object)
	code := http.StatusCreated
	m := mailTestBridge(t, func(w http.ResponseWriter, e object) {
		id := str(e["id"])
		if e["type"] != "com.mail.message" {
			w.WriteHeader(201)
			return
		}
		if code == 400 {
			w.WriteHeader(400)
			return
		}
		if received[id] != nil {
			w.WriteHeader(200)
			return
		}
		received[id] = e
		if code == 0 {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err == nil {
				conn.Close()
			}
			return
		}
		w.WriteHeader(code)
	})
	poll := func(steps ...mailWireStep) error {
		c := imapclient.New(fakeMail(t, append([]mailWireStep{{`LOGIN "work@example.invalid" "fixture"`, "{tag} OK [CAPABILITY IMAP4rev1 IDLE] logged in\r\n"}}, steps...)...), nil)
		defer c.Close()
		if err := c.Login(m.account.Address, "fixture").Wait(); err != nil {
			t.Fatal(err)
		}
		announced := true
		return m.sync(c, &announced, true)
	}
	cursor := func(want string) {
		t.Helper()
		raw, err := m.read("checkpoint-" + m.scope)
		if err != nil || raw != want {
			t.Fatalf("checkpoint %s, %v; want %s", raw, err, want)
		}
	}
	if err := poll(examineMail(7, 10)); err != nil {
		t.Fatal(err)
	}
	cursor(`{"Validity":7,"UID":9}`)
	if len(received) != 0 {
		t.Fatal("forwarded old mail")
	}
	code = 400
	if err := poll(append([]mailWireStep{examineMail(7, 42), searchMail(10, 41, "41 21")}, fetchMail(21)...)...); err == nil {
		t.Fatal("HTTP 400 was accepted")
	}
	cursor(`{"Validity":7,"UID":9}`)
	code = 0
	if err := poll(append([]mailWireStep{examineMail(7, 42), searchMail(10, 41, "41 21")}, fetchMail(21)...)...); err == nil {
		t.Fatal("lost reply was accepted")
	}
	cursor(`{"Validity":7,"UID":9}`)
	code = 201
	steps := append([]mailWireStep{examineMail(7, 42), searchMail(10, 41, "41 21")}, fetchMail(21)...)
	if err := poll(append(steps, fetchMail(41)...)...); err != nil {
		t.Fatal(err)
	}
	cursor(`{"Validity":7,"UID":41}`)
	if len(received) != 2 {
		t.Fatal("duplicate or missing mail", received)
	}
	for _, e := range received {
		data := obj(e["data"])
		if e["from"] != "sender@example.invalid" || e["directto"] != true || data["snippet"] != strings.Repeat("é", 160) {
			t.Fatalf("unexpected event: %v", e)
		}
	}
	if err := poll(examineMail(8, 22)); err != nil {
		t.Fatal(err)
	}
	cursor(`{"Validity":8,"UID":21}`)
	if len(received) != 2 {
		t.Fatal("forwarded old mail after generation reset")
	}
}

func TestMailIdleBoundaryAndIndependentAccountFailure(t *testing.T) {
	messages := make(chan object, 2)
	m := mailTestBridge(t, func(w http.ResponseWriter, e object) {
		if e["type"] == "com.mail.message" {
			messages <- e
		}
		w.WriteHeader(201)
	})
	other := mailBridge{bridge: m.bridge, account: mailAccount{Label: "personal", Address: "other@example.invalid"}, scope: "other"}
	rejected := fakeMail(t, mailWireStep{`LOGIN "other@example.invalid" "fixture"`, "{tag} NO [AUTHENTICATIONFAILED] refused\r\n"})
	steps := []mailWireStep{
		{`LOGIN "work@example.invalid" "fixture"`, "{tag} OK [CAPABILITY IMAP4rev1 IDLE] logged in\r\n"},
		{"CAPABILITY", "* CAPABILITY IMAP4rev1 IDLE\r\n{tag} OK capabilities\r\n"},
		examineMail(7, 10),
		{"IDLE", "* 2 EXISTS\r\n+ idling\r\n"},
		{"DONE", "{tag} OK done\r\n"},
		examineMail(7, 13),
		{"UID SEARCH UID 10:12", "* SEARCH 12\r\n{tag} OK found\r\n"},
	}
	steps = append(steps, fetchMail(12)...)
	steps = append(steps, mailWireStep{"IDLE", "+ idling\r\n"})
	primary := fakeMail(t, steps...)
	result := make(chan error, 1)
	go func() { _, err := m.session(primary, "fixture"); result <- err }()
	slow, err := other.session(rejected, "fixture")
	if !slow || err == nil {
		t.Fatalf("rejected account did not request slow retry: %v, %v", slow, err)
	}
	select {
	case err := <-result:
		select {
		case e := <-messages:
			if e["account"] != "work" || obj(e["data"])["uid"] != float64(12) {
				t.Fatalf("unexpected event: %v", e)
			}
		default:
			t.Fatalf("working account stopped before forwarding boundary message: %v", err)
		}
	case <-time.After(6 * time.Second):
		t.Fatal("working account did not complete")
	}
}
