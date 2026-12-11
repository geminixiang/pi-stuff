package main

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/csv"
	"encoding/xml"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf16"
)

type taskService struct{ serviceHost }

func psQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }
func encodePowerShell(s string) string {
	chars := utf16.Encode([]rune(s))
	data := make([]byte, len(chars)*2)
	for i, c := range chars {
		binary.LittleEndian.PutUint16(data[i*2:], c)
	}
	return base64.StdEncoding.EncodeToString(data)
}
func taskText(s string) string {
	if strings.HasPrefix(s, "\xff\xfe") {
		chars := make([]uint16, 0, len(s)/2)
		for i := 2; i+1 < len(s); i += 2 {
			chars = append(chars, uint16(s[i])|uint16(s[i+1])<<8)
		}
		s = string(utf16.Decode(chars))
	}
	return strings.TrimPrefix(s, "\ufeff")
}
func taskArgs(d serviceDefinition) string {
	script := "$env:PI_CODING_AGENT_DIR = " + psQuote(d.profile) + "; "
	if d.ghDir != "" {
		script += "$env:Path = " + psQuote(d.ghDir+";") + " + [Environment]::GetFolderPath('System'); "
	}
	script += "while ($true) { & " + psQuote(d.bin) + " " + d.command + "; Start-Sleep -Seconds 5 }"
	return "-NoLogo -NoProfile -NonInteractive -EncodedCommand " + encodePowerShell(script)
}
func (h taskService) inspect(ctx context.Context, d serviceDefinition) (serviceState, error) {
	out, err := h.run(ctx, "schtasks", "/Query", "/FO", "CSV", "/NH")
	if err != nil {
		return serviceState{}, err
	}
	csvReader := csv.NewReader(strings.NewReader(taskText(out)))
	csvReader.FieldsPerRecord = -1
	rows, err := csvReader.ReadAll()
	if err != nil {
		return serviceState{}, err
	}
	exists := false
	for _, row := range rows {
		if len(row) > 0 && strings.EqualFold(row[0], `\`+d.label) {
			exists = true
			break
		}
	}
	if !exists {
		return serviceState{}, nil
	}
	definition, err := h.run(ctx, "schtasks", "/Query", "/TN", d.label, "/XML")
	if err != nil {
		return serviceState{}, err
	}
	command := "$ErrorActionPreference = 'Stop'; (Get-ScheduledTask -TaskPath '\\' -TaskName " + psQuote(d.label) + ").State.ToString(); " +
		"[bool](Get-CimInstance Win32_Process -Filter 'Name = ''mgrd.exe''' | Where-Object { $_.ExecutablePath -eq " + psQuote(d.bin) +
		" -and $_.CommandLine -match " + psQuote(`\s+"?`+d.command+`"?\s*$`) + " })"
	state, err := h.run(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(command))
	if err != nil {
		return serviceState{}, err
	}
	fields := strings.Fields(taskText(state))
	if len(fields) != 2 || fields[1] != "True" && fields[1] != "False" {
		return serviceState{}, fmt.Errorf("unexpected task or process state: %q", state)
	}
	return serviceState{exists: true, active: fields[0] == "Running", running: fields[1] == "True", definition: taskText(definition)}, nil
}

type scheduledTask struct {
	Actions []struct {
		Items []struct {
			XMLName          xml.Name
			Command          string
			Arguments        string
			WorkingDirectory string
		} `xml:",any"`
	} `xml:"Actions"`
	Principals []struct {
		UserID    string `xml:"UserId"`
		LogonType string
		RunLevel  string
	} `xml:"Principals>Principal"`
	Triggers []struct {
		Items []struct {
			XMLName xml.Name
			UserID  string `xml:"UserId"`
			Enabled string
		} `xml:",any"`
	} `xml:"Triggers"`
	Settings struct {
		MultipleInstancesPolicy    string
		DisallowStartIfOnBatteries string
		StopIfGoingOnBatteries     string
		ExecutionTimeLimit         string
	} `xml:"Settings"`
}

func taskOwnsArgs(d serviceDefinition, args string) bool {
	if args == taskArgs(d) {
		return true
	}
	if d.role != "github-bridge" {
		return false
	}
	const argPrefix = "-NoLogo -NoProfile -NonInteractive -EncodedCommand "
	encoded, ok := strings.CutPrefix(args, argPrefix)
	if !ok {
		return false
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(raw)%2 != 0 {
		return false
	}
	script := taskText("\xff\xfe" + string(raw))
	pathPart, ok := strings.CutPrefix(script, "$env:PI_CODING_AGENT_DIR = "+psQuote(d.profile)+"; $env:Path = '")
	if !ok {
		return false
	}
	quoted, _, ok := strings.Cut(pathPart, ";' + [Environment]::GetFolderPath('System'); ")
	if !ok {
		return false
	}
	d.ghDir = strings.ReplaceAll(quoted, "''", "'")
	return filepath.IsAbs(d.ghDir) && !strings.ContainsAny(d.ghDir, ";\r\n\x00") && args == taskArgs(d)
}

func (h taskService) owns(_ context.Context, d serviceDefinition, raw string) (bool, error) {
	raw = taskText(raw)
	dec := xml.NewDecoder(strings.NewReader(raw))
	dec.CharsetReader = func(encoding string, r io.Reader) (io.Reader, error) {
		if strings.EqualFold(encoding, "utf-16") {
			return r, nil
		}
		return nil, fmt.Errorf("unsupported task XML charset %s", encoding)
	}
	var t scheduledTask
	if err := dec.Decode(&t); err != nil {
		return false, err
	}
	if len(t.Actions) != 1 || len(t.Actions[0].Items) != 1 || len(t.Principals) != 1 || len(t.Triggers) != 1 || len(t.Triggers[0].Items) != 1 {
		return false, nil
	}
	a, p, tr := t.Actions[0].Items[0], t.Principals[0], t.Triggers[0].Items[0]
	userMatches := func(u string) bool { return strings.EqualFold(u, h.user) || strings.EqualFold(u, h.uid) }
	return a.XMLName.Local == "Exec" && strings.EqualFold(a.Command, "powershell.exe") && a.WorkingDirectory == "" && taskOwnsArgs(d, a.Arguments) && userMatches(p.UserID) && p.LogonType == "InteractiveToken" && p.RunLevel == "LeastPrivilege" && t.Settings.MultipleInstancesPolicy == "IgnoreNew" && t.Settings.DisallowStartIfOnBatteries == "false" && t.Settings.StopIfGoingOnBatteries == "false" && t.Settings.ExecutionTimeLimit == "PT0S" && tr.XMLName.Local == "LogonTrigger" && userMatches(tr.UserID) && tr.Enabled != "false", nil
}
func (h taskService) stop(ctx context.Context, d serviceDefinition) error {
	if _, err := h.run(ctx, "schtasks", "/End", "/TN", d.label); err != nil {
		return err
	}
	stop, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		s, err := h.inspect(stop, d)
		if err != nil {
			return err
		}
		if !s.active && !s.running {
			return nil
		}
		select {
		case <-stop.Done():
			return fmt.Errorf("waiting for task to stop: %w", stop.Err())
		case <-ticker.C:
		}
	}
}
func (h taskService) enable(ctx context.Context, d serviceDefinition, s serviceState, changed bool) error {
	if s.exists && changed && (s.active || s.running) {
		if err := h.stop(ctx, d); err != nil {
			return err
		}
		s.active, s.running = false, false
	}
	if !s.exists || changed {
		args := []string{"/Create", "/TN", d.label, "/XML", d.file}
		if s.exists {
			args = append(args, "/F")
		}
		if _, err := h.run(ctx, "schtasks", args...); err != nil {
			return err
		}
	}
	if _, err := h.run(ctx, "schtasks", "/Change", "/TN", d.label, "/Enable"); err != nil {
		return err
	}
	if s.active {
		return nil
	}
	_, err := h.run(ctx, "schtasks", "/Run", "/TN", d.label)
	return err
}
func (h taskService) disable(ctx context.Context, d serviceDefinition, s serviceState) error {
	if s.exists {
		if _, err := h.run(ctx, "schtasks", "/Change", "/TN", d.label, "/Disable"); err != nil {
			return err
		}
		if s.active || s.running {
			if err := h.stop(ctx, d); err != nil {
				return err
			}
		}
		if _, err := h.run(ctx, "schtasks", "/Delete", "/TN", d.label, "/F"); err != nil {
			return err
		}
	}
	return removeServiceFile(d.file)
}
func (h taskService) definition(d serviceDefinition) (serviceDefinition, serviceBackend) {
	d.file = filepath.Join(d.profile, "mgrd", d.label+"-task.xml")
	d.content = fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>%s</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>%s</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author"><Exec><Command>powershell.exe</Command><Arguments>%s</Arguments></Exec></Actions>
</Task>
`, xmlText(h.user), xmlText(h.user), taskArgs(d))
	return d, h
}
