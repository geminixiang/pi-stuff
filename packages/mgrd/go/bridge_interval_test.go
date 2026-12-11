package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestGitHubPollInterval(t *testing.T) {
	b := bridge{source: "github", dir: t.TempDir()}
	path := filepath.Join(b.dir, "github-bridge-poll-interval")
	var config bridgePollInterval
	events := make(chan object, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var event object
		if err := json.NewDecoder(r.Body).Decode(&event); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		events <- event
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	b.client = server.Client()
	b.client.Transport = intervalTestTransport{url: server.URL, next: http.DefaultTransport}
	g := gitHub{bridge: b}

	for _, tc := range []struct {
		name, value   string
		minimum, want time.Duration
	}{
		{"missing file", "", time.Minute, 5 * time.Minute},
		{"server minimum", "30s", time.Minute, time.Minute},
		{"longer setting", "10m\n", time.Minute, 10 * time.Minute},
		{"invalid value", "broken", time.Minute, 5 * time.Minute},
		{"still invalid", "0s", time.Minute, 5 * time.Minute},
		{"corrected without restart", "2m", time.Minute, 2 * time.Minute},
		{"invalid again", "-1m", 6 * time.Minute, 6 * time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.value != "" {
				if err := os.WriteFile(path, []byte(tc.value), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if got := config.gitHubDelay(b, tc.minimum, func(note string) error { return g.announce(t.Context(), note) }); got != tc.want {
				t.Fatalf("delay = %s; want %s", got, tc.want)
			}
		})
	}
	if len(events) != 2 {
		t.Fatalf("want one warning per invalid episode; got %d", len(events))
	}
	for _, value := range []string{`"broken"`, `"-1m"`} {
		event := <-events
		data, _ := event["data"].(map[string]any)
		note, _ := data["note"].(string)
		if event["type"] != "com.github.bridge.connected" || !strings.Contains(note, path) || !strings.Contains(note, value) || !strings.Contains(note, "using default 5m0s") {
			t.Fatalf("unexpected warning event: %v", event)
		}
	}
}

type intervalTestTransport struct {
	url  string
	next http.RoundTripper
}

func (tr intervalTestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	r, err := http.NewRequestWithContext(req.Context(), req.Method, tr.url+req.URL.Path, req.Body)
	if err != nil {
		return nil, err
	}
	r.Header = req.Header
	return tr.next.RoundTrip(r)
}
