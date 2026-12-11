package main

import (
	"strings"
	"testing"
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
