package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net"
	"slices"
	"sync"
	"time"

	imap "github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

const mailInbox = "INBOX"

type mailCursor struct {
	Validity uint32
	UID      imap.UID
}

type mailBridge struct {
	bridge
	account     mailAccount
	scope       string
	interval    bridgePollInterval
	connectedID string
}

func runMailAccounts(ctx context.Context, b bridge, accounts []mailAccount, secret func(mailAccount) (string, error)) error {
	var workers sync.WaitGroup
	for _, a := range accounts {
		workers.Go(func() {
			m := mailBridge{bridge: b, account: a, scope: a.identity()}
			m.run(ctx, secret)
		})
	}
	workers.Wait()
	return nil
}

func (m *mailBridge) run(ctx context.Context, secret func(mailAccount) (string, error)) {
	delay := 5 * time.Second
	for ctx.Err() == nil {
		password, err := secret(m.account)
		slow := err != nil
		if err != nil {
			err = errors.New("app password unavailable; unlock the system credential store or add the password again")
		} else {
			started := time.Now()
			slow, err = m.connect(ctx, password)
			if time.Since(started) > time.Minute {
				delay = 5 * time.Second
			}
		}
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			if reportErr := m.failure(ctx, err); reportErr != nil {
				log.Printf("mail account %s: could not report failure: %v", m.account.Label, reportErr)
			}
		}
		if slow {
			delay = 10 * time.Minute
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay + time.Duration(rand.Int64N(int64(delay/4)))):
		}
		delay = min(delay*2, 10*time.Minute)
	}
}

func (m *mailBridge) status(ctx context.Context, kind, id string, data object) error {
	return m.postEvent(ctx, object{"id": "state:" + kind + ":" + m.account.Registration + ":" + id, "type": "com.mail.bridge." + kind, "account": m.account.Label, "time": iso(time.Now()), "data": data}, true)
}

func (m *mailBridge) announce(ctx context.Context, note string) error {
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	if err := m.status(ctx, "connected", stamp, object{"note": note}); err != nil {
		return err
	}
	if err := m.write("connected-"+m.account.Registration, stamp); err != nil {
		return err
	}
	m.connectedID = stamp
	return nil
}

func (m *mailBridge) failure(ctx context.Context, reason error) error {
	if m.connectedID == "" {
		stamp, err := m.read("connected-" + m.account.Registration)
		if err != nil {
			return err
		}
		if stamp == "" {
			stamp = "never"
		}
		m.connectedID = stamp
	}
	if err := m.status(ctx, "failed", m.connectedID, object{"reason": reason.Error(), "note": "This account will retry independently and resume from its checkpoint."}); err != nil {
		return err
	}
	return m.write("failed-"+m.account.Registration, m.connectedID)
}

func (m *mailBridge) connect(ctx context.Context, password string) (bool, error) {
	host, _, _ := net.SplitHostPort(m.account.Server)
	dialer := tls.Dialer{NetDialer: &net.Dialer{Timeout: 25 * time.Second}, Config: &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}}
	conn, err := dialer.DialContext(ctx, "tcp", m.account.Server)
	if err != nil {
		return false, errors.New("IMAP TLS connection failed; check network, server name, time and certificate")
	}
	defer conn.Close()
	return m.session(ctx, conn, password)
}

func (m *mailBridge) session(ctx context.Context, conn net.Conn, password string) (bool, error) {
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	wake := make(chan struct{}, 1)
	c := imapclient.New(conn, &imapclient.Options{UnilateralDataHandler: &imapclient.UnilateralDataHandler{
		Mailbox: func(data *imapclient.UnilateralDataMailbox) {
			if data.NumMessages != nil {
				select {
				case wake <- struct{}{}:
				default:
				}
			}
		},
	}})
	defer c.Close()
	if err := c.WaitGreeting(); err != nil {
		return false, errors.New("IMAP greeting failed")
	}
	if err := c.Login(m.account.Address, password).Wait(); err != nil {
		var status *imap.Error
		if errors.As(err, &status) {
			return true, errors.New("IMAP login rejected; verify the address, app password and provider policy")
		}
		return false, errors.New("IMAP connection interrupted during login")
	}
	caps, err := c.Capability().Wait()
	if err != nil {
		return false, errors.New("IMAP capabilities unavailable")
	}
	idle := caps.Has(imap.CapIdle) || caps.Has(imap.CapIMAP4rev2)
	announced := false
	for {
		if err := m.sync(ctx, c, &announced, idle); err != nil {
			return false, err
		}
		if idle {
			cmd, err := c.Idle()
			if err != nil {
				var status *imap.Error
				if !errors.As(err, &status) {
					return false, errors.New("IMAP connection interrupted entering IDLE")
				}
				idle = false
				if err := m.announce(ctx, "IMAP rejected IDLE; using polling for this connection."); err != nil {
					return false, err
				}
			} else {
				done := make(chan error, 1)
				go func() { done <- cmd.Wait() }()
				timer := time.NewTimer(28 * time.Minute)
				select {
				case <-done:
					timer.Stop()
					return false, errors.New("IMAP IDLE connection closed")
				case <-wake:
				case <-timer.C:
				}
				timer.Stop()
				if err := cmd.Close(); err != nil {
					return false, errors.New("could not leave IMAP IDLE")
				}
				if err := <-done; err != nil {
					return false, errors.New("IMAP IDLE did not complete")
				}
				continue
			}
		}
		delay := m.interval.read(m.bridge, 10*time.Minute, func(note string) error { return m.announce(ctx, note) })
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(delay):
		}
	}
}

func (m *mailBridge) sync(ctx context.Context, c *imapclient.Client, announced *bool, idle bool) error {
	box, err := c.Select(mailInbox, &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil || box.UIDValidity == 0 || box.UIDNext == 0 {
		return errors.New("could not examine INBOX or obtain UID metadata")
	}
	key := "checkpoint-" + m.account.Registration
	raw, err := m.read(key)
	if err != nil {
		return err
	}
	var cursor mailCursor
	if raw != "" && (json.Unmarshal([]byte(raw), &cursor) != nil || cursor.Validity == 0) {
		return errors.New("invalid mail checkpoint; refusing to skip pending mail")
	}
	save := func(uid imap.UID) error {
		raw, err := json.Marshal(mailCursor{box.UIDValidity, uid})
		if err != nil {
			return err
		}
		return m.write(key, string(raw))
	}
	upper := box.UIDNext - 1
	mode := "polling"
	if idle {
		mode = "IDLE"
	}
	if cursor.Validity != box.UIDValidity {
		note := "INBOX baseline created without forwarding old mail; using " + mode + "."
		if cursor.Validity != 0 {
			note = "INBOX UIDVALIDITY changed; tracking starts at the new baseline and mail may have been missed; using " + mode + "."
		}
		marker := fmt.Sprintf("baseline:%d", box.UIDValidity)
		if err := m.status(ctx, "connected", marker, object{"note": note}); err != nil {
			return err
		}
		if err := m.write("connected-"+m.account.Registration, marker); err != nil {
			return err
		}
		m.connectedID = marker
		*announced = true
		return save(upper)
	}
	if upper > cursor.UID {
		if err := m.catchUp(ctx, c, cursor, upper, save); err != nil {
			return err
		}
	}
	if !*announced {
		if err := m.announce(ctx, "INBOX connected; using "+mode+"."); err != nil {
			return err
		}
		*announced = true
	}
	return nil
}

func (m *mailBridge) catchUp(ctx context.Context, c *imapclient.Client, cursor mailCursor, upper imap.UID, save func(imap.UID) error) error {
	var span imap.UIDSet
	span.AddRange(cursor.UID+1, upper)
	search, err := c.UIDSearch(&imap.SearchCriteria{UID: []imap.UIDSet{span}}, nil).Wait()
	if err != nil {
		return errors.New("IMAP UID search failed")
	}
	uids := search.AllUIDs()
	slices.Sort(uids)
	for _, uid := range slices.Compact(uids) {
		if !span.Contains(uid) {
			continue
		}
		event, err := m.fetch(c, cursor.Validity, uid)
		if err != nil {
			return err
		}
		if err := m.postEvent(ctx, event, true); err != nil {
			return err
		}
		if err := save(uid); err != nil {
			return err
		}
	}
	return nil
}
