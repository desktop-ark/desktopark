# WASM RDP route — isolated bridge service, BUILT FROM SOURCE on the target box.
# No prebuilt binaries shipped, no image to copy: `git pull` brings the FreeRDP +
# bridge source, `docker build` compiles it here. Does NOT touch guacd/relay.
#
# Build context = the desktopark repo ROOT (needs FreeRDP/ + rdp-bridge/):
#   docker build -f rdp-bridge/deploy/Dockerfile -t rdp-bridge-wasm .
# (docker-compose.yml already sets this context.)

# ---------- stage 1: build FreeRDP 3.26 + the bridge ----------
FROM ubuntu:24.04 AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential cmake ninja-build pkg-config git \
        libssl-dev zlib1g-dev libcjson-dev \
        libavcodec-dev libavutil-dev libswscale-dev \
        libasound2-dev libpulse-dev libusb-1.0-0-dev \
        libcups2-dev libpcsclite-dev libkrb5-dev libxkbcommon-dev \
    && rm -rf /var/lib/apt/lists/*

# FreeRDP source (from the repo). Reproduces the desktop-linux build config,
# but with the GUI clients off (the bridge only needs libfreerdp*-client).
COPY FreeRDP /src/FreeRDP
RUN cmake -GNinja -S /src/FreeRDP -B /src/build \
      -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON \
      -DCMAKE_INSTALL_PREFIX=/usr/local \
      -DWITH_UNICODE_BUILTIN=ON \
      -DWITH_CLIENT=ON -DWITH_CLIENT_SDL=OFF -DWITH_CLIENT_CHANNELS=ON \
      -DWITH_SERVER=OFF -DWITH_SAMPLE=OFF \
      -DWITH_FFMPEG=ON -DWITH_SWSCALE=ON \
      -DWITH_GFX_H264=ON \
      -DWITH_CAIRO=OFF -DWITH_X11=OFF -DWITH_WAYLAND=OFF -DWITH_WEBVIEW=OFF \
      -DWITH_FUSE=OFF \
      -DWITH_ALSA=ON -DWITH_PULSE=ON \
      -DWITH_SIMD=ON -DWITH_KRB5=OFF \
    && cmake --build /src/build \
    && cmake --install /src/build \
    && ldconfig

# Build the bridge against the freshly-installed FreeRDP (/usr/local).
COPY rdp-bridge /src/rdp-bridge
RUN cd /src/rdp-bridge \
    && gcc -std=gnu11 -O2 -Wall -pthread \
        -I/usr/local/include/freerdp3 -I/usr/local/include/winpr3 \
        -DNONAMELESSUNION -D_FILE_OFFSET_BITS=64 -DWINPR_DEFINE_ATTR_NODISCARD \
        bridge.c tf_channels.c \
        -L/usr/local/lib -Wl,-rpath,/usr/local/lib \
        -lfreerdp-client3 -lfreerdp3 -lwinpr3 \
        -o /usr/local/bin/rdp-bridge

# ---------- stage 2: slim runtime ----------
FROM ubuntu:24.04
# Exactly the runtime libs our built FreeRDP links (ffmpeg, alsa, pulse, cups,
# usb, cjson) + nodejs for the WS service. We supply our own FreeRDP .so, so no
# distro FreeRDP is installed.
RUN apt-get update && apt-get install -y --no-install-recommends \
        libssl3 zlib1g libcjson1 libusb-1.0-0 libcups2 \
        libasound2t64 libpulse0 \
        libavcodec60 libavutil58 libswscale7 libswresample4 \
        nodejs npm ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /usr/local/lib/libfreerdp3.so.3* \
                    /usr/local/lib/libwinpr3.so.3* \
                    /usr/local/lib/libfreerdp-client3.so.3* \
                    /usr/lib/x86_64-linux-gnu/
COPY --from=builder /usr/local/bin/rdp-bridge /usr/local/bin/rdp-bridge
RUN ldconfig && ( ldd /usr/local/bin/rdp-bridge | grep -q 'not found' \
      && { echo 'MISSING LIBS:'; ldd /usr/local/bin/rdp-bridge | grep 'not found'; exit 1; } \
      || echo 'bridge libs OK' )

WORKDIR /app
COPY rdp-bridge/deploy/bridge-service.js /app/
COPY rdp-bridge/deploy/web /app/web
RUN npm install --no-save ws@8

EXPOSE 8090
CMD ["node", "/app/bridge-service.js"]
