package main

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"time"
)

// ──────────────────────────── Async task (UPID) polling ────────────────────────────
//
// Proxmox's mutating calls (clone, start, stop, destroy) DON'T block — they return a
// UPID string identifying a node task, and the real work runs asynchronously on that
// node. This is the one primitive the Hyper-V agent didn't need (PowerShell was
// synchronous). waitTask polls the task to completion and turns a non-OK exit into a
// loud error, so callers get the same "it either finished or it threw" contract.

// waitTask blocks until the node task identified by upid finishes, or the poll timeout
// elapses. A task that ends with exitstatus != "OK" is a failure. node is the node the
// task runs on (the UPID encodes it, but we already know it, so we pass it explicitly).
func (c *pxClient) waitTask(ctx context.Context, node, upid string) error {
	pollCtx, cancel := context.WithTimeout(ctx, TaskPollTimeout)
	defer cancel()

	path := fmt.Sprintf("/nodes/%s/tasks/%s/status", url.PathEscape(node), url.PathEscape(upid))
	ticker := time.NewTicker(TaskPollInterval)
	defer ticker.Stop()

	for {
		var env struct {
			Data pxTaskStatus `json:"data"`
		}
		if err := c.do(pollCtx, http.MethodGet, path, nil, &env); err != nil {
			return fmt.Errorf("poll task %s: %w", upid, err)
		}
		if env.Data.Status == "stopped" {
			if env.Data.ExitStatus != "OK" {
				return fmt.Errorf("task %s failed: exitstatus=%q", upid, env.Data.ExitStatus)
			}
			return nil
		}
		select {
		case <-pollCtx.Done():
			return fmt.Errorf("task %s did not finish within %s: %w", upid, TaskPollTimeout, pollCtx.Err())
		case <-ticker.C:
		}
	}
}
