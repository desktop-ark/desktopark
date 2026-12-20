package main

import (
	"crypto/subtle"
	"net/http"
)

// requireAuth is middleware that checks X-Api-Key header. It waives the key for
// /api/health ONLY when the agent is loopback-bound (local monitoring); once the
// agent is exposed to the network, health requires the key like every other route
// so it can't be used for unauthenticated host-inventory recon / DoS.
func (a *agent) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" && !a.healthAuthRequired {
			next(w, r)
			return
		}

		provided := r.Header.Get("X-Api-Key")
		if provided == "" || subtle.ConstantTimeCompare([]byte(provided), []byte(a.apiKey)) != 1 {
			logLine("warn", "unauthorized request", map[string]any{
				"path":   r.URL.Path,
				"remote": r.RemoteAddr,
			})
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			return
		}

		next(w, r)
	}
}
