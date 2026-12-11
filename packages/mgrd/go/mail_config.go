package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/mail"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/zalando/go-keyring"
	"golang.org/x/term"
)

var mailLabel = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
var mailRegistration = regexp.MustCompile(`^[A-Z2-7]{26}$`)

type mailAccount struct {
	Label        string   `json:"-"`
	Address      string   `json:"address"`
	Server       string   `json:"server"`
	Aliases      []string `json:"aliases,omitempty"`
	Registration string   `json:"registration"`
}

func (a mailAccount) valid() bool {
	host, port, err := net.SplitHostPort(a.Server)
	n, portErr := strconv.Atoi(port)
	if err != nil || host == "" || portErr != nil || n < 1 || n > 65535 || !mailLabel.MatchString(a.Label) {
		return false
	}
	for _, value := range append([]string{a.Address}, a.Aliases...) {
		address, err := mail.ParseAddress(value)
		if err != nil || address.Address != value {
			return false
		}
	}
	return true
}

func (a mailAccount) identity() string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(a.Label+"\x00"+a.Server+"\x00"+a.Address)))
}

func readMailAccount(b bridge, label string) (mailAccount, error) {
	a := mailAccount{Label: label}
	raw, err := b.read("account-" + label)
	if err != nil {
		return a, err
	}
	if raw == "" {
		return a, os.ErrNotExist
	}
	if json.Unmarshal([]byte(raw), &a) != nil || !a.valid() || !mailRegistration.MatchString(a.Registration) {
		return a, errors.New("invalid mail account configuration")
	}
	return a, nil
}

func configureMail(args []string) error {
	if len(args) < 2 || !mailLabel.MatchString(args[1]) || !((args[0] == "add" && len(args) >= 4) || (args[0] == "remove" && len(args) == 2)) {
		return errors.New("usage: mgrd mail-bridge add LABEL ADDRESS HOST:PORT [ALIAS ...] | mail-bridge remove LABEL")
	}
	profile, err := instanceDir(true)
	if err != nil {
		return err
	}
	b := bridge{source: "mail", dir: filepath.Join(profile, "mgrd")}
	scope := serviceName(profile) + ".mail-bridge"
	prior, err := readMailAccount(b, args[1])
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if args[0] == "remove" {
		if err != nil {
			return err
		}
		return removeMailAccount(b, scope, prior)
	}
	a := mailAccount{Label: args[1], Address: args[2], Server: args[3], Aliases: slices.Clone(args[4:])}
	if !a.valid() {
		return errors.New("invalid mail address, alias, or IMAP host:port")
	}
	if err == nil && prior.identity() != a.identity() {
		return errors.New("use a new label or remove the existing account before changing its address or server")
	}
	if !term.IsTerminal(int(os.Stdin.Fd())) {
		return errors.New("enter the app password at a local terminal")
	}
	fmt.Fprint(os.Stderr, "IMAP app password: ")
	password, err := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Fprintln(os.Stderr)
	if err != nil || len(password) == 0 {
		return errors.New("could not read an app password")
	}
	defer clear(password)
	return saveMailAccount(b, scope, a, string(password))
}

func saveMailAccount(b bridge, scope string, a mailAccount, password string) error {
	prior, err := readMailAccount(b, a.Label)
	switch {
	case errors.Is(err, os.ErrNotExist):
		a.Registration = rand.Text()
	case err != nil:
		return err
	case prior.identity() != a.identity():
		return errors.New("account address or server changed")
	default:
		a.Registration = prior.Registration
	}
	if err := keyring.Set(scope, a.Registration, password); err != nil {
		return errors.New("could not save app password in system credential store")
	}
	raw, err := json.Marshal(a)
	if err != nil {
		return err
	}
	return b.write("account-"+a.Label, string(raw))
}

func removeMailAccount(b bridge, scope string, a mailAccount) error {
	if err := keyring.Delete(scope, a.Registration); err != nil && !errors.Is(err, keyring.ErrNotFound) {
		return errors.New("could not remove app password from system credential store")
	}
	for _, key := range []string{"checkpoint-" + a.Registration, "connected-" + a.Registration} {
		if err := os.Remove(filepath.Join(b.dir, "mail-bridge-"+key)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return os.Remove(filepath.Join(b.dir, "mail-bridge-account-"+a.Label))
}

func runMail(ctx context.Context, b bridge, profile string) error {
	entries, err := os.ReadDir(b.dir)
	if err != nil {
		return err
	}
	var accounts []mailAccount
	for _, entry := range entries {
		label, ok := strings.CutPrefix(entry.Name(), "mail-bridge-account-")
		if !ok || !mailLabel.MatchString(label) {
			continue
		}
		a, err := readMailAccount(b, label)
		if err != nil {
			return fmt.Errorf("mail account %s: %w", label, err)
		}
		accounts = append(accounts, a)
	}
	if len(accounts) == 0 {
		return errors.New("no mail accounts configured")
	}
	return runMailAccounts(ctx, b, accounts, func(a mailAccount) (string, error) { return keyring.Get(profile+".mail-bridge", a.Registration) })
}
