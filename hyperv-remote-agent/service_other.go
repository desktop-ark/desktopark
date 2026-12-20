//go:build !windows

package main

import "fmt"

// Non-Windows stubs so the package builds on any OS for development/CI. The agent
// only ever runs on Windows (Hyper-V hosts); service mode is a no-op elsewhere.

func runningAsService() (bool, error) { return false, nil }

func runService() {}

func installService([]string) error {
	return fmt.Errorf("the install command is only supported on Windows")
}

func uninstallService([]string) error {
	return fmt.Errorf("the uninstall command is only supported on Windows")
}
