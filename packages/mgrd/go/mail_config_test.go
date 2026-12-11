package main

import (
	"io"
	"strings"
	"testing"

	"github.com/zalando/go-keyring"
)

func TestMailPasswordPrompt(t *testing.T) {
	for _, tc := range []struct {
		server string
		want   []string
	}{
		{"IMAP.GMAIL.COM:993", []string{"https://myaccount.google.com/apppasswords", "2-Step Verification"}},
		{"imap.mail.me.com:993", []string{"https://account.apple.com", "App-Specific Passwords"}},
		{"mail.example.invalid:993", []string{"your mail provider’s security settings or help page"}},
	} {
		t.Run(tc.server, func(t *testing.T) {
			prompt := mailPasswordPrompt(tc.server)
			for _, want := range append(tc.want, "for this computer, not your sign-in password", "Characters are hidden", "press Enter") {
				if !strings.Contains(prompt, want) {
					t.Errorf("missing guidance %q in %q", want, prompt)
				}
			}
			if !strings.HasSuffix(prompt, "\nIMAP app password: ") {
				t.Errorf("missing final prompt in %q", prompt)
			}
		})
	}
}

func TestNormalizeMailPassword(t *testing.T) {
	got, err := normalizeMailPassword([]byte(" abcd\tefgh\u00a0ijkl mnop\r\n"))
	if err != nil || string(got) != "abcdefghijklmnop" {
		t.Fatal("expected app password with all whitespace removed")
	}
	for _, input := range []string{"", " \t\n\u00a0"} {
		if _, err := normalizeMailPassword([]byte(input)); err == nil || !strings.Contains(err.Error(), "run the command again") {
			t.Fatal("expected retry guidance for an empty app password")
		}
	}
}

func TestInteractiveMailAccountInput(t *testing.T) {
	for _, tc := range []struct {
		name        string
		args        []string
		input, host string
		wantPrompts []string
	}{
		{"Gmail default", nil, "work\nwork@gmail.com\n\n", "imap.gmail.com:993", []string{"Account label (a short name such as work or personal):", "Email address:", "[imap.gmail.com:993]"}},
		{"iCloud override", []string{"work"}, "work@icloud.com\nmail.example.invalid:993\n", "mail.example.invalid:993", []string{"Email address:", "[imap.mail.me.com:993]"}},
		{"custom host", []string{"work", "work@example.invalid"}, "mail.example.invalid:993\n", "mail.example.invalid:993", []string{"IMAP host:port:"}},
		{"arguments", []string{"work", "work@example.invalid", "mail.example.invalid:993", "alias@example.invalid"}, "", "mail.example.invalid:993", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var out strings.Builder
			a, err := mailAccountInput(tc.args, strings.NewReader(tc.input), &out)
			if err != nil || a.Label != "work" || a.Server != tc.host || !a.valid() {
				t.Fatalf("unexpected account: %+v, %v", a, err)
			}
			for _, needle := range tc.wantPrompts {
				if !strings.Contains(out.String(), needle) {
					t.Errorf("missing %q in %q", needle, out.String())
				}
			}
			if len(tc.wantPrompts) == 0 && (out.Len() != 0 || len(a.Aliases) != 1) {
				t.Fatal("explicit arguments were not preserved")
			}
		})
	}
	if _, err := mailAccountInput(nil, strings.NewReader(""), io.Discard); err == nil {
		t.Fatal("expected interactive EOF error")
	}
}

func TestListMailAccountsOmitsCredentialsAndShowsLastStatus(t *testing.T) {
	keyring.MockInit()
	b := bridge{dir: t.TempDir(), source: "mail"}
	var out strings.Builder
	if err := listMailAccounts(b, &out); err != nil || !strings.Contains(out.String(), "No mail accounts configured") {
		t.Fatal(out.String(), err)
	}
	for _, entry := range []struct{ label, connected, failed, want string }{
		{"work", "current", "prior", "connected"},
		{"personal", "current", "current", "failed"},
		{"new", "", "", "not yet reported"},
	} {
		a := mailAccount{Label: entry.label, Address: entry.label + "@example.invalid", Server: "mail.example.invalid:993"}
		if err := saveMailAccount(b, "fixture", a, "fixture-secret-password"); err != nil {
			t.Fatal(err)
		}
		a, err := readMailAccount(b, entry.label)
		if err != nil {
			t.Fatal(err)
		}
		for _, state := range []struct{ key, value string }{{"connected-", entry.connected}, {"failed-", entry.failed}} {
			if state.value != "" {
				if err := b.write(state.key+a.Registration, state.value); err != nil {
					t.Fatal(err)
				}
			}
		}
		out.Reset()
		if err := listMailAccounts(b, &out); err != nil {
			t.Fatal(err)
		}
		expected := entry.label + " " + a.Address + " " + a.Server + " " + entry.want
		if strings.Contains(out.String(), "fixture-secret-password") || !strings.Contains(strings.Join(strings.Fields(out.String()), " "), expected) {
			t.Fatalf("unexpected list: %s", out.String())
		}
	}
}
