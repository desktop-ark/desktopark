# Contributing to DesktopArk

Thanks for helping! DesktopArk is maintained by RDD Software Inc. and licensed
under the [GNU AGPL-3.0-only](LICENSE).

## Before your first pull request

- **Sign the CLA.** Every contributor signs the
  [Contributor License Agreement](CLA.md) once, before their first pull request
  is merged. You keep your copyright; the CLA lets RDD Software Inc. offer
  DesktopArk under more than one license.
- **Security issues:** please don't open a public issue for a vulnerability.
  Report it privately to the maintainers (see SECURITY.md).
- For larger changes, open an issue first so we can agree on the approach.

## Ground rules for code

These are the project's standards; reviews check for them.

**Security**
- Every route and agent endpoint authenticates the caller and enforces tenant
  isolation: every query filters by the caller's workspace.
- Anything checked on a client is checked again on the server.
- Validate all user input through the shared validators (`web/lib/validation.ts`
  on the control plane, the component's validation module elsewhere).
- Error messages sent to clients stay generic. Log the details server-side only.
- Never interpolate untrusted values into shell or PowerShell code. Use the
  component's escaping helper (e.g. `psEscape`) or pass values as data.
- No hard deletes. Rows are soft-deleted with a `deleted_at` timestamp; files in
  storage are never removed by a route.

**Limits and configuration**
- Every action has a limit (rows returned, upload size, rate). Limits live as
  named constants in the component's limits file (e.g. `web/lib/*-limits.ts`,
  `hyperv-remote-agent/limits.go`), never inline.
- Missing critical configuration fails loudly. Don't silently fall back to a
  default for secrets, URLs or security settings.
- Rate limiting goes through `web/lib/rate-limit.ts` (counted in Postgres, rules
  in `web/lib/rate-limits.ts`). No in-memory limits (the control plane can run
  serverless) and no extra services (on-prem installs have none).

**Data access**
- No queries or API calls inside loops. Batch them into one round trip.
- Log every API call with an `[API CALL]` prefix and timestamp, including how
  many rows were read or written.
- Schema changes go into `web/bigdata/def.sql`. Prefer JSONB over unbounded
  TEXT, and size VARCHARs generously.

**Code shape**
- Keep files under ~1000 lines; split by responsibility.
- Reuse existing UI components before adding new ones. Use themed confirmation
  dialogs, never the browser's `alert()` / `confirm()`.
- Long lists and tables get a max height with a scrollbar.
- New third-party code must be license-compatible with AGPL-3.0. Add it to
  `NOTICE` (and the client's `THIRD-PARTY-LICENSES.txt` if it ships in a client).
- Never commit compiled binaries or build output. Everything builds from source.

## Modifying vendored code

`FreeRDP/` and `guacamole-server/` are Apache-2.0 upstream code. If you change a
file there, add a line to its header:

    Modified by <your name or company>, <year>: <what changed>.

and list the file in `NOTICE`. Changes inside those directories stay under the
Apache License 2.0.
