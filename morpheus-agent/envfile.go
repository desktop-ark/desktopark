package main

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"os"
	"runtime"
	"sort"
	"strings"
)

// loadEnvFile applies KEY=VALUE lines from path to the process env.
//
// Why the agent parses its own file (instead of `source agent.env` or systemd
// EnvironmentFile): the file holds the appliance PASSWORD, and a shell or systemd would
// interpret $ & ! " ' \ and spaces in it. Here values are taken LITERALLY — everything
// after the first '=' — so a password works pasted as-is. One matching pair of surrounding
// quotes is stripped for people who quote out of habit. Lines starting with # are comments.
//
// A key that is ALREADY set in the process env wins (explicit beats file); the overridden
// key NAMES are logged (never values) so that is never silent.
//
// Refuses a file other users can read (like ssh does for private keys): it holds a credential.
func loadEnvFile(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("open env file %q: %w", path, err)
	}
	defer f.Close()

	if runtime.GOOS != "windows" {
		st, err := f.Stat()
		if err != nil {
			return fmt.Errorf("stat env file %q: %w", path, err)
		}
		if st.Mode().Perm()&0o077 != 0 {
			return fmt.Errorf("env file %q is readable by other users (mode %o) — it holds the appliance password; run: chmod 600 %s", path, st.Mode().Perm(), path)
		}
	}

	raw, err := io.ReadAll(io.LimitReader(f, MaxEnvFileBytes+1))
	if err != nil {
		return fmt.Errorf("read env file %q: %w", path, err)
	}
	if len(raw) > MaxEnvFileBytes {
		return fmt.Errorf("env file %q exceeds %d bytes", path, MaxEnvFileBytes)
	}

	var overridden []string
	sc := bufio.NewScanner(bytes.NewReader(raw))
	lineNo := 0
	for sc.Scan() {
		lineNo++
		line := strings.TrimSpace(strings.TrimSuffix(sc.Text(), "\r")) // tolerate CRLF from a Windows editor
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		key, val, ok := strings.Cut(line, "=")
		key = strings.TrimSpace(key)
		if !ok || key == "" || strings.ContainsAny(key, " \t") {
			// Don't echo the line: it may be a mangled password.
			return fmt.Errorf("env file %q line %d is not KEY=VALUE", path, lineNo)
		}
		val = unquote(strings.TrimSpace(val))
		if _, exists := os.LookupEnv(key); exists {
			overridden = append(overridden, key)
			continue
		}
		if err := os.Setenv(key, val); err != nil {
			return fmt.Errorf("set %s from env file: %w", key, err)
		}
	}
	if err := sc.Err(); err != nil {
		return fmt.Errorf("scan env file %q: %w", path, err)
	}
	if len(overridden) > 0 {
		sort.Strings(overridden)
		logLine("warn", "env file keys ignored because they are already set in the process env", map[string]any{"keys": overridden})
	}
	return nil
}

// unquote strips ONE matching pair of surrounding single or double quotes. Nothing else —
// no escapes, no expansion.
func unquote(v string) string {
	if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
		return v[1 : len(v)-1]
	}
	return v
}
