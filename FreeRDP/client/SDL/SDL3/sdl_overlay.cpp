/**
 * FreeRDP: A Remote Desktop Protocol Implementation
 * SDL Client — in-session overlay (DesktopArk)
 *
 * Copyright 2026 RDD Software Inc.
 *
 * Licensed under the Apache License, Version 2.0.
 */
#include "sdl_overlay.hpp"
#include "sdl_context.hpp"
#include "sdl_utils.hpp"

#include "dialogs/res/sdl3_resource_manager.hpp"

#include <freerdp/freerdp.h>
#include <freerdp/settings.h>

#include <string>
#include <tuple>
#include <vector>

namespace
{
constexpr SDL_Color kPanelBg{ 16, 27, 42, 238 };
constexpr SDL_Color kPeek{ 0, 113, 208, 205 };
constexpr SDL_Color kAccent{ 0, 113, 208, 255 };
constexpr SDL_Color kTitle{ 122, 182, 236, 255 };
constexpr SDL_Color kInfo{ 150, 168, 186, 255 };
constexpr SDL_Color kText{ 235, 243, 250, 255 };
constexpr SDL_Color kBtn{ 36, 52, 72, 255 };
constexpr SDL_Color kBtnHover{ 0, 113, 208, 255 };
constexpr SDL_Color kBtnDanger{ 150, 44, 44, 255 };
constexpr SDL_Color kBtnDangerHover{ 206, 60, 60, 255 };

constexpr float kPad = 9.0f;
constexpr float kTitleH = 19.0f;
constexpr float kLineH = 16.0f;
constexpr float kBtnH = 28.0f;
constexpr float kGap = 6.0f;
constexpr float kPeekTabH = 78.0f;

// Height of the title + info block, given how many info lines configText produced.
[[nodiscard]] constexpr float headerHeight(size_t infoLines)
{
	return kTitleH + 4.0f + static_cast<float>(infoLines) * kLineH + 8.0f;
}

[[nodiscard]] std::vector<std::string> configText(SdlContext* sdl)
{
	std::vector<std::string> lines;
	if (!sdl || !sdl->context() || !sdl->context()->settings)
		return lines;
	const auto* s = sdl->context()->settings;

	// Codec: distinguish progressive from the other GFX/legacy paths explicitly.
	std::string codec = "Bitmap";
	if (freerdp_settings_get_bool(s, FreeRDP_SupportGraphicsPipeline))
	{
		if (freerdp_settings_get_bool(s, FreeRDP_GfxAVC444))
			codec = "H.264 4:4:4";
		else if (freerdp_settings_get_bool(s, FreeRDP_GfxH264))
			codec = "H.264";
		else if (freerdp_settings_get_bool(s, FreeRDP_GfxProgressive))
			codec = "Progressive";
		else
			codec = "RemoteFX";
	}
	else if (freerdp_settings_get_bool(s, FreeRDP_RemoteFxCodec))
		codec = "RemoteFX";
	else if (freerdp_settings_get_bool(s, FreeRDP_NSCodec))
		codec = "NSCodec";
	lines.push_back("Codec: " + codec);

	// Network (RDP connection type) — chosen pre-connect; shown here read-only so
	// you can confirm what the session actually negotiated.
	const auto ct = freerdp_settings_get_uint32(s, FreeRDP_ConnectionType);
	const char* net = ct == 2   ? "BB Low"
	                  : ct == 4 ? "BB High"
	                  : ct == 5 ? "WAN"
	                  : ct == 6 ? "LAN"
	                  : ct == 7 ? "Auto"
	                  : ct == 1 ? "Modem"
	                            : "-";
	lines.push_back(std::string("Network: ") + net);

	const auto w = freerdp_settings_get_uint32(s, FreeRDP_DesktopWidth);
	const auto h = freerdp_settings_get_uint32(s, FreeRDP_DesktopHeight);
	lines.push_back(std::to_string(w) + " x " + std::to_string(h));

	// Our own performance tier (Speed / Balanced / Quality), as chosen in the
	// launcher and passed down via DESKTOPARK_PERF_TIER. The launcher owns the
	// definition; we just show its label. Absent when run outside the launcher.
	if (const char* tier = SDL_getenv("DESKTOPARK_PERF_TIER"); tier && tier[0] != '\0')
		lines.push_back(std::string("Tier: ") + tier);

	// How this session reached the host — direct LAN dial vs DMZ relay tunnel, set
	// by the launcher via DESKTOPARK_TRANSPORT. Shown ONLY here, deliberately: the
	// pre-connect UI stays silent about routing, so this panel is where a user (or
	// support) confirms which path a session actually took. Known values only —
	// anything else (or absence, e.g. run outside the launcher) shows nothing.
	if (const char* route = SDL_getenv("DESKTOPARK_TRANSPORT"); route && route[0] != '\0')
	{
		if (SDL_strcmp(route, "direct") == 0)
			lines.push_back("Route: Direct");
		else if (SDL_strcmp(route, "relay") == 0)
			lines.push_back("Route: Relay");
	}
	return lines;
}

// SDL delivers mouse events in window (point) coordinates, but the overlay is laid
// out and drawn in render-output (pixel) coordinates (sdl_window.cpp uses
// SDL_GetCurrentRenderOutputSize). On a scaled / HiDPI display those spaces differ,
// which pushed the right-edge hot-zone out of the reachable mouse range. Scale
// point -> pixel for the event's window so hit-testing matches what is drawn.
// (No SDL logical presentation is set, so the ratio is the whole conversion.)
void toPixels(SDL_WindowID id, float& x, float& y)
{
	auto* win = SDL_GetWindowFromID(id);
	if (!win)
		return;
	int wpt = 0, hpt = 0, wpx = 0, hpx = 0;
	SDL_GetWindowSize(win, &wpt, &hpt);
	SDL_GetWindowSizeInPixels(win, &wpx, &hpx);
	if (wpt > 0)
		x *= static_cast<float>(wpx) / static_cast<float>(wpt);
	if (hpt > 0)
		y *= static_cast<float>(hpx) / static_cast<float>(hpt);
}
} // namespace

SdlOverlay::SdlOverlay(SdlContext* sdl) : _sdl(sdl)
{
}

void SdlOverlay::ensureFont()
{
	if (_font)
		return;
	if (!TTF_WasInit())
		TTF_Init();
	auto* ops = SDL3ResourceManager::get(SDLResourceManager::typeFonts(),
	                                     "OpenSans-VariableFont_wdth,wght.ttf");
	if (!ops)
		return;
	_font = std::shared_ptr<TTF_Font>(TTF_OpenFontIO(ops, true, 14.0f), TTF_CloseFont);
}

void SdlOverlay::releaseFont()
{
	_font.reset();
}

void SdlOverlay::layout(int outW, int outH)
{
	_laidOutW = outW;
	_laidOutH = outH;
	_buttons.clear();

	struct Def
	{
		const char* label;
		Action act;
		SDL_Color bg;
	};
	const Def defs[] = {
		{ "Disconnect", ActDisconnect, kBtnDanger },
		{ "Fullscreen", ActFullscreen, kBtn },
		{ "Minimize", ActMinimize, kBtn },
	};
	const int n = static_cast<int>(sizeof(defs) / sizeof(defs[0]));
	const float buttonsH = n * kBtnH + (n - 1) * kGap;
	// The info block grows with the number of lines configText emits (perf flags
	// vary per session), so size the header to it instead of a fixed 2 lines —
	// otherwise extra lines spill over the buttons. Count == render-time count:
	// both call configText with the same (immutable post-connect) settings.
	const float headerH = headerHeight(configText(_sdl).size());
	const float panelH = kPad + headerH + buttonsH + kPad;
	const float panelY = (static_cast<float>(outH) - panelH) / 2.0f;
	const float panelX = static_cast<float>(outW) - _panelW;
	_panel = SDL_FRect{ panelX, panelY, _panelW, panelH };

	float y = panelY + kPad + headerH;
	for (const auto& d : defs)
	{
		_buttons.push_back(Button{ SDL_FRect{ panelX + kPad, y, _panelW - 2.0f * kPad, kBtnH },
		                           d.label, d.act, d.bg });
		y += kBtnH + kGap;
	}
}

int SdlOverlay::hitButton(float x, float y) const
{
	for (size_t i = 0; i < _buttons.size(); ++i)
	{
		const auto& r = _buttons[i].rect;
		if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h)
			return static_cast<int>(i);
	}
	return -1;
}

void SdlOverlay::drawRect(SDL_Renderer* r, const SDL_FRect& rc, SDL_Color c) const
{
	SDL_SetRenderDrawColor(r, c.r, c.g, c.b, c.a);
	SDL_RenderFillRect(r, &rc);
}

void SdlOverlay::drawText(SDL_Renderer* r, const std::string& s, float x, float y,
                          SDL_Color c) const
{
	if (!_font || s.empty())
		return;
	SDL_Surface* surf = TTF_RenderText_Blended(_font.get(), s.c_str(), 0, c);
	if (!surf)
		return;
	SDL_Texture* tex = SDL_CreateTextureFromSurface(r, surf);
	const float w = static_cast<float>(surf->w);
	const float h = static_cast<float>(surf->h);
	SDL_DestroySurface(surf);
	if (!tex)
		return;
	SDL_FRect dst{ x, y, w, h };
	SDL_RenderTexture(r, tex, nullptr, &dst);
	SDL_DestroyTexture(tex);
}

void SdlOverlay::trigger(Action a) const
{
	switch (a)
	{
		case ActDisconnect:
			std::ignore = freerdp_abort_connect_context(_sdl->context());
			break;
		case ActFullscreen:
			std::ignore = _sdl->toggleFullscreen();
			break;
		case ActMinimize:
			std::ignore = _sdl->minimizeAllWindows();
			break;
		default:
			break;
	}
}

void SdlOverlay::forceRedraw() const
{
	std::ignore = sdl_push_user_event(SDL_EVENT_USER_UPDATE);
}

bool SdlOverlay::handleEvent(const SDL_Event& ev)
{
	switch (ev.type)
	{
		case SDL_EVENT_MOUSE_MOTION:
		{
			float x = ev.motion.x;
			float y = ev.motion.y;
			toPixels(ev.motion.windowID, x, y);
			const bool wasOpen = _open;
			const int wasHover = _hover;
			int curW = _laidOutW;
			if (curW <= 0)
			{
				int hh = 0;
				if (auto* win = SDL_GetWindowFromID(ev.motion.windowID))
					SDL_GetWindowSizeInPixels(win, &curW, &hh);
			}
			const float panelX = static_cast<float>(curW) - _panelW;
			// Forgiving edge band: a 3px trigger is too thin — a fast move to the
			// right wall often leaves no motion sample inside it, so the panel
			// opens only "sometimes". 16px reliably catches the cursor at the edge.
			// Also require the cursor to be within the panel's vertical band, so the
			// overlay doesn't arm anywhere down the right edge (above/below the
			// visible strip), where it was covering the desktop.
			bool atEdge = (x >= static_cast<float>(curW) - 16.0f);
			if (atEdge && _panel.h > 0.0f)
				atEdge = (y >= _panel.y) && (y <= _panel.y + _panel.h);
			if (atEdge)
				_open = true;
			else if (x < panelX)
				_open = false;
			_hover = (_open && x >= panelX) ? hitButton(x, y) : -1;
			if (_open != wasOpen || _hover != wasHover)
				forceRedraw();
			return _open && (x >= panelX); // swallow motion over the open panel
		}
		case SDL_EVENT_WINDOW_MOUSE_LEAVE:
		{
			// No motion sample crosses the close threshold when the cursor exits the
			// window over the panel (off the top/bottom edge) or focus is lost, so the
			// panel would stay stuck open. Retract it here. Don't swallow the event.
			if (_open || _hover != -1)
			{
				_open = false;
				_hover = -1;
				forceRedraw();
			}
			return false;
		}
		case SDL_EVENT_MOUSE_BUTTON_DOWN:
		case SDL_EVENT_MOUSE_BUTTON_UP:
		{
			float x = ev.button.x;
			float y = ev.button.y;
			toPixels(ev.button.windowID, x, y);
			if (!_open)
				return false;
			const float panelX = static_cast<float>(_laidOutW) - _panelW;
			if (x < panelX)
				return false; // not over the panel
			if (ev.type == SDL_EVENT_MOUSE_BUTTON_DOWN)
			{
				const int b = hitButton(x, y);
				if (b >= 0)
					trigger(_buttons[static_cast<size_t>(b)].action);
			}
			return true; // swallow clicks on the panel
		}
		default:
			return false;
	}
}

void SdlOverlay::render(SDL_Renderer* renderer, int outW, int outH)
{
	ensureFont();
	if (outW != _laidOutW || outH != _laidOutH || _buttons.empty())
		layout(outW, outH);

	SDL_SetRenderDrawBlendMode(renderer, SDL_BLENDMODE_BLEND);

	// Perf HUD (opt-in) — compact live stats top-left, independent of the panel:
	// "<codec>  <fps>  <bandwidth>  gap <ms>". Codec confirms whether H.264 is
	// actually flowing; the combo attributes glitches (host vs bandwidth vs other).
	if (_sdl && _sdl->perfEnabled())
	{
		const std::string line = _sdl->perfSample();
		if (!line.empty())
		{
			drawRect(renderer, SDL_FRect{ 0.0f, 0.0f, 360.0f, 22.0f }, SDL_Color{ 0, 0, 0, 168 });
			drawText(renderer, line, 6.0f, 3.0f, SDL_Color{ 120, 255, 140, 255 });
		}
	}

	if (!_open)
	{
		SDL_FRect tab{ static_cast<float>(outW) - _peekW,
		               (static_cast<float>(outH) - kPeekTabH) / 2.0f, _peekW, kPeekTabH };
		drawRect(renderer, tab, kPeek);
		return;
	}

	drawRect(renderer, _panel, kPanelBg);
	drawRect(renderer, SDL_FRect{ _panel.x, _panel.y, 3.0f, _panel.h }, kAccent);

	drawText(renderer, "DesktopArk", _panel.x + kPad, _panel.y + kPad, kTitle);
	float ty = _panel.y + kPad + kTitleH + 4.0f;
	for (const auto& line : configText(_sdl))
	{
		drawText(renderer, line, _panel.x + kPad, ty, kInfo);
		ty += kLineH;
	}

	for (size_t i = 0; i < _buttons.size(); ++i)
	{
		const auto& b = _buttons[i];
		SDL_Color bg = b.bg;
		if (static_cast<int>(i) == _hover)
			bg = (b.action == ActDisconnect) ? kBtnDangerHover : kBtnHover;
		drawRect(renderer, b.rect, bg);
		drawText(renderer, b.label, b.rect.x + 9.0f, b.rect.y + 5.0f, kText);
	}
}
