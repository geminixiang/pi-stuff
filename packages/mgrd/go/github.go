package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const notifications = "/notifications?all=false&participating=true"

type ghResponse struct {
	status  int
	headers http.Header
	body    any
}
type ghOutput struct{ buf bytes.Buffer }

func (o *ghOutput) Write(p []byte) (int, error) {
	if o.buf.Len()+len(p) > 8<<20 {
		return 0, errors.New("GitHub response too large")
	}
	return o.buf.Write(p)
}

const ghTimeout = 25 * time.Second

type ghStderr struct{ tail []byte }

func (s *ghStderr) Write(p []byte) (int, error) {
	const limit = 4096
	n := len(p)
	switch {
	case n >= limit:
		s.tail = append(s.tail[:0], p[n-limit:]...)
	case len(s.tail)+n > limit:
		drop := len(s.tail) + n - limit
		s.tail = append(s.tail[:copy(s.tail, s.tail[drop:])], p...)
	default:
		s.tail = append(s.tail, p...)
	}
	return n, nil
}

func (s *ghStderr) reason(ctx context.Context, timeout time.Duration, runErr error) string {
	var reason string
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		reason = fmt.Sprintf("timed out after %s", timeout)
	} else if runErr != nil {
		reason = runErr.Error()
	} else {
		reason = "no HTTP status in gh output"
	}
	lines := strings.Split(strings.TrimSpace(string(s.tail)), "\n")
	if len(lines) > 4 {
		lines = lines[len(lines)-4:]
	}
	if detail := strings.TrimSpace(strings.Join(lines, "\n")); detail != "" {
		reason += ": " + detail
	}
	return reason
}

func ghGet(ctx context.Context, path, modified string) (ghResponse, error) {
	return ghGetWithTimeout(ctx, path, modified, ghTimeout)
}

func ghGetWithTimeout(ctx context.Context, path, modified string, timeout time.Duration) (ghResponse, error) {
	var r ghResponse
	args := []string{"api", "--hostname", "github.com", "-i"}
	if modified != "" {
		args = append(args, "-H", "If-Modified-Since: "+modified)
	}
	args = append(args, path)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", args...)
	var out ghOutput
	var stderr ghStderr
	cmd.Stdout, cmd.Stderr = &out, &stderr
	runErr := cmd.Run()
	head, body, _ := strings.Cut(strings.ReplaceAll(out.buf.String(), "\r\n", "\n"), "\n\n")
	lines := strings.Split(head, "\n")
	fields := strings.Fields(lines[0])
	if len(fields) >= 2 && strings.HasPrefix(fields[0], "HTTP/") {
		r.status, _ = strconv.Atoi(fields[1])
	}
	if r.status == 0 {
		return r, fmt.Errorf("GitHub request failed (%s): %s", path, stderr.reason(ctx, timeout, runErr))
	}
	r.headers = make(http.Header)
	for _, line := range lines[1:] {
		key, val, ok := strings.Cut(line, ":")
		if ok {
			r.headers.Set(key, strings.TrimSpace(val))
		}
	}
	if r.status >= 200 && r.status < 300 {
		if runErr != nil {
			return r, fmt.Errorf("GitHub request did not complete (%s): %s", path, stderr.reason(ctx, timeout, runErr))
		}
		if err := json.Unmarshal([]byte(body), &r.body); err != nil {
			return r, fmt.Errorf("Invalid JSON in GitHub response (%s)", path)
		}
	}
	return r, nil
}
func (r ghResponse) checked(path string) error {
	if r.status < 200 || r.status >= 300 {
		return fmt.Errorf("GitHub request failed (status %d) (%s)", r.status, strings.SplitN(path, "?", 2)[0])
	}
	return nil
}
func apiPath(raw any) string {
	u, err := url.Parse(str(raw))
	if err != nil || !strings.EqualFold(u.Scheme, "https") || !strings.EqualFold(u.Hostname(), "api.github.com") || (u.Port() != "" && u.Port() != "443") {
		return ""
	}
	return u.RequestURI()
}

var fenceOpen = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})")

func prose(markdown string) string {
	var kept []string
	var fence string
	prevBlank, inCode := true, false
	for _, line := range strings.Split(strings.ReplaceAll(strings.ReplaceAll(markdown, "\r\n", "\n"), "\r", "\n"), "\n") {
		s := strings.TrimLeft(line, " ")
		indent := len(line) - len(s)
		if fence != "" {
			if indent <= 3 && strings.HasPrefix(s, fence) && strings.TrimSpace(strings.TrimLeft(s, fence[:1])) == "" {
				fence = ""
			}
			continue
		}
		if m := fenceOpen.FindStringSubmatch(line); m != nil && (m[1][0] != '`' || !strings.Contains(strings.TrimPrefix(s, m[1]), "`")) {
			fence = m[1]
			continue
		}
		blank := strings.TrimSpace(line) == ""
		if !blank && (indent >= 4 || strings.HasPrefix(line, "\t")) && (prevBlank || inCode) {
			inCode = true
			continue
		}
		inCode = false
		prevBlank = blank
		if indent <= 3 && strings.HasPrefix(s, ">") {
			continue
		}
		kept = append(kept, line)
	}
	return stripCodeSpans(strings.Join(kept, "\n"))
}

func stripCodeSpans(s string) string {
	type run struct{ start, end, longestAfter int }
	var runs []run
	for i := 0; i < len(s); {
		if s[i] != '`' {
			i++
			continue
		}
		start := i
		for i < len(s) && s[i] == '`' {
			i++
		}
		runs = append(runs, run{start: start, end: i})
	}
	longest := 0
	for i := len(runs) - 1; i >= 0; i-- {
		runs[i].longestAfter = longest
		longest = max(longest, runs[i].end-runs[i].start)
	}
	var kept strings.Builder
	pos := 0
	for i := 0; i < len(runs); {
		r := runs[i]
		if r.longestAfter == 0 {
			break
		}
		n := r.end - r.start
		width := min(n, r.longestAfter)
		open := max(r.start, r.end-(2*width-1))
		kept.WriteString(s[pos:open])
		i++
		for runs[i].end-runs[i].start < width {
			i++
		}
		pos = runs[i].start + width
		runs[i].start = pos
		if pos == runs[i].end {
			i++
		}
	}
	kept.WriteString(s[pos:])
	return kept.String()
}

type gitHub struct {
	bridge
	login, modified string
	mention         *regexp.Regexp
	announced       bool
}

var loginPattern = regexp.MustCompile(`^[a-zA-Z0-9-]+$`)

func (g *gitHub) facts(ctx context.Context, subject object, e object) error {
	path := apiPath(subject["latest_comment_url"])
	if path == "" {
		return nil
	}
	r, err := ghGet(ctx, path, "")
	if err != nil {
		return err
	}
	if r.status == 404 || r.status == 410 {
		return nil
	}
	if err = r.checked(path); err != nil {
		return err
	}
	body := obj(r.body)
	user := obj(body["user"])
	name := str(user["login"])
	if name == "" {
		return fmt.Errorf("Unexpected GitHub content (%s)", strings.SplitN(path, "?", 2)[0])
	}
	if g.login == "" {
		who, err := ghGet(ctx, "/user", "")
		if err != nil {
			return err
		}
		if err = who.checked("/user"); err != nil {
			return err
		}
		g.login = str(obj(who.body)["login"])
		if !loginPattern.MatchString(g.login) {
			return errors.New("Unexpected GitHub login")
		}
		g.mention = regexp.MustCompile(`(?i)(^|[^a-z\d_@-])@` + regexp.QuoteMeta(g.login) + `($|[^a-z\d_-])`)
	}
	e["bot"] = user["type"] == "Bot" || strings.HasSuffix(strings.ToLower(name), "[bot]")
	e["mentionsme"] = !strings.EqualFold(name, g.login) && g.mention.MatchString(prose(str(body["body"])))
	return nil
}

var targetURL = regexp.MustCompile(`^/repos/([^/]+/[^/]+)/(pulls|issues)/(\d+)$`)

func (g *gitHub) notification(ctx context.Context, item object) (object, error) {
	sub := obj(item["subject"])
	id, stamp, reason, repo := str(item["id"]), str(item["updated_at"]), str(item["reason"]), str(obj(item["repository"])["full_name"])
	if _, err := time.Parse(time.RFC3339Nano, strings.ToUpper(stamp)); err != nil || !validTime(stamp) || id == "" || repo == "" || reason == "" {
		return nil, errors.New("Unexpected GitHub notification")
	}
	data := object{"notification": id}
	copyString(data, "kind", sub, "type")
	copyString(data, "title", sub, "title")
	if m := targetURL.FindStringSubmatch(apiPath(sub["url"])); m != nil {
		kind := m[2]
		if kind == "pulls" {
			kind = "pull"
		}
		data["url"] = "https://github.com/" + m[1] + "/" + kind + "/" + m[3]
	}
	e := object{"id": id + ":" + stamp, "time": stamp, "type": "com.github.notification", "subject": repo, "reason": reason, "data": data}
	return e, g.facts(ctx, sub, e)
}

var nextPage = regexp.MustCompile(`(?i)<([^>]+)>\s*;\s*rel="next"`)

func parseDate(s string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, time.DateOnly} {
		if t, err := time.Parse(layout, strings.ToUpper(s)); err == nil {
			return t, true
		}
	}
	t, err := http.ParseTime(s)
	return t, err == nil
}
func (g *gitHub) forward(ctx context.Context, since time.Time) error {
	next := notifications + "&per_page=100&since=" + url.QueryEscape(iso(since.Add(-time.Second)))
	seen := map[string]bool{}
	var events []object
	for next != "" {
		if seen[next] {
			return errors.New("GitHub pagination repeats a page")
		}
		seen[next] = true
		r, err := ghGet(ctx, next, "")
		if err != nil {
			return err
		}
		if err = r.checked(next); err != nil {
			return err
		}
		list, ok := r.body.([]any)
		if !ok {
			return errors.New("Unexpected GitHub notifications response")
		}
		for _, item := range list {
			e, err := g.notification(ctx, obj(item))
			if err != nil {
				return err
			}
			events = append(events, e)
		}
		next = ""
		if m := nextPage.FindStringSubmatch(r.headers.Get("Link")); m != nil {
			next = apiPath(m[1])
		}
	}
	sort.SliceStable(events, func(i, j int) bool {
		a, _ := parseDate(str(events[i]["time"]))
		b, _ := parseDate(str(events[j]["time"]))
		return a.UnixMilli() < b.UnixMilli()
	})
	for _, e := range events {
		if err := g.post(ctx, e); err != nil {
			return err
		}
	}
	if len(events) > 0 {
		return g.write("checkpoint", str(events[len(events)-1]["time"]))
	}
	return nil
}
func (g *gitHub) announce(ctx context.Context, note string) error {
	if err := g.connected(ctx, note); err != nil {
		return err
	}
	g.announced = true
	return nil
}
func (g *gitHub) poll(ctx context.Context) (time.Duration, error) {
	since, err := g.read("checkpoint")
	if err != nil {
		return 0, err
	}
	stamp, valid := parseDate(since)
	if !valid {
		g.modified = ""
	}
	path := notifications + "&per_page=1"
	probe, err := ghGet(ctx, path, g.modified)
	if err != nil {
		return 0, err
	}
	if probe.status != 304 {
		if err = probe.checked(path); err != nil {
			return 0, err
		}
		if valid {
			if err = g.forward(ctx, stamp); err != nil {
				return 0, err
			}
		} else {
			why := "invalid"
			if since == "" {
				why = "missing"
			}
			if err = g.announce(ctx, "The checkpoint was "+why+": a new baseline starts now and earlier notifications were not forwarded."); err != nil {
				return 0, err
			}
			now, ok := parseDate(probe.headers.Get("Date"))
			if !ok {
				now = time.Now()
			}
			if err = g.write("checkpoint", iso(now)); err != nil {
				return 0, err
			}
		}
		g.modified = probe.headers.Get("Last-Modified")
	}
	if !g.announced {
		if err = g.announce(ctx, "Notifications read on GitHub while the bridge was down are not collected."); err != nil {
			return 0, err
		}
	}
	n, err := strconv.ParseFloat(probe.headers.Get("X-Poll-Interval"), 64)
	if err != nil || n != math.Trunc(n) || n <= 0 || n > 2147483 {
		n = 60
	}
	return time.Duration(n) * time.Second, nil
}

const gitHubDefaultPollInterval = 5 * time.Minute

func (p *bridgePollInterval) gitHubDelay(b bridge, minimum time.Duration, announce func(string) error) time.Duration {
	return max(p.read(b, gitHubDefaultPollInterval, announce), minimum)
}

func runGitHub(ctx context.Context, b bridge) error {
	g := gitHub{bridge: b}
	var config bridgePollInterval
	for {
		interval, err := g.poll(ctx)
		if err != nil {
			return err
		}
		delay := config.gitHubDelay(b, interval, func(note string) error { return g.announce(ctx, note) })
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
}
