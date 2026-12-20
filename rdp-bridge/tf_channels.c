/**
 * FreeRDP: A Remote Desktop Protocol Implementation
 * Sample Client Channels
 *
 * Copyright 2018 Armin Novak <armin.novak@thincast.com>
 * Copyright 2018 Thincast Technologies GmbH
 * Modified by RDD Software Inc., 2026: derived from FreeRDP client/Sample/tf_channels.c; extended with graphics, audio and input channel handling for rdp-bridge.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#include <freerdp/config.h>

#include <winpr/assert.h>
#include <freerdp/gdi/gfx.h>

#include <freerdp/client/rdpei.h>
#include <freerdp/client/rail.h>
#include <freerdp/client/cliprdr.h>
#include <freerdp/client/rdpgfx.h>
#include <freerdp/client/encomsp.h>
#include <freerdp/channels/rdpgfx.h>
#include <freerdp/input.h>
#include <freerdp/client/rdpsnd.h>
#include <freerdp/client/audin.h>
#include <freerdp/codec/audio.h>
#include <freerdp/addin.h>
#include <freerdp/client/channels.h>

#include <pthread.h>

#include <winpr/synch.h>
#include <winpr/sysinfo.h>
#include <winpr/string.h>

#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <unistd.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <stdio.h>

#include "tf_channels.h"
#include "tf_freerdp.h"

#define TAG FREERDP_TAG("bridge")

/* ---- Path B bridge: stream encoded GFX events to a local sink socket ---- */
/* Wire message: [u32 msgLen LE][u8 type][payload].  Types:
 *  1 CreateSurface : u16 surfaceId, u16 w, u16 h, u8 fmt
 *  2 MapToOutput   : u16 surfaceId, u32 outX, u32 outY
 *  3 SurfaceCommand: u16 surfaceId, u16 codecId, u16 left, u16 top, u16 w, u16 h, [encoded data]
 *  4 StartFrame    : u32 frameId
 *  5 EndFrame      : u32 frameId
 *  6 DeleteSurface : u16 surfaceId
 */

static int g_sink_fd = -1;
static UINT64 g_tile_count = 0;

static void put_u16(uint8_t* b, uint16_t v) { b[0] = (uint8_t)v; b[1] = (uint8_t)(v >> 8); }
static void put_u32(uint8_t* b, uint32_t v)
{ b[0] = (uint8_t)v; b[1] = (uint8_t)(v >> 8); b[2] = (uint8_t)(v >> 16); b[3] = (uint8_t)(v >> 24); }

static int write_all(const uint8_t* p, size_t len)
{
	size_t off = 0;
	while (off < len)
	{
		ssize_t n = write(g_sink_fd, p + off, len - off);
		if (n <= 0) { if (errno == EINTR) continue; g_sink_fd = -1; return -1; }
		off += (size_t)n;
	}
	return 0;
}

static pthread_mutex_t g_send_mtx = PTHREAD_MUTEX_INITIALIZER;

static void bridge_send(uint8_t type, const uint8_t* hdr, uint32_t hdrLen, const uint8_t* data,
                        uint32_t dataLen)
{
	if (g_sink_fd < 0)
		return;
	/* GFX (DVC thread) and audio (rdpsnd thread) both write here — serialize. */
	pthread_mutex_lock(&g_send_mtx);
	uint8_t prefix[5];
	put_u32(prefix, 1 + hdrLen + dataLen);
	prefix[4] = type;
	if (write_all(prefix, 5) == 0 && (!hdrLen || write_all(hdr, hdrLen) == 0))
		(void)(!dataLen || write_all(data, dataLen) == 0);
	pthread_mutex_unlock(&g_send_mtx);
}

static void bridge_sink_connect(void)
{
	const char* ps = getenv("BRIDGE_SINK_PORT");
	if (!ps) { WLog_WARN(TAG, "[sink] BRIDGE_SINK_PORT unset — streaming disabled"); return; }
	int fd = socket(AF_INET, SOCK_STREAM, 0);
	if (fd < 0) return;
	struct sockaddr_in a;
	memset(&a, 0, sizeof(a));
	a.sin_family = AF_INET;
	a.sin_port = htons((uint16_t)atoi(ps));
	inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
	if (connect(fd, (struct sockaddr*)&a, sizeof(a)) != 0)
	{ close(fd); WLog_ERR(TAG, "[sink] connect 127.0.0.1:%s failed", ps); return; }
	g_sink_fd = fd;
	WLog_INFO(TAG, "[sink] streaming GFX -> 127.0.0.1:%s", ps);
}

/* ---- reverse channel: read input from the sink socket, inject into RDP ----
 * Input wire (fanout -> bridge): [u32 len][u8 type][payload]
 *   10 Mouse : u16 flags(PTR_FLAGS_*), u16 x, u16 y
 *   11 Key   : u16 flags(KBD_FLAGS_*), u16 scancode
 *   22 FrameAck : u32 frameId — browser painted this frame; drives adaptive pacing
 */
static rdpInput* g_input = NULL;
static rdpContext* g_context = NULL;
static RdpgfxClientContext* g_gfx = NULL;
/* Adaptive pacing state: once the browser sends its first type-22 ack, the
 * server's frame production is clocked by actual browser consumption (like the
 * native client's render-clocked acks). Until then, legacy sleep pacing. */
static volatile int g_browser_acks = 0;
static UINT64 g_acks_sent = 0;

/* audin (mic) device state — fed by browser mic PCM via the input reader */
typedef struct
{
	IAudinDevice iface;
	AudinReceive receive;
	void* userData;
	AUDIO_FORMAT format;
	int haveFormat, active;
} BridgeAudinDevice;
static BridgeAudinDevice* g_audin = NULL;

static int read_all_fd(int fd, uint8_t* buf, size_t len)
{
	size_t off = 0;
	while (off < len)
	{
		ssize_t n = read(fd, buf + off, len - off);
		if (n == 0) return -1;
		if (n < 0) { if (errno == EINTR) continue; return -1; }
		off += (size_t)n;
	}
	return 0;
}
static uint16_t get_u16(const uint8_t* b) { return (uint16_t)(b[0] | (b[1] << 8)); }
static uint32_t get_u32(const uint8_t* b)
{ return (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) | ((uint32_t)b[3] << 24); }

/* We own the GFX frame-ack (channel auto-ack disabled in bridge_gfx_on_open).
 * Ack timing is the RDP flow-control signal: the server keeps only a small
 * window of unacked frames in flight, so acking on browser consumption makes
 * the server adapt its frame rate to real end-to-end throughput.
 *
 * Each frame must be acked EXACTLY once: during the legacy->adaptive
 * transition the bridge has already self-acked frames the browser is still
 * painting, and a second ack for the same frame makes the server's in-flight
 * accounting go negative -> it resets the connection. frameIds are a
 * monotonically increasing server sequence, so "at or below the last acked
 * id" == already acked. The mutex also serializes the two ack call sites
 * (DVC thread in legacy mode, input reader in adaptive mode). */
static pthread_mutex_t g_ack_mtx = PTHREAD_MUTEX_INITIALIZER;
static uint32_t g_last_acked_frame = 0;
static int g_have_acked = 0;

/* CREDIT-WINDOW PACING — the browser-shaped version of what the native client
 * does implicitly. sdl-freerdp acks the moment a frame is DECODED (channel
 * thread, ~ms), so a few frames are always pipelined between server and
 * client and acks stream back continuously. A browser can't reproduce that:
 * decode+paint runs on a contended main thread, so paint-clocked acks arrive
 * late/jittery and the server's small unacked window throttles production
 * (steady ~25fps chop). Pure fixed-rate acking (legacy) is smooth but blind —
 * queues bloat when the browser truly can't keep up.
 * Hybrid: ack EndFrame IMMEDIATELY (server streams at full rate) while the
 * browser is at most BRIDGE_MAX_INFLIGHT paints behind; past that, park acks
 * until a paint-credit (wire type 22) arrives. Healthy = desktop-identical
 * pipelining; struggling = real backpressure instead of buffer bloat. */
#define ACK_RING 128
static uint32_t g_ack_queue[ACK_RING]; /* frames parked awaiting a paint-credit */
static int g_ackq_head = 0, g_ackq_len = 0;
static int g_outstanding = 0; /* acked to server, not yet painted by browser */

static int bridge_max_inflight(void)
{
	static int v = -1;
	if (v < 0)
	{
		const char* e = getenv("BRIDGE_MAX_INFLIGHT");
		v = e ? atoi(e) : 4;
		if (v < 1) v = 1;
		if (v > 32) v = 32;
	}
	return v;
}

/* Send one ack, exactly once per frame (a duplicate ack corrupts the server's
 * in-flight accounting -> connection reset; frameIds are a monotonic server
 * sequence, so <= last-acked == already acked). Assumes g_ack_mtx held. */
static void bridge_ack_locked(uint32_t frameId)
{
	RdpgfxClientContext* gfx = g_gfx;
	if (!gfx || !gfx->FrameAcknowledge)
		return;
	if (g_have_acked && frameId <= g_last_acked_frame)
		return;
	g_have_acked = 1;
	g_last_acked_frame = frameId;
	RDPGFX_FRAME_ACKNOWLEDGE_PDU ack = { 0 };
	ack.frameId = frameId;
	ack.totalFramesDecoded = (UINT32)++g_acks_sent;
	ack.queueDepth = QUEUE_DEPTH_UNAVAILABLE;
	(void)gfx->FrameAcknowledge(gfx, &ack);
}

static void bridge_send_gfx_ack(uint32_t frameId)
{
	pthread_mutex_lock(&g_ack_mtx);
	bridge_ack_locked(frameId);
	pthread_mutex_unlock(&g_ack_mtx);
}

/* EndFrame arrived (DVC thread): ack now if the browser is keeping up,
 * else park until a paint-credit frees a slot. */
static void bridge_pace_end_frame(uint32_t frameId)
{
	pthread_mutex_lock(&g_ack_mtx);
	if (g_ackq_len == 0 && g_outstanding < bridge_max_inflight())
	{
		g_outstanding++;
		bridge_ack_locked(frameId);
	}
	else if (g_ackq_len < ACK_RING)
	{
		g_ack_queue[(g_ackq_head + g_ackq_len) % ACK_RING] = frameId;
		g_ackq_len++;
	}
	else /* ring full (browser gone?) — fail open rather than stall the session */
	{
		g_outstanding++;
		bridge_ack_locked(frameId);
	}
	pthread_mutex_unlock(&g_ack_mtx);
}

/* Browser painted a frame (input thread): one credit; flush parked acks. */
static void bridge_pace_credit(void)
{
	pthread_mutex_lock(&g_ack_mtx);
	if (g_outstanding > 0)
		g_outstanding--;
	while (g_ackq_len > 0 && g_outstanding < bridge_max_inflight())
	{
		const uint32_t f = g_ack_queue[g_ackq_head];
		g_ackq_head = (g_ackq_head + 1) % ACK_RING;
		g_ackq_len--;
		g_outstanding++;
		bridge_ack_locked(f);
	}
	pthread_mutex_unlock(&g_ack_mtx);
}

/* ---- clipboard: plain text (CF_UNICODETEXT) in both directions ----
 * Wire: 50 ClipText bridge->browser : utf8 bytes (remote copied something)
 *       51 ClipText browser->bridge : utf8 bytes (local clipboard to paste)
 * Text only — no files, no images. Contents are NEVER logged, only sizes.
 * Must stay under the input reader's 64 KiB message buffer (see input_reader),
 * so the browser caps at the same number (WASM_CLIPBOARD_MAX_BYTES). */
#ifndef CF_UNICODETEXT
#define CF_UNICODETEXT 13
#endif
#define BRIDGE_CLIP_MAX_BYTES (60 * 1024)

static CliprdrClientContext* g_clip = NULL;
static pthread_mutex_t g_clip_mtx = PTHREAD_MUTEX_INITIALIZER;
static BYTE* g_clip_local = NULL;   /* browser text as UTF-16LE incl. NUL — served on request */
static size_t g_clip_local_len = 0; /* bytes */

static UINT bridge_clip_send_format_list(CliprdrClientContext* clip, BOOL haveText)
{
	CLIPRDR_FORMAT fmt = { CF_UNICODETEXT, NULL };
	CLIPRDR_FORMAT_LIST list = { 0 };
	list.common.msgType = CB_FORMAT_LIST;
	list.numFormats = haveText ? 1 : 0;
	list.formats = haveText ? &fmt : NULL;
	return clip->ClientFormatList(clip, &list);
}

static UINT bridge_clip_monitor_ready(CliprdrClientContext* clip, const CLIPRDR_MONITOR_READY* p)
{
	WINPR_UNUSED(p);
	CLIPRDR_GENERAL_CAPABILITY_SET general = { 0 };
	general.capabilitySetType = CB_CAPSTYPE_GENERAL;
	general.capabilitySetLength = CB_CAPSTYPE_GENERAL_LEN;
	general.version = CB_CAPS_VERSION_2;
	general.generalFlags = CB_USE_LONG_FORMAT_NAMES;
	CLIPRDR_CAPABILITIES caps = { 0 };
	caps.cCapabilitiesSets = 1;
	caps.capabilitySets = (CLIPRDR_CAPABILITY_SET*)&general;
	UINT rc = clip->ClientCapabilities(clip, &caps);
	if (rc != CHANNEL_RC_OK)
		return rc;
	/* The initial format list is mandatory; advertise text if the browser already sent some. */
	pthread_mutex_lock(&g_clip_mtx);
	const BOOL have = g_clip_local != NULL;
	pthread_mutex_unlock(&g_clip_mtx);
	WLog_INFO(TAG, "[clip] monitor ready — clipboard active");
	return bridge_clip_send_format_list(clip, have);
}

static UINT bridge_clip_server_caps(CliprdrClientContext* clip, const CLIPRDR_CAPABILITIES* p)
{
	WINPR_UNUSED(clip);
	WINPR_UNUSED(p);
	return CHANNEL_RC_OK;
}

/* Remote copied something: ack the list, then ask for its text (if it has any). */
static UINT bridge_clip_server_format_list(CliprdrClientContext* clip, const CLIPRDR_FORMAT_LIST* p)
{
	CLIPRDR_FORMAT_LIST_RESPONSE resp = { 0 };
	resp.common.msgType = CB_FORMAT_LIST_RESPONSE;
	resp.common.msgFlags = CB_RESPONSE_OK;
	UINT rc = clip->ClientFormatListResponse(clip, &resp);
	if (rc != CHANNEL_RC_OK || !p)
		return rc;
	/* The remote owns the clipboard now (text or not), so our stored text is stale.
	 * Forget it, or the browser re-sending that same text would be mistaken for
	 * "unchanged" and the remote would keep pasting its own newer content. */
	pthread_mutex_lock(&g_clip_mtx);
	free(g_clip_local);
	g_clip_local = NULL;
	g_clip_local_len = 0;
	pthread_mutex_unlock(&g_clip_mtx);
	for (UINT32 i = 0; i < p->numFormats; i++)
	{
		if (p->formats[i].formatId == CF_UNICODETEXT)
		{
			CLIPRDR_FORMAT_DATA_REQUEST req = { 0 };
			req.common.msgType = CB_FORMAT_DATA_REQUEST;
			req.requestedFormatId = CF_UNICODETEXT;
			return clip->ClientFormatDataRequest(clip, &req);
		}
	}
	return CHANNEL_RC_OK;
}

static UINT bridge_clip_server_format_list_response(CliprdrClientContext* clip,
                                                    const CLIPRDR_FORMAT_LIST_RESPONSE* p)
{
	WINPR_UNUSED(clip);
	WINPR_UNUSED(p);
	return CHANNEL_RC_OK;
}

/* Remote is pasting: hand it the browser's text, or FAIL if we have none. */
static UINT bridge_clip_server_data_request(CliprdrClientContext* clip,
                                            const CLIPRDR_FORMAT_DATA_REQUEST* p)
{
	CLIPRDR_FORMAT_DATA_RESPONSE resp = { 0 };
	resp.common.msgType = CB_FORMAT_DATA_RESPONSE;
	pthread_mutex_lock(&g_clip_mtx);
	BYTE* copy = NULL;
	if (p && p->requestedFormatId == CF_UNICODETEXT && g_clip_local)
	{
		copy = (BYTE*)malloc(g_clip_local_len);
		if (copy)
		{
			memcpy(copy, g_clip_local, g_clip_local_len);
			resp.common.dataLen = (UINT32)g_clip_local_len;
		}
	}
	pthread_mutex_unlock(&g_clip_mtx);
	resp.common.msgFlags = copy ? CB_RESPONSE_OK : CB_RESPONSE_FAIL;
	resp.requestedFormatData = copy;
	const UINT rc = clip->ClientFormatDataResponse(clip, &resp);
	free(copy);
	return rc;
}

/* Remember `utf8` as the current shared text (UTF-16LE). Returns 1 if it CHANGED.
 * Both directions store here so a remote copy echoed back by the browser's
 * focus-sync is recognized as "same text" and not re-advertised. */
static int bridge_clip_store(const char* utf8, size_t len)
{
	size_t wlen = 0;
	WCHAR* w = ConvertUtf8NToWCharAlloc(utf8, len, &wlen);
	if (!w)
		return 0;
	const size_t bytes = (wlen + 1) * sizeof(WCHAR); /* include the NUL the remote expects */
	pthread_mutex_lock(&g_clip_mtx);
	const int same = g_clip_local && g_clip_local_len == bytes && memcmp(g_clip_local, w, bytes) == 0;
	if (same)
		free(w);
	else
	{
		free(g_clip_local);
		g_clip_local = (BYTE*)w;
		g_clip_local_len = bytes;
	}
	pthread_mutex_unlock(&g_clip_mtx);
	return !same;
}

/* Remote answered our request: forward the text to the browser (capped, UTF-8). */
static UINT bridge_clip_server_data_response(CliprdrClientContext* clip,
                                             const CLIPRDR_FORMAT_DATA_RESPONSE* p)
{
	WINPR_UNUSED(clip);
	if (!p || !(p->common.msgFlags & CB_RESPONSE_OK) || !p->requestedFormatData ||
	    p->common.dataLen < sizeof(WCHAR))
		return CHANNEL_RC_OK;
	size_t utf8len = 0;
	char* utf8 = ConvertWCharNToUtf8Alloc((const WCHAR*)p->requestedFormatData,
	                                      p->common.dataLen / sizeof(WCHAR), &utf8len);
	if (!utf8)
		return CHANNEL_RC_OK;
	utf8len = strnlen(utf8, utf8len); /* drop the trailing NUL(s) */
	if (utf8len > BRIDGE_CLIP_MAX_BYTES)
	{
		utf8len = BRIDGE_CLIP_MAX_BYTES;
		while (utf8len > 0 && ((uint8_t)utf8[utf8len] & 0xC0) == 0x80)
			utf8len--; /* never cut a multi-byte character in half */
	}
	if (utf8len > 0)
	{
		bridge_clip_store(utf8, utf8len);
		bridge_send(50, NULL, 0, (const uint8_t*)utf8, (uint32_t)utf8len);
		WLog_INFO(TAG, "[clip] remote -> browser %" PRIuz " bytes", utf8len);
	}
	free(utf8);
	return CHANNEL_RC_OK;
}

static UINT bridge_clip_lock(CliprdrClientContext* clip, const CLIPRDR_LOCK_CLIPBOARD_DATA* p)
{
	WINPR_UNUSED(clip);
	WINPR_UNUSED(p);
	return CHANNEL_RC_OK;
}

static UINT bridge_clip_unlock(CliprdrClientContext* clip, const CLIPRDR_UNLOCK_CLIPBOARD_DATA* p)
{
	WINPR_UNUSED(clip);
	WINPR_UNUSED(p);
	return CHANNEL_RC_OK;
}

/* Browser sent its clipboard text (input thread): store + advertise it, so the
 * remote's next paste requests it from us. */
static void bridge_clip_from_browser(const uint8_t* utf8, size_t len)
{
	if (len == 0 || len > BRIDGE_CLIP_MAX_BYTES)
		return;
	if (!bridge_clip_store((const char*)utf8, len))
		return; /* unchanged — nothing to advertise */
	CliprdrClientContext* clip = g_clip;
	if (clip && clip->ClientFormatList)
		(void)bridge_clip_send_format_list(clip, TRUE);
	WLog_INFO(TAG, "[clip] browser -> remote %" PRIuz " bytes", len);
}

static void* input_reader(void* arg)
{
	int fd = (int)(intptr_t)arg;
	uint8_t lenb[4];
	static uint8_t msg[65536]; /* large enough for mic PCM chunks */
	for (;;)
	{
		if (read_all_fd(fd, lenb, 4) != 0) break;
		uint32_t len = lenb[0] | (lenb[1] << 8) | (lenb[2] << 16) | ((uint32_t)lenb[3] << 24);
		if (len < 1 || len > sizeof(msg)) break;
		if (read_all_fd(fd, msg, len) != 0) break;
		uint8_t type = msg[0];
		if (type == 21)
		{
			/* mic PCM from the browser -> audin channel -> server */
			if (g_audin && g_audin->active && g_audin->receive && g_audin->haveFormat)
				g_audin->receive(&g_audin->format, msg + 1, len - 1, g_audin->userData);
			continue;
		}
		if (type == 22 && len >= 5)
		{
			/* browser painted a frame -> one pacing credit */
			if (!g_browser_acks)
			{
				g_browser_acks = 1;
				WLog_INFO(TAG, "[pace] browser paint-credits active — credit-window pacing on (max inflight %d)",
				          bridge_max_inflight());
			}
			bridge_pace_credit();
			continue;
		}
		if (type == 51)
		{
			/* browser clipboard text -> remote paste */
			bridge_clip_from_browser(msg + 1, len - 1);
			continue;
		}
		if (!g_input) continue;
		if (type == 10 && len >= 7)
			freerdp_input_send_mouse_event(g_input, get_u16(msg + 1), get_u16(msg + 3), get_u16(msg + 5));
		else if (type == 11 && len >= 5)
			freerdp_input_send_keyboard_event(g_input, get_u16(msg + 1), (UINT8)get_u16(msg + 3));
		else if (type == 20 && g_context && g_context->update && g_context->update->RefreshRect)
		{
			/* keyframe-on-join: ask the server to resend the full screen so a newly
			 * connected browser's fresh Progressive context has a keyframe. */
			UINT32 w = freerdp_settings_get_uint32(g_context->settings, FreeRDP_DesktopWidth);
			UINT32 h = freerdp_settings_get_uint32(g_context->settings, FreeRDP_DesktopHeight);
			if (!w) w = 1600;
			if (!h) h = 900;
			RECTANGLE_16 area = { 0, 0, (UINT16)(w - 1), (UINT16)(h - 1) };
			g_context->update->RefreshRect(g_context, 1, &area);
			WLog_INFO(TAG, "[input] keyframe refresh requested (%ux%u)", w, h);
		}
	}
	WLog_INFO(TAG, "[input] reader exited");
	return NULL;
}

static UINT bridge_create_surface(RdpgfxClientContext* c, const RDPGFX_CREATE_SURFACE_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	uint8_t b[7];
	put_u16(b, (uint16_t)p->surfaceId); put_u16(b + 2, p->width); put_u16(b + 4, p->height);
	b[6] = (uint8_t)p->pixelFormat;
	bridge_send(1, b, 7, NULL, 0);
	WLog_INFO(TAG, "[GFX] CreateSurface id=%" PRIu16 " %" PRIu16 "x%" PRIu16, p->surfaceId,
	          p->width, p->height);
	return CHANNEL_RC_OK;
}

static UINT bridge_map_output(RdpgfxClientContext* c, const RDPGFX_MAP_SURFACE_TO_OUTPUT_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	uint8_t b[10];
	put_u16(b, (uint16_t)p->surfaceId); put_u32(b + 2, p->outputOriginX); put_u32(b + 6, p->outputOriginY);
	bridge_send(2, b, 10, NULL, 0);
	return CHANNEL_RC_OK;
}

static UINT bridge_start_frame(RdpgfxClientContext* c, const RDPGFX_START_FRAME_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	uint8_t b[4]; put_u32(b, p->frameId);
	bridge_send(4, b, 4, NULL, 0);
	return CHANNEL_RC_OK;
}

static UINT32 bridge_max_fps(void)
{
	static int fps = -1;
	if (fps < 0)
	{
		const char* e = getenv("BRIDGE_MAX_FPS");
		fps = e ? atoi(e) : 20;
		if (fps < 1) fps = 1;
		if (fps > 120) fps = 120;
	}
	return (UINT32)fps;
}

static UINT bridge_end_frame(RdpgfxClientContext* c, const RDPGFX_END_FRAME_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	/* Forward EndFrame to the browser first so its paint isn't delayed by pacing. */
	uint8_t b[4]; put_u32(b, p->frameId);
	bridge_send(5, b, 4, NULL, 0);

	/* Pacing. Channel auto-ack is disabled (bridge_gfx_on_open), so the ack is
	 * ours to send and its timing is the flow-control signal.
	 *  - Credit mode (browser sends type-22 paint-credits): ack immediately
	 *    while the browser is within the inflight window, park otherwise.
	 *  - Legacy mode (viewer predates credits): keep the old fixed cadence —
	 *    sleep to BRIDGE_MAX_FPS, then self-ack. Without any cap the host
	 *    free-runs and saturates the tunnel. */
	if (g_browser_acks)
	{
		bridge_pace_end_frame(p->frameId);
	}
	else
	{
		static UINT64 last_ms = 0;
		const UINT32 min_iv = 1000 / bridge_max_fps();
		const UINT64 now = GetTickCount64();
		if (last_ms && (now - last_ms) < min_iv)
			Sleep((DWORD)(min_iv - (now - last_ms)));
		last_ms = GetTickCount64();
		bridge_send_gfx_ack(p->frameId);
	}
	return CHANNEL_RC_OK;
}

/* Called by the rdpgfx channel when the DVC opens, before caps advertise.
 * Disabling send_frame_acks makes the channel skip its auto-ack after
 * EndFrame — we send acks ourselves (browser-driven, or legacy self-ack). */
static UINT bridge_gfx_on_open(RdpgfxClientContext* context, BOOL* do_caps_advertise,
                               BOOL* send_frame_acks)
{
	WINPR_UNUSED(context);
	if (do_caps_advertise)
		*do_caps_advertise = TRUE;
	if (send_frame_acks)
		*send_frame_acks = FALSE;
	WLog_INFO(TAG, "[pace] GFX open — channel auto-ack off, bridge owns frame-acks");
	return CHANNEL_RC_OK;
}

static UINT bridge_delete_surface(RdpgfxClientContext* c, const RDPGFX_DELETE_SURFACE_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	uint8_t b[2]; put_u16(b, (uint16_t)p->surfaceId);
	bridge_send(6, b, 2, NULL, 0);
	return CHANNEL_RC_OK;
}

/* GFX compositing ops -> forward to browser (which does the pixel copies).
 * Wire types: 7 SolidFill, 8 SurfaceToCache, 9 CacheToSurface, 12 SurfaceToSurface.
 * RECTANGLE_16 right/bottom are exclusive. */
static UINT bridge_solid_fill(RdpgfxClientContext* c, const RDPGFX_SOLID_FILL_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	uint8_t hdr[8];
	put_u16(hdr, (uint16_t)p->surfaceId);
	hdr[2] = p->fillPixel.B; hdr[3] = p->fillPixel.G; hdr[4] = p->fillPixel.R; hdr[5] = p->fillPixel.XA;
	put_u16(hdr + 6, p->fillRectCount);
	uint32_t dlen = (uint32_t)p->fillRectCount * 8;
	uint8_t* data = dlen ? (uint8_t*)malloc(dlen) : NULL;
	for (UINT16 i = 0; i < p->fillRectCount; i++)
	{
		uint8_t* d = data + i * 8;
		put_u16(d, p->fillRects[i].left); put_u16(d + 2, p->fillRects[i].top);
		put_u16(d + 4, p->fillRects[i].right); put_u16(d + 6, p->fillRects[i].bottom);
	}
	bridge_send(7, hdr, 8, data, dlen);
	free(data);
	return CHANNEL_RC_OK;
}
static UINT bridge_surface_to_cache(RdpgfxClientContext* c, const RDPGFX_SURFACE_TO_CACHE_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	uint8_t hdr[12];
	put_u16(hdr, (uint16_t)p->surfaceId); put_u16(hdr + 2, p->cacheSlot);
	put_u16(hdr + 4, p->rectSrc.left); put_u16(hdr + 6, p->rectSrc.top);
	put_u16(hdr + 8, p->rectSrc.right); put_u16(hdr + 10, p->rectSrc.bottom);
	bridge_send(8, hdr, 12, NULL, 0);
	return CHANNEL_RC_OK;
}
static UINT bridge_cache_to_surface(RdpgfxClientContext* c, const RDPGFX_CACHE_TO_SURFACE_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	uint8_t hdr[6];
	put_u16(hdr, p->cacheSlot); put_u16(hdr + 2, (uint16_t)p->surfaceId); put_u16(hdr + 4, p->destPtsCount);
	uint32_t dlen = (uint32_t)p->destPtsCount * 4;
	uint8_t* data = dlen ? (uint8_t*)malloc(dlen) : NULL;
	for (UINT16 i = 0; i < p->destPtsCount; i++)
	{ put_u16(data + i * 4, p->destPts[i].x); put_u16(data + i * 4 + 2, p->destPts[i].y); }
	bridge_send(9, hdr, 6, data, dlen);
	free(data);
	return CHANNEL_RC_OK;
}
static UINT bridge_surface_to_surface(RdpgfxClientContext* c, const RDPGFX_SURFACE_TO_SURFACE_PDU* p)
{
	WINPR_UNUSED(c);
	if (!p) return CHANNEL_RC_OK;
	uint8_t hdr[14];
	put_u16(hdr, p->surfaceIdSrc); put_u16(hdr + 2, p->surfaceIdDest);
	put_u16(hdr + 4, p->rectSrc.left); put_u16(hdr + 6, p->rectSrc.top);
	put_u16(hdr + 8, p->rectSrc.right); put_u16(hdr + 10, p->rectSrc.bottom);
	put_u16(hdr + 12, p->destPtsCount);
	uint32_t dlen = (uint32_t)p->destPtsCount * 4;
	uint8_t* data = dlen ? (uint8_t*)malloc(dlen) : NULL;
	for (UINT16 i = 0; i < p->destPtsCount; i++)
	{ put_u16(data + i * 4, p->destPts[i].x); put_u16(data + i * 4 + 2, p->destPts[i].y); }
	bridge_send(12, hdr, 14, data, dlen);
	free(data);
	return CHANNEL_RC_OK;
}

static UINT bridge_surface_command(RdpgfxClientContext* c, const RDPGFX_SURFACE_COMMAND* cmd)
{
	WINPR_UNUSED(c);
	if (!cmd) return CHANNEL_RC_OK;
	uint8_t hdr[16];
	put_u16(hdr, (uint16_t)cmd->surfaceId); put_u16(hdr + 2, (uint16_t)cmd->codecId);
	put_u16(hdr + 4, (uint16_t)cmd->left); put_u16(hdr + 6, (uint16_t)cmd->top);
	put_u16(hdr + 8, (uint16_t)cmd->width); put_u16(hdr + 10, (uint16_t)cmd->height);
	put_u32(hdr + 12, cmd->format);
	bridge_send(3, hdr, 16, cmd->data, cmd->length);
	static UINT64 codec_hist[16] = { 0 };
	codec_hist[cmd->codecId & 0x0F]++;
	if ((++g_tile_count % 100) == 0)
		WLog_INFO(TAG, "[GFX] tiles=%" PRIu64 " codecs: PROG=%" PRIu64 " CLEAR=%" PRIu64
		          " PLANAR=%" PRIu64 " UNCOMPRESSED=%" PRIu64 " AVC420=%" PRIu64 " AVC444=%" PRIu64,
		          g_tile_count, codec_hist[0x09], codec_hist[0x08], codec_hist[0x0A],
		          codec_hist[0x00], codec_hist[0x0B], codec_hist[0x0E]);
	return CHANNEL_RC_OK;
}

/* ---- audio OUT: custom rdpsnd device forwards decoded PCM to the browser ----
 * FreeRDP does format negotiation + decode; we tap Play(). Wire (bridge->browser):
 *   30 AudioFormat: u32 sampleRate, u16 channels, u16 bits
 *   31 AudioData  : raw PCM (interleaved 16-bit LE) */
typedef struct
{
	rdpsndDevicePlugin device;
	UINT32 rate;
	UINT16 channels, bits;
} BridgeSndDevice;

static BOOL bsnd_format_supported(rdpsndDevicePlugin* d, const AUDIO_FORMAT* f)
{ WINPR_UNUSED(d); return f && f->wFormatTag == WAVE_FORMAT_PCM; }
static BOOL bsnd_open(rdpsndDevicePlugin* d, const AUDIO_FORMAT* f, UINT32 latency)
{
	WINPR_UNUSED(latency);
	BridgeSndDevice* b = (BridgeSndDevice*)d;
	if (f) { b->rate = f->nSamplesPerSec; b->channels = f->nChannels; b->bits = f->wBitsPerSample; }
	uint8_t hdr[8];
	put_u32(hdr, b->rate); put_u16(hdr + 4, b->channels); put_u16(hdr + 6, b->bits);
	bridge_send(30, hdr, 8, NULL, 0);
	WLog_INFO(TAG, "[audio-out] open %" PRIu32 "Hz %" PRIu16 "ch %" PRIu16 "bit", b->rate,
	          b->channels, b->bits);
	return TRUE;
}
static UINT bsnd_play(rdpsndDevicePlugin* d, const BYTE* data, size_t size)
{
	WINPR_UNUSED(d);
	bridge_send(31, NULL, 0, data, (uint32_t)size);
	return CHANNEL_RC_OK;
}
static BOOL bsnd_set_volume(rdpsndDevicePlugin* d, UINT32 v) { WINPR_UNUSED(d); WINPR_UNUSED(v); return TRUE; }
static void bsnd_close(rdpsndDevicePlugin* d) { WINPR_UNUSED(d); }
static void bsnd_free(rdpsndDevicePlugin* d) { free(d); }

static UINT VCAPITYPE bridge_rdpsnd_subsystem_entry(PFREERDP_RDPSND_DEVICE_ENTRY_POINTS pEntryPoints)
{
	BridgeSndDevice* b = (BridgeSndDevice*)calloc(1, sizeof(BridgeSndDevice));
	if (!b) return CHANNEL_RC_NO_MEMORY;
	b->rate = 44100; b->channels = 2; b->bits = 16;
	b->device.Open = bsnd_open;
	b->device.FormatSupported = bsnd_format_supported;
	b->device.SetVolume = bsnd_set_volume;
	b->device.Play = bsnd_play;
	b->device.Close = bsnd_close;
	b->device.Free = bsnd_free;
	pEntryPoints->pRegisterRdpsndDevice(pEntryPoints->rdpsnd, &b->device);
	return CHANNEL_RC_OK;
}

/* ---- audio IN: custom audin device; mic PCM comes from the browser ----
 * On Open the channel gives us a receive() callback; the browser's mic PCM
 * (reverse wire type 21) is delivered to it -> server. Wire (bridge->browser):
 *   32 MicStart: u32 rate, u16 channels, u16 bits    33 MicStop */
static BOOL baudin_format_supported(IAudinDevice* d, const AUDIO_FORMAT* f)
{ WINPR_UNUSED(d); return f && f->wFormatTag == WAVE_FORMAT_PCM; }
static UINT baudin_set_format(IAudinDevice* d, const AUDIO_FORMAT* f, UINT32 fpp)
{ WINPR_UNUSED(fpp); BridgeAudinDevice* a = (BridgeAudinDevice*)d; if (f) { a->format = *f; a->haveFormat = 1; } return CHANNEL_RC_OK; }
static UINT baudin_open(IAudinDevice* d, AudinReceive receive, void* userData)
{
	BridgeAudinDevice* a = (BridgeAudinDevice*)d;
	a->receive = receive; a->userData = userData; a->active = 1;
	uint8_t hdr[8];
	put_u32(hdr, a->format.nSamplesPerSec); put_u16(hdr + 4, a->format.nChannels); put_u16(hdr + 6, a->format.wBitsPerSample);
	bridge_send(32, hdr, 8, NULL, 0);
	WLog_INFO(TAG, "[audio-in] mic open %" PRIu32 "Hz %" PRIu16 "ch", a->format.nSamplesPerSec,
	          a->format.nChannels);
	return CHANNEL_RC_OK;
}
static UINT baudin_close(IAudinDevice* d)
{ BridgeAudinDevice* a = (BridgeAudinDevice*)d; a->active = 0; bridge_send(33, NULL, 0, NULL, 0); return CHANNEL_RC_OK; }
static UINT baudin_free(IAudinDevice* d)
{ BridgeAudinDevice* a = (BridgeAudinDevice*)d; if (g_audin == a) g_audin = NULL; free(a); return CHANNEL_RC_OK; }

static UINT VCAPITYPE bridge_audin_subsystem_entry(PFREERDP_AUDIN_DEVICE_ENTRY_POINTS pEntryPoints)
{
	BridgeAudinDevice* a = (BridgeAudinDevice*)calloc(1, sizeof(BridgeAudinDevice));
	if (!a) return CHANNEL_RC_NO_MEMORY;
	a->iface.Open = baudin_open;
	a->iface.FormatSupported = baudin_format_supported;
	a->iface.SetFormat = baudin_set_format;
	a->iface.Close = baudin_close;
	a->iface.Free = baudin_free;
	a->format.wFormatTag = WAVE_FORMAT_PCM; a->format.nSamplesPerSec = 44100; a->format.nChannels = 1; a->format.wBitsPerSample = 16;
	g_audin = a;
	return pEntryPoints->pRegisterAudinDevice(pEntryPoints->plugin, &a->iface);
}

/* Provider that hands FreeRDP our device for /sound:sys:bridge (else chain default). */
static FREERDP_LOAD_CHANNEL_ADDIN_ENTRY_FN g_prev_provider = NULL;
static PVIRTUALCHANNELENTRY bridge_addin_provider(LPCSTR name, LPCSTR subsystem, LPCSTR type,
                                                  DWORD flags)
{
	if (name && subsystem && strcmp(name, "rdpsnd") == 0 && strcmp(subsystem, "bridge") == 0)
		return (PVIRTUALCHANNELENTRY)bridge_rdpsnd_subsystem_entry;
	if (name && subsystem && strcmp(name, "audin") == 0 && strcmp(subsystem, "bridge") == 0)
		return (PVIRTUALCHANNELENTRY)bridge_audin_subsystem_entry;
	if (g_prev_provider)
		return g_prev_provider(name, subsystem, type, flags);
	return freerdp_channels_load_static_addin_entry(name, subsystem, type, flags);
}

void bridge_audio_init(void)
{
	g_prev_provider = freerdp_get_current_addin_provider();
	(void)freerdp_register_addin_provider(bridge_addin_provider, 0);
}

void tf_OnChannelConnectedEventHandler(void* context, const ChannelConnectedEventArgs* e)
{
	tfContext* tf = (tfContext*)context;

	WINPR_ASSERT(tf);
	WINPR_ASSERT(e);

	if (strcmp(e->name, RAIL_SVC_CHANNEL_NAME) == 0)
	{
	}
	else if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0)
	{
		CliprdrClientContext* clip = (CliprdrClientContext*)e->pInterface;
		WINPR_ASSERT(clip);
		clip->custom = context;
		clip->MonitorReady = bridge_clip_monitor_ready;
		clip->ServerCapabilities = bridge_clip_server_caps;
		clip->ServerFormatList = bridge_clip_server_format_list;
		clip->ServerFormatListResponse = bridge_clip_server_format_list_response;
		clip->ServerLockClipboardData = bridge_clip_lock;
		clip->ServerUnlockClipboardData = bridge_clip_unlock;
		clip->ServerFormatDataRequest = bridge_clip_server_data_request;
		clip->ServerFormatDataResponse = bridge_clip_server_data_response;
		g_clip = clip;
		WLog_INFO(TAG, "[clip] channel connected — text clipboard bridged");
	}
	else if (strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME) == 0)
	{
		/* Own the GFX channel directly (no gdi — its ResetGraphics crashes here).
		 * The channel auto-advertises codec caps on open; we stream every event
		 * to the sink for browser-side WASM decode. Unset callbacks are skipped
		 * (rdpgfx uses IFCALLRET null-checks). */
		RdpgfxClientContext* gfx = (RdpgfxClientContext*)e->pInterface;
		WINPR_ASSERT(gfx);
		bridge_sink_connect();
		/* Reverse channel: inject browser input into this RDP session. */
		if (g_sink_fd >= 0)
		{
			g_input = tf->common.context.input;
			g_context = &tf->common.context;
			pthread_t th;
			if (pthread_create(&th, NULL, input_reader, (void*)(intptr_t)g_sink_fd) == 0)
				pthread_detach(th);
		}
		gfx->custom = context;
		g_gfx = gfx;
		g_browser_acks = 0;
		g_acks_sent = 0;
		g_last_acked_frame = 0;
		g_have_acked = 0;
		g_ackq_head = 0;
		g_ackq_len = 0;
		g_outstanding = 0;
		gfx->OnOpen = bridge_gfx_on_open;
		gfx->CreateSurface = bridge_create_surface;
		gfx->MapSurfaceToOutput = bridge_map_output;
		gfx->StartFrame = bridge_start_frame;
		gfx->EndFrame = bridge_end_frame;
		gfx->DeleteSurface = bridge_delete_surface;
		gfx->SurfaceCommand = bridge_surface_command;
		gfx->SolidFill = bridge_solid_fill;
		gfx->SurfaceToSurface = bridge_surface_to_surface;
		gfx->SurfaceToCache = bridge_surface_to_cache;
		gfx->CacheToSurface = bridge_cache_to_surface;
		WLog_INFO(TAG, "[GFX] channel connected — bridge streaming installed (gdi bypassed)");
	}
	else
		freerdp_client_OnChannelConnectedEventHandler(&tf->common, e);
}

void tf_OnChannelDisconnectedEventHandler(void* context, const ChannelDisconnectedEventArgs* e)
{
	tfContext* tf = (tfContext*)context;

	WINPR_ASSERT(tf);
	WINPR_ASSERT(e);

	if (strcmp(e->name, RAIL_SVC_CHANNEL_NAME) == 0)
	{
	}
	else if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0)
	{
		CliprdrClientContext* clip = (CliprdrClientContext*)e->pInterface;
		WINPR_ASSERT(clip);
		clip->custom = nullptr;
		g_clip = NULL;
	}
	else if (strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME) == 0)
	{
		g_gfx = NULL;
		if (g_sink_fd >= 0) { close(g_sink_fd); g_sink_fd = -1; }
	}
	else
		freerdp_client_OnChannelDisconnectedEventHandler(&tf->common, e);
}
