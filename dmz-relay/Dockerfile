# Copyright (C) 2026 RDD Software Inc.
# SPDX-License-Identifier: AGPL-3.0-only
#
# DMZ relay, built from source. Most installs run the relay as a systemd service
# via install-relay.sh (docs/self-hosting.md, Step 4); this image is for
# container hosts.
#
# Build (context = dmz-relay/):
#   docker build -t desktopark-relay dmz-relay/
# The relay binds 127.0.0.1 by default (nginx in front). In a container, set
# RELAY_BIND=0.0.0.0 and keep the published port private to your proxy.

FROM golang:1.25-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/relay .

FROM alpine:3.22
RUN addgroup -S relay && adduser -S -G relay relay
COPY --from=build /out/relay /usr/local/bin/relay
USER relay
EXPOSE 8765
ENTRYPOINT ["relay"]
