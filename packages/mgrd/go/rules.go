package main

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

type object = map[string]any

type rule struct {
	Level  string `json:"level"`
	Filter object `json:"filter"`
}

var attribute = regexp.MustCompile(`^[a-z0-9]+$`)
var subscriptionName = regexp.MustCompile(`^[a-z0-9-]+$`)

func validLevel(v any) bool { return v == "low" || v == "general" || v == "urgent" }

func withinDepth(v any, depth int) bool {
	switch node := v.(type) {
	case object:
		if depth > 64 {
			return false
		}
		for _, child := range node {
			if !withinDepth(child, depth+1) {
				return false
			}
		}
	case []any:
		if depth > 64 {
			return false
		}
		for _, child := range node {
			if !withinDepth(child, depth+1) {
				return false
			}
		}
	}
	return true
}

func validFilter(v any) bool {
	f, ok := v.(object)
	if !ok || len(f) != 1 {
		return false
	}
	for op, arg := range f {
		switch op {
		case "not":
			return validFilter(arg)
		case "all", "any":
			nodes, ok := arg.([]any)
			if !ok || len(nodes) == 0 {
				return false
			}
			for _, node := range nodes {
				if !validFilter(node) {
					return false
				}
			}
		case "exact", "prefix":
			attrs, ok := arg.(object)
			if !ok || len(attrs) == 0 {
				return false
			}
			for k, v := range attrs {
				if !attribute.MatchString(k) {
					return false
				}
				switch v.(type) {
				case string:
				case nil, bool, float64:
					if op == "prefix" {
						return false
					}
				default:
					return false
				}
			}
		default:
			return false
		}
	}
	return true
}

func parseRules(v any) ([]rule, bool) {
	list, ok := v.([]any)
	if !ok || !withinDepth(list, 1) {
		return nil, false
	}
	rules := make([]rule, 0, len(list))
	for _, item := range list {
		r, _ := item.(object)
		level, _ := r["level"].(string)
		f, _ := r["filter"].(object)
		if !validLevel(level) || !validFilter(f) {
			return nil, false
		}
		rules = append(rules, rule{level, f})
	}
	return rules, true
}

func matches(f object, event object) bool {
	for op, v := range f {
		switch op {
		case "not":
			return !matches(v.(object), event)
		case "all", "any":
			for _, child := range v.([]any) {
				if matches(child.(object), event) == (op == "any") {
					return op == "any"
				}
			}
			return op == "all"
		case "exact", "prefix":
			for k, want := range v.(object) {
				actual, ok := event[k]
				if !ok {
					return false
				}
				if op == "exact" {
					if actual != want {
						return false
					}
				} else {
					s, ok := actual.(string)
					if !ok || !strings.HasPrefix(s, want.(string)) {
						return false
					}
				}
			}
			return true
		}
	}
	return false
}
func renameOwner(f object, from, to string) {
	for op, v := range f {
		switch op {
		case "not":
			renameOwner(v.(object), from, to)
		case "any", "all":
			for _, child := range v.([]any) {
				renameOwner(child.(object), from, to)
			}
		case "exact":
			attrs := v.(object)
			if attrs["owner"] == from {
				attrs["owner"] = to
			}
		}
	}
}

var timestamp = regexp.MustCompile(`^\d{4}-\d\d-\d\d[Tt]([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)$`)

const leapDays = " 1972-06-30 1972-12-31 1973-12-31 1974-12-31 1975-12-31 1976-12-31 1977-12-31 1978-12-31 1979-12-31 1981-06-30 1982-06-30 1983-06-30 1985-06-30 1987-12-31 1989-12-31 1990-12-31 1992-06-30 1993-06-30 1994-06-30 1995-12-31 1997-06-30 1998-12-31 2005-12-31 2008-12-31 2012-06-30 2015-06-30 2016-12-31 "

func validTime(v any) bool {
	s, ok := v.(string)
	if !ok || len(s) > 35 || !timestamp.MatchString(s) {
		return false
	}
	s = strings.ToUpper(s)
	leap := s[17:19] == "60"
	if leap {
		s = s[:17] + "59" + s[19:]
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return false
	}
	u := t.UTC()
	return !leap || u.Hour() == 23 && u.Minute() == 59 && strings.Contains(leapDays, " "+u.Format(time.DateOnly)+" ")
}

func validEvent(v any) bool {
	e, ok := v.(object)
	if !ok || e["specversion"] != "1.0" || !withinDepth(e, 1) {
		return false
	}
	for _, k := range []string{"source", "id", "type"} {
		if s, ok := e[k].(string); !ok || s == "" {
			return false
		}
	}
	for _, k := range []string{"subject", "datacontenttype", "dataschema"} {
		if v, present := e[k]; present {
			if _, ok := v.(string); !ok {
				return false
			}
		}
	}
	t, set := e["time"]
	return !set || validTime(t)
}

func storedRules(raw string) ([]rule, bool) {
	var v any
	if json.Unmarshal([]byte(raw), &v) != nil {
		return nil, false
	}
	return parseRules(v)
}
