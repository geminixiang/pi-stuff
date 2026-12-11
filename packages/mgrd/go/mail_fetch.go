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

func (m *mailBridge) fetch(c *imapclient.Client, validity uint32, uid imap.UID) (object, error) {
	header := &imap.FetchItemBodySection{Specifier: imap.PartSpecifierHeader, HeaderFields: []string{"From", "To", "Subject"}, Peek: true}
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
	h, err := mail.ReadMessage(bytes.NewReader(msg.FindBodySection(header)))
	if err != nil {
		return nil, errors.New("invalid IMAP header response")
	}
	subject := h.Header.Get("Subject")
	decoder := mime.WordDecoder{CharsetReader: charset.Reader}
	if decoded, err := decoder.DecodeHeader(subject); err == nil {
		subject = decoded
	}
	data := object{"mailbox": mailInbox, "uidvalidity": validity, "uid": uid}
	event := object{"id": fmt.Sprintf("%s:%s:%d:%d", m.scope, mailInbox, validity, uid), "type": "com.mail.message", "account": m.account.Label, "subject": subject, "time": iso(time.Now()), "data": data}
	if from, err := h.Header.AddressList("From"); err == nil && len(from) > 0 {
		event["from"] = from[0].Address
	}
	if to, err := h.Header.AddressList("To"); err == nil {
		direct := false
		for _, recipient := range to {
			for _, own := range append([]string{m.account.Address}, m.account.Aliases...) {
				if strings.EqualFold(own, recipient.Address) {
					direct = true
				}
			}
		}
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
