package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/quotedprintable"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	imap "github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message/charset"
)

func previewPart(body imap.BodyStructure) (path []int, part *imap.BodyStructureSinglePart) {
	if body == nil {
		return nil, nil
	}
	body.Walk(func(p []int, b imap.BodyStructure) bool {
		if part != nil {
			return false
		}
		if d := b.Disposition(); d != nil && (!strings.EqualFold(d.Value, "inline") || d.Params["filename"] != "") {
			return false
		}
		if single, ok := b.(*imap.BodyStructureSinglePart); ok && strings.EqualFold(single.MediaType(), "text/plain") && single.Filename() == "" {
			path = append([]int(nil), p...)
			if len(path) == 0 {
				path = []int{1}
			}
			part = single
			return false
		}
		return true
	})
	return
}

func mailSnippet(raw []byte, part *imap.BodyStructureSinglePart) string {
	var input io.Reader = bytes.NewReader(raw)
	encoded := strings.ToLower(part.Encoding)
	switch encoded {
	case "base64":
		input = base64.NewDecoder(base64.StdEncoding, input)
	case "quoted-printable":
		input = quotedprintable.NewReader(input)
	case "7bit", "8bit", "binary", "":
	default:
		return ""
	}
	if encoding := part.Params["charset"]; encoding != "" && !strings.EqualFold(encoding, "utf-8") && !strings.EqualFold(encoding, "us-ascii") {
		var err error
		input, err = charset.Reader(encoding, input)
		if err != nil {
			return ""
		}
	}
	data, err := io.ReadAll(io.LimitReader(input, 4096))
	if err != nil && !(encoded == "base64" && errors.Is(err, io.ErrUnexpectedEOF)) {
		return ""
	}
	for !utf8.Valid(data) && len(data) > 0 && !utf8.RuneStart(data[len(data)-1]) {
		data = data[:len(data)-1]
	}
	text := strings.Join(strings.Fields(strings.ToValidUTF8(string(data), "")), " ")
	chars := []rune(text)
	return string(chars[:min(len(chars), 160)])
}

const mailHeaderLimit = 8192

var mailWordDecoder = mime.WordDecoder{CharsetReader: charset.Reader}
var mailAddressParser = mail.AddressParser{WordDecoder: &mailWordDecoder}

func (a mailAccount) matchesAddress(address string) bool {
	if strings.EqualFold(a.Address, address) {
		return true
	}
	for _, alias := range a.Aliases {
		if strings.EqualFold(alias, address) {
			return true
		}
	}
	return false
}

func (a mailAccount) directTo(h mail.Header) (bool, bool) {
	values := h["To"]
	if len(values) == 0 {
		if cc, err := mailAddressParser.ParseList(h.Get("Cc")); err == nil {
			for _, addr := range cc {
				if a.matchesAddress(addr.Address) {
					return false, true
				}
			}
		}
		return false, false
	}
	if len(values) != 1 {
		return false, false
	}
	value := values[0]
	if _, err := mailAddressParser.ParseList(value); err != nil {
		return false, false
	}
	start, comments := 0, 0
	var quoted, escaped, angle, literal, group, direct bool
	match := func(part string) {
		if addr, err := mailAddressParser.Parse(part); err == nil {
			direct = direct || a.matchesAddress(addr.Address)
		}
	}
	for i, ch := range value {
		switch {
		case escaped:
			escaped = false
		case ch == '\\' && (quoted || comments > 0 || literal):
			escaped = true
		case comments > 0:
			if ch == '(' {
				comments++
			}
			if ch == ')' {
				comments--
			}
		case literal:
			literal = ch != ']'
		case ch == '"':
			quoted = !quoted
		case quoted:
		case ch == '(':
			comments++
		case ch == '[':
			literal = true
		case ch == '<' || ch == '>':
			angle = ch == '<'
		case !angle && ch == ':':
			group = true
		case !angle && ch == ';':
			group = false
			start = i + 1
		case !angle && !group && ch == ',':
			match(value[start:i])
			start = i + 1
		}
	}
	if !group {
		match(value[start:])
	}
	return direct, true
}

func (m *mailBridge) fetch(c *imapclient.Client, validity uint32, uid imap.UID) (object, error) {
	header := &imap.FetchItemBodySection{Specifier: imap.PartSpecifierHeader, HeaderFields: []string{"From", "To", "Subject", "Cc"}, Peek: true, Partial: &imap.SectionPartial{Size: mailHeaderLimit}}
	msgs, err := c.Fetch(imap.UIDSetNum(uid), &imap.FetchOptions{UID: true, BodyStructure: &imap.FetchItemBodyStructure{Extended: true}, BodySection: []*imap.FetchItemBodySection{header}}).Collect()
	if err != nil {
		return nil, errors.New("IMAP header fetch failed")
	}
	if len(msgs) == 0 {
		return nil, errors.New("message disappeared before fetch; rechecking INBOX on reconnect")
	}
	if len(msgs) != 1 || msgs[0].UID != uid {
		return nil, errors.New("unexpected IMAP header fetch UID")
	}
	msg := msgs[0]
	data := object{"mailbox": mailInbox, "uidvalidity": validity, "uid": uid}
	event := object{"id": fmt.Sprintf("%s:%s:%d:%d", m.scope, mailInbox, validity, uid), "type": "com.mail.message", "account": m.account.Label, "time": iso(time.Now()), "data": data}
	raw := msg.FindBodySection(header)
	if len(raw) >= mailHeaderLimit || !bytes.HasSuffix(raw, []byte("\r\n\r\n")) {
		return event, nil
	}
	h, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil || (h.Header.Get("From") == "" && h.Header.Get("To") == "" && h.Header.Get("Subject") == "" && h.Header.Get("Cc") == "") {
		return event, nil
	}
	subject, err := mailWordDecoder.DecodeHeader(h.Header.Get("Subject"))
	if err != nil || len(subject) > 1024 {
		return event, nil
	}
	var sender string
	if from, err := mailAddressParser.ParseList(h.Header.Get("From")); err == nil && len(from) > 0 {
		sender = from[0].Address
		if len(sender) > 320 {
			return event, nil
		}
	}
	if subject != "" {
		event["subject"] = subject
	}
	if sender != "" {
		event["from"] = sender
	}
	if direct, known := m.account.directTo(h.Header); known {
		event["directto"] = direct
	}
	if path, part := previewPart(msg.BodyStructure); part != nil {
		section := &imap.FetchItemBodySection{Part: path, Peek: true, Partial: &imap.SectionPartial{Size: 1024}}
		preview, err := c.Fetch(imap.UIDSetNum(uid), &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{section}}).Collect()
		if err != nil {
			return nil, errors.New("IMAP preview fetch failed")
		}
		if len(preview) > 1 || len(preview) == 1 && preview[0].UID != uid {
			return nil, errors.New("unexpected IMAP preview fetch UID")
		}
		if len(preview) == 1 {
			raw := preview[0].FindBodySection(section)
			if text := mailSnippet(raw[:min(len(raw), 1024)], part); text != "" {
				data["snippet"] = text
			}
		}
	}
	return event, nil
}
