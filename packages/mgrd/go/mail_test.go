package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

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
		done <- serveMailSteps(server, steps)
	}()
	t.Cleanup(func() {
		client.Close()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return client
}

func serveMailSteps(server net.Conn, steps []mailWireStep) error {
	if _, err := fmt.Fprint(server, "* OK [CAPABILITY IMAP4rev1 IDLE] mail fixture\r\n"); err != nil {
		return err
	}
	in := bufio.NewReader(server)
	var idleTag string
	for _, step := range steps {
		line, err := in.ReadString('\n')
		if err != nil {
			return err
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
			return fmt.Errorf("IMAP command %q, want %q", cmd, step.command)
		}
		if _, err := fmt.Fprint(server, strings.ReplaceAll(step.response, "{tag}", tag)); err != nil {
			return err
		}
	}
	return nil
}

func examineMail(validity, next int) mailWireStep {
	return mailWireStep{"EXAMINE INBOX", fmt.Sprintf("* 1 EXISTS\r\n* OK [UIDVALIDITY %d] validity\r\n* OK [UIDNEXT %d] next\r\n{tag} OK [READ-ONLY] done\r\n", validity, next)}
}

func searchMail(first, last int, found string) mailWireStep {
	set := fmt.Sprint(first)
	if last != first {
		set = fmt.Sprintf("%d:%d", first, last)
	}
	return mailWireStep{"UID SEARCH UID " + set, "* SEARCH " + found + "\r\n{tag} OK found\r\n"}
}

func fetchMailHeader(uid int, headers string) mailWireStep {
	body := `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 250 3 NIL ("INLINE" NIL) NIL NIL)("APPLICATION" "OCTET-STREAM" ("NAME" "file.bin") NIL NIL "BASE64" 20000 NIL ("ATTACHMENT" ("FILENAME" "file.bin")) NIL NIL) "MIXED" NIL NIL NIL NIL)`
	return mailWireStep{fmt.Sprintf(`UID FETCH %d (UID BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS ("From" "To" "Subject" "Cc")]<0.8192>)`, uid), fmt.Sprintf("* 1 FETCH (UID %d BODYSTRUCTURE %s BODY[HEADER.FIELDS (From To Subject Cc)]<0> {%d}\r\n%s)\r\n{tag} OK fetched\r\n", uid, body, len(headers), headers)}
}

func fetchMail(uid int) []mailWireStep {
	headers := "From: =?ISO-8859-2?Q?=A3ukasz?= <sender@example.invalid>\r\nTo: =?ISO-8859-2?Q?=A3ukasz?= <alias@example.invalid>\r\nSubject: Test\r\n\r\n"
	preview := strings.Repeat("é", 180)
	return []mailWireStep{
		fetchMailHeader(uid, headers),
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
	a := mailAccount{Label: "work", Address: "work@example.invalid", Server: "example.invalid:993", Aliases: []string{"alias@example.invalid"}, Registration: rand.Text()}
	return mailBridge{bridge: bridge{source: "mail", dir: t.TempDir(), client: client}, account: a, scope: a.identity()}
}

func TestMailUIDCheckpointAndBoundedPeek(t *testing.T) {
	received := make(map[string]object)
	code := http.StatusCreated
	var mu sync.Mutex
	setCode := func(status int) {
		mu.Lock()
		defer mu.Unlock()
		code = status
	}
	snapshot := func() map[string]object {
		mu.Lock()
		defer mu.Unlock()
		return maps.Clone(received)
	}
	m := mailTestBridge(t, func(w http.ResponseWriter, e object) {
		mu.Lock()
		defer mu.Unlock()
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
		return m.sync(t.Context(), c, &announced, true)
	}
	cursor := func(want string) {
		t.Helper()
		raw, err := m.read("checkpoint-" + m.account.Registration)
		if err != nil || raw != want {
			t.Fatalf("checkpoint %s, %v; want %s", raw, err, want)
		}
	}
	if err := poll(examineMail(7, 10)); err != nil {
		t.Fatal(err)
	}
	cursor(`{"Validity":7,"UID":9}`)
	if len(snapshot()) != 0 {
		t.Fatal("forwarded old mail")
	}
	setCode(http.StatusBadRequest)
	if err := poll(append([]mailWireStep{examineMail(7, 42), searchMail(10, 41, "41 21")}, fetchMail(21)...)...); err == nil {
		t.Fatal("HTTP 400 was accepted")
	}
	cursor(`{"Validity":7,"UID":9}`)
	setCode(0)
	if err := poll(append([]mailWireStep{examineMail(7, 42), searchMail(10, 41, "41 21")}, fetchMail(21)...)...); err == nil {
		t.Fatal("lost reply was accepted")
	}
	cursor(`{"Validity":7,"UID":9}`)
	setCode(http.StatusCreated)
	steps := append([]mailWireStep{examineMail(7, 42), searchMail(10, 41, "41 21")}, fetchMail(21)...)
	if err := poll(append(steps, fetchMail(41)...)...); err != nil {
		t.Fatal(err)
	}
	cursor(`{"Validity":7,"UID":41}`)
	mail := snapshot()
	if len(mail) != 2 {
		t.Fatal("duplicate or missing mail", mail)
	}
	for _, e := range mail {
		data := obj(e["data"])
		if e["from"] != "sender@example.invalid" || e["directto"] != true || data["snippet"] != strings.Repeat("é", 160) {
			t.Fatalf("unexpected event: %v", e)
		}
	}
	if err := poll(examineMail(8, 22)); err != nil {
		t.Fatal(err)
	}
	cursor(`{"Validity":8,"UID":21}`)
	if len(snapshot()) != 2 {
		t.Fatal("forwarded old mail after generation reset")
	}
}

func TestMailCancellationBeforeIngressReply(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	release := make(chan struct{})
	defer close(release)
	m := mailTestBridge(t, func(w http.ResponseWriter, e object) {
		if e["type"] != "com.mail.message" {
			t.Errorf("unexpected event: %v", e)
		}
		cancel()
		select {
		case <-release:
		case <-time.After(3 * time.Second):
			t.Error("delivery did not stop on cancellation")
		}
	})
	key := "checkpoint-" + m.account.Registration
	const before = `{"Validity":7,"UID":9}`
	if err := m.write(key, before); err != nil {
		t.Fatal(err)
	}
	steps := []mailWireStep{{`LOGIN "work@example.invalid" "fixture"`, "{tag} OK [CAPABILITY IMAP4rev1 IDLE] login\r\n"}, examineMail(7, 11), searchMail(10, 10, "10")}
	c := imapclient.New(fakeMail(t, append(steps, fetchMail(10)...)...), nil)
	defer c.Close()
	if err := c.Login(m.account.Address, "fixture").Wait(); err != nil {
		t.Fatal(err)
	}
	announced := true
	if err := m.sync(ctx, c, &announced, true); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected canceled POST, got %v", err)
	}
	if raw, err := m.read(key); err != nil || raw != before {
		t.Fatalf("checkpoint advanced without a reply: %q, %v", raw, err)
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
	go func() { _, err := m.session(t.Context(), primary, "fixture"); result <- err }()
	slow, err := other.session(t.Context(), rejected, "fixture")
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

func TestMailUnusableHeadersDoNotBlockLaterUIDs(t *testing.T) {
	for _, tc := range []struct{ name, headers string }{
		{"wire limit", ("Subject: " + strings.Repeat(strings.Repeat("x", 500)+"\r\n ", 20))[:8192]},
		{"truncated To", ("To: " + strings.Repeat("other@example.invalid,\r\n ", 400) + "alias@example.invalid\r\n\r\n")[:8192]},
		{"subject field limit", "Subject: " + strings.Repeat("x", 1200) + "\r\n\r\n"},
		{"empty headers", "\r\n"},
		{"empty selected fields", "From: \r\nTo: \r\nSubject: \r\n\r\n"},
		{"invalid headers", "malformed\r\n\r\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			events := make(chan object, 2)
			m := mailTestBridge(t, func(w http.ResponseWriter, e object) { events <- e; w.WriteHeader(201) })
			if err := m.write("checkpoint-"+m.account.Registration, `{"Validity":7,"UID":9}`); err != nil {
				t.Fatal(err)
			}
			steps := []mailWireStep{
				{`LOGIN "work@example.invalid" "fixture"`, "{tag} OK [CAPABILITY IMAP4rev1 IDLE] logged in\r\n"},
				examineMail(7, 12), searchMail(10, 11, "10 11"), fetchMailHeader(10, tc.headers),
			}
			c := imapclient.New(fakeMail(t, append(steps, fetchMail(11)...)...), nil)
			defer c.Close()
			if err := c.Login(m.account.Address, "fixture").Wait(); err != nil {
				t.Fatal(err)
			}
			announced := true
			if err := m.sync(t.Context(), c, &announced, true); err != nil {
				t.Fatal(err)
			}
			if len(events) != 2 {
				t.Fatalf("expected two deliveries, got %d", len(events))
			}
			minimal, normal := <-events, <-events
			if minimal["id"] != m.scope+":INBOX:7:10" || minimal["account"] != "work" || minimal["type"] != "com.mail.message" {
				t.Fatalf("unexpected minimal event: %v", minimal)
			}
			for _, key := range []string{"subject", "from", "directto"} {
				if _, ok := minimal[key]; ok {
					t.Fatalf("unexpected %s: %v", key, minimal)
				}
			}
			if _, ok := obj(minimal["data"])["snippet"]; ok {
				t.Fatalf("unexpected snippet: %v", minimal)
			}
			if normal["id"] != m.scope+":INBOX:7:11" || normal["subject"] != "Test" {
				t.Fatalf("missing normal event: %v", normal)
			}
			if raw, err := m.read("checkpoint-" + m.account.Registration); err != nil || raw != `{"Validity":7,"UID":11}` {
				t.Fatalf("checkpoint %s, %v", raw, err)
			}
		})
	}
}

func TestMailDirectTo(t *testing.T) {
	a := mailAccount{Address: "work@example.invalid", Aliases: []string{"alias@example.invalid"}}
	for _, tc := range []struct {
		name, headers string
		want, known   bool
	}{
		{"direct", `To: "Operator: Primary" <alias@example.invalid>`, true, true},
		{"CC only", `Cc: =?ISO-8859-2?Q?=A3ukasz?= <alias@example.invalid>`, false, true},
		{"encoded direct alias", `To: =?ISO-8859-2?Q?=A3ukasz?= <alias@example.invalid>`, true, true},
		{"encoded other address", `To: =?ISO-8859-2?Q?=A3ukasz?= <other@example.invalid>`, false, true},
		{"missing To and CC", `Subject: no recipients`, false, false},
		{"group", `To: Team: alias@example.invalid;`, false, true},
		{"unparseable", `To: <unclosed`, false, false},
		{"group then direct", `To: Team: other@example.invalid;, alias@example.invalid`, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			msg, err := mail.ReadMessage(strings.NewReader(tc.headers + "\r\n\r\n"))
			if err != nil {
				t.Fatal(err)
			}
			got, known := a.directTo(msg.Header)
			if got != tc.want || known != tc.known {
				t.Fatalf("directTo = %v, %v; want %v, %v", got, known, tc.want, tc.known)
			}
		})
	}
}

func TestMailRemoveAndReaddStartsNewVisibleBaseline(t *testing.T) {
	keyring.MockInit()
	events := make(chan object, 3)
	m := mailTestBridge(t, func(w http.ResponseWriter, e object) { events <- e; w.WriteHeader(201) })
	const vault = "mail-test"
	reload := func(password string) {
		t.Helper()
		if err := saveMailAccount(m.bridge, vault, m.account, password); err != nil {
			t.Fatal(err)
		}
		a, err := readMailAccount(m.bridge, m.account.Label)
		if err != nil {
			t.Fatal(err)
		}
		m.account = a
		if got, err := keyring.Get(vault, a.Registration); err != nil || got != password {
			t.Fatal("fake credential was not saved", err)
		}
	}
	sync := func(steps ...mailWireStep) {
		t.Helper()
		login := mailWireStep{`LOGIN "work@example.invalid" "fixture"`, "{tag} OK [CAPABILITY IMAP4rev1 IDLE] logged in\r\n"}
		c := imapclient.New(fakeMail(t, append([]mailWireStep{login}, steps...)...), nil)
		defer c.Close()
		if err := c.Login(m.account.Address, "fixture").Wait(); err != nil {
			t.Fatal(err)
		}
		announced := true
		if err := m.sync(t.Context(), c, &announced, true); err != nil {
			t.Fatal(err)
		}
	}
	reload("fixture")
	sync(examineMail(9, 22))
	original := m.account.Registration
	reload("rotated-fixture")
	if m.account.Registration != original {
		t.Fatal("rotation replaced the registration")
	}
	if checkpoint, err := m.read("checkpoint-" + original); err != nil || checkpoint != `{"Validity":9,"UID":21}` {
		t.Fatalf("rotation lost its checkpoint: %s, %v", checkpoint, err)
	}
	if err := removeMailAccount(m.bridge, vault, m.account); err != nil {
		t.Fatal(err)
	}
	if _, err := keyring.Get(vault, original); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("old credential still present", err)
	}
	for _, key := range []string{"checkpoint-", "connected-"} {
		if raw, err := m.read(key + original); err != nil || raw != "" {
			t.Fatalf("old state remains: %s, %v", raw, err)
		}
	}
	reload("fixture")
	if m.account.Registration == original {
		t.Fatal("re-add reused the registration")
	}
	sync(examineMail(9, 24))
	sync(append([]mailWireStep{examineMail(9, 25), searchMail(24, 24, "24")}, fetchMail(24)...)...)
	if len(events) != 3 {
		t.Fatalf("want two baselines and one new message; got %d events", len(events))
	}
	first, second, last := <-events, <-events, <-events
	if first["type"] != "com.mail.bridge.connected" || second["type"] != first["type"] || first["id"] == second["id"] {
		t.Fatalf("baselines not distinct: %v and %v", first, second)
	}
	if last["id"] != m.scope+":INBOX:9:24" {
		t.Fatalf("unexpected message: %v", last)
	}
}
