package main

import (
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

type mailAccount struct {
	Label   string   `json:"-"`
	Address string   `json:"address"`
	Server  string   `json:"server"`
	Aliases []string `json:"aliases,omitempty"`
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
	if json.Unmarshal([]byte(raw), &a) != nil || !a.valid() {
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
		if err := keyring.Delete(scope, prior.identity()); err != nil && !errors.Is(err, keyring.ErrNotFound) {
			return errors.New("could not remove app password from system credential store")
		}
		return os.Remove(filepath.Join(b.dir, "mail-bridge-account-"+prior.Label))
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
	if err := keyring.Set(scope, a.identity(), string(password)); err != nil {
		return errors.New("could not save app password in system credential store")
	}
	raw, err := json.Marshal(a)
	if err != nil {
		return err
	}
	return b.write("account-"+a.Label, string(raw))
}

func runMail(b bridge, profile string) error {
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
	return runMailAccounts(b, accounts, func(a mailAccount) (string, error) { return keyring.Get(profile+".mail-bridge", a.identity()) })
}
