/* Copyright (C) 2026 RDD Software Inc.
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * In-browser RDP decoder: expose FreeRDP's RemoteFX-Progressive + ClearCodec
 * decoders to JS/wasm. Output is RGBA32 straight into a canvas-ready buffer.
 * Built by build.sh in this directory.
 *
 * Two APIs:
 *  - one-shot decode_progressive/decode_clear (used by tests / render-png)
 *  - persistent per-surface API (for LIVE streaming; Progressive is stateful and
 *    refines the same framebuffer across frames, so context + fb must persist). */
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <emscripten.h>

#include <freerdp/settings_types.h>
#include <freerdp/codec/progressive.h>
#include <freerdp/codec/clear.h>
#include <freerdp/codec/region.h>
#include <freerdp/codec/color.h>

EMSCRIPTEN_KEEPALIVE void* dec_malloc(uint32_t n) { return malloc(n); }
EMSCRIPTEN_KEEPALIVE void dec_free(void* p) { free(p); }

/* ---- one-shot (single tile, fresh context) ---- */

EMSCRIPTEN_KEEPALIVE
int decode_progressive(const uint8_t* src, uint32_t srcLen, uint8_t* dst,
                       uint32_t surfW, uint32_t surfH, uint16_t surfaceId)
{
	PROGRESSIVE_CONTEXT* prog = progressive_context_new_ex(FALSE, THREADING_FLAGS_DISABLE_THREADS);
	if (!prog)
		return -1;
	int rc = -100;
	if (progressive_create_surface_context(prog, surfaceId, surfW, surfH) >= 0)
	{
		REGION16 region;
		region16_init(&region);
		rc = progressive_decompress(prog, src, srcLen, dst, PIXEL_FORMAT_RGBA32, surfW * 4, 0, 0,
		                            &region, surfaceId, 0);
		region16_uninit(&region);
	}
	progressive_context_free(prog);
	return rc;
}

EMSCRIPTEN_KEEPALIVE
int decode_clear(const uint8_t* src, uint32_t srcLen, uint8_t* dst, uint32_t dstStride,
                 uint32_t nWidth, uint32_t nHeight, uint32_t nXDst, uint32_t nYDst,
                 uint32_t nDstW, uint32_t nDstH)
{
	CLEAR_CONTEXT* clear = clear_context_new(FALSE);
	if (!clear)
		return -1;
	int rc = clear_decompress(clear, src, srcLen, nWidth, nHeight, dst, PIXEL_FORMAT_RGBA32,
	                          dstStride, nXDst, nYDst, nDstW, nDstH, NULL);
	clear_context_free(clear);
	return rc;
}

/* ---- persistent per-surface (live streaming) ---- */

/* ClearCodec's glyph/vbar caches are CONNECTION-scoped in MS-RDPEGFX (FreeRDP's
 * gdi keeps ONE context for the session). A per-surface context loses cache
 * entries the server wrote via other surfaces (or before a surface recreate)
 * -> "empty cache index, filling with dummy data" spam + corrupt patches. */
static CLEAR_CONTEXT* g_clear = NULL;

typedef struct
{
	uint16_t surfaceId;
	uint32_t w, h;
	PROGRESSIVE_CONTEXT* prog; /* progressive state is per-surface — correct scope */
	uint8_t* fb; /* w*h*4 RGBA, persists across frames */
	uint32_t dx0, dy0, dx1, dy1; /* dirty bbox of the last progressive decode (x1/y1 exclusive) */
} DecSurface;

EMSCRIPTEN_KEEPALIVE
DecSurface* dec_surface_new(uint16_t surfaceId, uint32_t w, uint32_t h)
{
	DecSurface* s = (DecSurface*)calloc(1, sizeof(DecSurface));
	if (!s)
		return NULL;
	s->surfaceId = surfaceId;
	s->w = w;
	s->h = h;
	s->prog = progressive_context_new_ex(FALSE, THREADING_FLAGS_DISABLE_THREADS);
	if (!g_clear)
		g_clear = clear_context_new(FALSE);
	s->fb = (uint8_t*)calloc((size_t)w * h, 4);
	if (!s->prog || !g_clear || !s->fb ||
	    progressive_create_surface_context(s->prog, surfaceId, w, h) < 0)
	{
		if (s->prog) progressive_context_free(s->prog);
		free(s->fb);
		free(s);
		return NULL;
	}
	return s;
}

EMSCRIPTEN_KEEPALIVE uint8_t* dec_surface_fb(DecSurface* s) { return s ? s->fb : NULL; }
EMSCRIPTEN_KEEPALIVE uint32_t dec_surface_w(DecSurface* s) { return s ? s->w : 0; }
EMSCRIPTEN_KEEPALIVE uint32_t dec_surface_h(DecSurface* s) { return s ? s->h : 0; }

EMSCRIPTEN_KEEPALIVE
int dec_surface_progressive(DecSurface* s, const uint8_t* src, uint32_t len, uint32_t frameId)
{
	if (!s)
		return -1;
	s->dx0 = s->dy0 = s->dx1 = s->dy1 = 0;
	REGION16 region;
	region16_init(&region);
	int rc = progressive_decompress(s->prog, src, len, s->fb, PIXEL_FORMAT_RGBA32, s->w * 4, 0, 0,
	                                &region, s->surfaceId, frameId);
	if (!region16_is_empty(&region))
	{
		const RECTANGLE_16* e = region16_extents(&region);
		if (e) { s->dx0 = e->left; s->dy0 = e->top; s->dx1 = e->right; s->dy1 = e->bottom; }
	}
	region16_uninit(&region);
	return rc;
}

EMSCRIPTEN_KEEPALIVE uint32_t dec_surface_dx0(DecSurface* s) { return s ? s->dx0 : 0; }
EMSCRIPTEN_KEEPALIVE uint32_t dec_surface_dy0(DecSurface* s) { return s ? s->dy0 : 0; }
EMSCRIPTEN_KEEPALIVE uint32_t dec_surface_dx1(DecSurface* s) { return s ? s->dx1 : 0; }
EMSCRIPTEN_KEEPALIVE uint32_t dec_surface_dy1(DecSurface* s) { return s ? s->dy1 : 0; }

EMSCRIPTEN_KEEPALIVE
int dec_surface_clear(DecSurface* s, const uint8_t* src, uint32_t len, uint32_t left, uint32_t top,
                      uint32_t w, uint32_t h)
{
	if (!s || !g_clear)
		return -1;
	return clear_decompress(g_clear, src, len, w, h, s->fb, PIXEL_FORMAT_RGBA32, s->w * 4, left,
	                        top, s->w, s->h, NULL);
}

/* UNCOMPRESSED tile: raw pixels in srcFormat, format-converted into the fb. */
EMSCRIPTEN_KEEPALIVE
int dec_surface_uncompressed(DecSurface* s, const uint8_t* src, uint32_t len, uint32_t left,
                            uint32_t top, uint32_t w, uint32_t h, uint32_t srcFormat)
{
	if (!s)
		return -1;
	uint32_t bpp = FreeRDPGetBytesPerPixel(srcFormat);
	if (bpp == 0 || (uint64_t)w * h * bpp > len)
		return -2;
	if (!freerdp_image_copy(s->fb, PIXEL_FORMAT_RGBA32, s->w * 4, left, top, w, h, src, srcFormat,
	                        w * bpp, 0, 0, NULL, FREERDP_FLIP_NONE))
		return -3;
	return 0;
}

EMSCRIPTEN_KEEPALIVE
void dec_surface_free(DecSurface* s)
{
	if (!s)
		return;
	progressive_context_free(s->prog);
	/* g_clear is connection-scoped — surfaces come and go, the cache must not */
	free(s->fb);
	free(s);
}
