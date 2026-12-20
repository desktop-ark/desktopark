package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// ──────────────────────────── Service Bus wake doorbell ────────────────────────────
//
// Ported from proxmox-agent/servicebus.go. An OPTIONAL responsiveness layer over the poll
// loop: the agent holds an OUTBOUND long-poll on a Service Bus queue (HTTPS/443); when /web
// enqueues an action job it drops a tiny message there and the worker drains NOW.
//
//   - The message is a DOORBELL, not the job — job details live in the DB, the body is
//     ignored. Receive-and-DELETE: losing one is harmless, the poll loop is the backstop.
//   - No SDK: raw REST + an HMAC SAS token keeps the agent dependency-free.
//
// Disabled (pure polling) unless AGENT_SB_CONN is set.

// errWakeQueueNotFound: HTTP 404 — the queue doesn't exist yet. EXPECTED until the control
// plane sends its first wake for this cluster (it creates queues lazily).
var errWakeQueueNotFound = errors.New("wake queue not provisioned")

// wakeQueuePrefix is the queue-name prefix; the cluster id is appended so each cluster's
// agent long-polls its OWN queue. Defaults to "vdi-wake-" to MATCH /web's send side (every
// sendWake uses it, for Hyper-V, Proxmox and Morpheus alike) — separation is by the unique
// cluster id, never by prefix. Same logic as proxmox-agent. Override with
// AGENT_SB_QUEUE_PREFIX only if /web is configured with a matching prefix.
func wakeQueuePrefix() string {
	if p := os.Getenv("AGENT_SB_QUEUE_PREFIX"); p != "" {
		return p
	}
	return "vdi-wake-"
}

// sanitizeQueueName lowercases + maps anything outside SB's allowed set to '-'. MUST match
// the control plane's sanitizer so both sides address the same queue.
func sanitizeQueueName(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '-' || r == '_' || r == '/' {
			b.WriteRune(r)
		} else {
			b.WriteRune('-')
		}
	}
	return b.String()
}

// runWakeListener long-polls THIS cluster's wake queue and pokes wk.wake on each message.
// Blocks until ctx is cancelled. Returns immediately when AGENT_SB_CONN is unset.
func (wk *worker) runWakeListener(ctx context.Context) {
	conn := os.Getenv("AGENT_SB_CONN")
	if conn == "" {
		logLine("info", "wake listener disabled (AGENT_SB_CONN unset) — poll loop only", nil)
		return
	}
	host, keyName, key, err := parseSBConn(conn)
	if err != nil {
		logLine("error", "wake listener: invalid AGENT_SB_CONN — falling back to poll loop", map[string]any{"error": err.Error()})
		return
	}
	queue := wakeQueuePrefix() + sanitizeQueueName(wk.clusterID)
	client := &http.Client{Timeout: time.Duration(SBClientTimeoutSecs) * time.Second}
	resourceURI := fmt.Sprintf("https://%s/%s", host, queue)
	receiveURL := fmt.Sprintf("%s/messages/head?timeout=%d", resourceURI, SBReceiveTimeoutSecs)

	logLine("info", "wake listener started", map[string]any{"queue": queue, "host": host})
	backoff := time.Second
	queueMissingLogged := false
	for {
		if ctx.Err() != nil {
			return
		}
		got, err := sbReceiveOne(ctx, client, receiveURL, resourceURI, keyName, key)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if errors.Is(err, errWakeQueueNotFound) {
				if !queueMissingLogged {
					logLine("info", "wake queue not provisioned yet — the control plane creates it on the first job for this cluster; poll loop backstops until then", map[string]any{"queue": queue})
					queueMissingLogged = true
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(time.Duration(SBQueueMissingWaitSecs) * time.Second):
				}
				continue
			}
			logLine("warn", "wake listener receive error — backing off", map[string]any{"error": err.Error()})
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff *= 2
			if backoff > time.Duration(SBBackoffMaxSecs)*time.Second {
				backoff = time.Duration(SBBackoffMaxSecs) * time.Second
			}
			continue
		}
		backoff = time.Second
		queueMissingLogged = false
		if got {
			select {
			case wk.wake <- struct{}{}:
			default:
			}
		}
	}
}

// sbReceiveOne does ONE receive-and-delete long-poll: (true,nil) on a message, (false,nil)
// on the empty long-poll timeout (HTTP 204), an error otherwise.
func sbReceiveOne(ctx context.Context, client *http.Client, receiveURL, resourceURI, keyName, key string) (bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, receiveURL, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Authorization", sasToken(resourceURI, keyName, key, SBTokenTTLSecs))
	resp, err := client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated:
		return true, nil
	case http.StatusNoContent:
		return false, nil
	case http.StatusNotFound:
		return false, errWakeQueueNotFound
	default:
		return false, fmt.Errorf("service bus receive HTTP %d", resp.StatusCode)
	}
}

// parseSBConn pulls the host + SAS key out of a Service Bus connection string:
//
//	Endpoint=sb://<ns>.servicebus.windows.net/;SharedAccessKeyName=<name>;SharedAccessKey=<key>
//
// SplitN on the FIRST '=' so a base64 key containing '=' survives intact.
func parseSBConn(conn string) (host, keyName, key string, err error) {
	for _, part := range strings.Split(conn, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		kv := strings.SplitN(part, "=", 2)
		if len(kv) != 2 {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(kv[0])) {
		case "endpoint":
			h := strings.TrimPrefix(kv[1], "sb://")
			h = strings.TrimPrefix(h, "https://")
			host = strings.TrimRight(h, "/")
		case "sharedaccesskeyname":
			keyName = strings.TrimSpace(kv[1])
		case "sharedaccesskey":
			key = kv[1]
		}
	}
	if host == "" || keyName == "" || key == "" {
		return "", "", "", fmt.Errorf("connection string missing Endpoint/SharedAccessKeyName/SharedAccessKey")
	}
	return host, keyName, key, nil
}

// sasToken builds a Service Bus SAS Authorization header value for a resource URI, signed as
// `<encodedUri>\n<expiry>`.
func sasToken(resourceURI, keyName, key string, ttlSecs int64) string {
	encoded := url.QueryEscape(strings.ToLower(resourceURI))
	expiry := time.Now().Unix() + ttlSecs
	se := strconv.FormatInt(expiry, 10)
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(encoded + "\n" + se))
	sig := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	return fmt.Sprintf("SharedAccessSignature sr=%s&sig=%s&se=%s&skn=%s",
		encoded, url.QueryEscape(sig), se, url.QueryEscape(keyName))
}
