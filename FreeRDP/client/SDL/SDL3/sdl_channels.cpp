/**
 * FreeRDP: A Remote Desktop Protocol Implementation
 * SDL Client Channels
 *
 * Copyright 2022 Armin Novak <armin.novak@thincast.com>
 * Modified by RDD Software Inc., 2026: perf HUD hooks on the graphics pipeline (codec and volume per frame).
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

#include <freerdp/client/rail.h>
#include <freerdp/client/cliprdr.h>
#include <freerdp/client/disp.h>
#include <freerdp/client/rdpgfx.h>
#include <freerdp/channels/rdpewa.h>
#include <freerdp/channels/rdpgfx.h>

#include "sdl_channels.hpp"
#include "sdl_context.hpp"
#include "sdl_disp.hpp"

/* --- Perf HUD: tap the graphics SurfaceCommand to observe the LIVE codec and
 * inbound encoded volume per frame (consumed in SdlContext::perf*). We wrap the
 * gdi handler installed by gdi_graphics_pipeline_init: call through first, then
 * record. One active session per process, so a file-static back-pointer is
 * enough. Only armed when the HUD is enabled (else this stays a no-op path). */
static SdlContext* s_perfSdl = nullptr;
static pcRdpgfxSurfaceCommand s_perfOrigSurfaceCommand = nullptr;
static pcRdpgfxStartFrame s_perfOrigStartFrame = nullptr;

static UINT sdl_perf_gfx_surface_command(RdpgfxClientContext* gfx, const RDPGFX_SURFACE_COMMAND* cmd)
{
	if (!s_perfOrigSurfaceCommand)
		return 0; // gdi always installs the real handler before we wrap; defensive
	const UINT rc = s_perfOrigSurfaceCommand(gfx, cmd);
	if (s_perfSdl && cmd)
		s_perfSdl->perfOnGfxBytes(cmd->codecId, cmd->length);
	return rc;
}

// StartFrame carries the SERVER's wall-clock timestamp for the frame — the HUD
// derives the SOURCE cadence from it (capture/encode judder on the guest),
// which no client-side clock can observe.
static UINT sdl_perf_gfx_start_frame(RdpgfxClientContext* gfx,
                                     const RDPGFX_START_FRAME_PDU* startFrame)
{
	if (!s_perfOrigStartFrame)
		return 0;
	const UINT rc = s_perfOrigStartFrame(gfx, startFrame);
	if (s_perfSdl && startFrame)
		s_perfSdl->perfOnStartFrame(startFrame->timestamp);
	return rc;
}

void sdl_OnChannelConnectedEventHandler(void* context, const ChannelConnectedEventArgs* e)
{
	auto sdl = get_context(context);

	WINPR_ASSERT(sdl);
	WINPR_ASSERT(e);

	if (strcmp(e->name, RAIL_SVC_CHANNEL_NAME) == 0)
	{
	}
	else if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0)
	{
		auto clip = reinterpret_cast<CliprdrClientContext*>(e->pInterface);
		WINPR_ASSERT(clip);

		if (!sdl->getClipboardChannelContext().init(clip))
			WLog_Print(sdl->getWLog(), WLOG_WARN, "Failed to initialize clipboard channel");
	}
	else if (strcmp(e->name, DISP_DVC_CHANNEL_NAME) == 0)
	{
		auto disp = reinterpret_cast<DispClientContext*>(e->pInterface);
		WINPR_ASSERT(disp);

		if (!sdl->getDisplayChannelContext().init(disp))
			WLog_Print(sdl->getWLog(), WLOG_WARN, "Failed to initialize display channel");
	}
	else if (strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME) == 0)
	{
		// Let gdi install its graphics pipeline first (it sets SurfaceCommand),
		// then wrap that handler for the perf HUD when enabled.
		freerdp_client_OnChannelConnectedEventHandler(context, e);
		if (sdl->perfEnabled())
		{
			auto gfx = reinterpret_cast<RdpgfxClientContext*>(e->pInterface);
			if (gfx)
			{
				s_perfSdl = sdl;
				s_perfOrigSurfaceCommand = gfx->SurfaceCommand;
				gfx->SurfaceCommand = sdl_perf_gfx_surface_command;
				s_perfOrigStartFrame = gfx->StartFrame;
				gfx->StartFrame = sdl_perf_gfx_start_frame;
			}
		}
	}
	else
		freerdp_client_OnChannelConnectedEventHandler(context, e);
}

void sdl_OnChannelDisconnectedEventHandler(void* context, const ChannelDisconnectedEventArgs* e)
{
	auto sdl = get_context(context);

	WINPR_ASSERT(sdl);
	WINPR_ASSERT(e);

	// TODO: Set resizeable depending on disp channel and /dynamic-resolution
	if (strcmp(e->name, RAIL_SVC_CHANNEL_NAME) == 0)
	{
	}
	else if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0)
	{
		auto clip = reinterpret_cast<CliprdrClientContext*>(e->pInterface);
		WINPR_ASSERT(clip);

		if (!sdl->getClipboardChannelContext().uninit(clip))
			WLog_Print(sdl->getWLog(), WLOG_WARN, "Failed to uninitialize clipboard channel");
		clip->custom = nullptr;
	}
	else if (strcmp(e->name, DISP_DVC_CHANNEL_NAME) == 0)
	{
		auto disp = reinterpret_cast<DispClientContext*>(e->pInterface);
		WINPR_ASSERT(disp);

		if (!sdl->getDisplayChannelContext().uninit(disp))
			WLog_Print(sdl->getWLog(), WLOG_WARN, "Failed to uninitialize display channel");
		disp->custom = nullptr;
	}
	else if (strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME) == 0)
	{
		s_perfSdl = nullptr;
		s_perfOrigSurfaceCommand = nullptr;
		s_perfOrigStartFrame = nullptr;
		freerdp_client_OnChannelDisconnectedEventHandler(context, e);
	}
	else
		freerdp_client_OnChannelDisconnectedEventHandler(context, e);
}

void sdl_OnUserNotificationEventHandler(void* context, const UserNotificationEventArgs* e)
{
	WINPR_UNUSED(context);
	WINPR_ASSERT(e);
	WINPR_ASSERT(e->e.Sender);

	if (strcmp(e->e.Sender, RDPEWA_CHANNEL_NAME) != 0)
		return;

	if (e->cancelPreviousNotification)
		return;

	WINPR_ASSERT(e->message);
	auto parent = SDL_GetMouseFocus();
	if (!parent)
		parent = SDL_GetKeyboardFocus();
	SDL_ShowSimpleMessageBox(SDL_MESSAGEBOX_INFORMATION, e->e.Sender, e->message, parent);
}
