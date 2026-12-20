/**
 * FreeRDP: A Remote Desktop Protocol Implementation
 * SDL Client — in-session overlay (DesktopArk)
 *
 * Copyright 2026 RDD Software Inc.
 *
 * A compact auto-hiding strip on the LEFT edge of the RDP window: a thin peek
 * tab that slides out a small vertical panel with Disconnect / Fullscreen /
 * Minimize. Drawn over the remote frame in SdlWindow::updateSurface(); mouse
 * events are offered to it first in sdl_run() so clicks don't reach the remote.
 *
 * Licensed under the Apache License, Version 2.0.
 */
#pragma once

#include <memory>
#include <string>
#include <vector>

#include <SDL3/SDL.h>
#include <SDL3_ttf/SDL_ttf.h>

class SdlContext;

class SdlOverlay
{
  public:
	explicit SdlOverlay(SdlContext* sdl);
	SdlOverlay(const SdlOverlay&) = delete;
	SdlOverlay(SdlOverlay&&) = delete;
	SdlOverlay& operator=(const SdlOverlay&) = delete;
	SdlOverlay& operator=(SdlOverlay&&) = delete;
	~SdlOverlay() = default;

	/* Returns true if the overlay consumed the event (do NOT forward to remote). */
	[[nodiscard]] bool handleEvent(const SDL_Event& ev);

	/* Draw the strip onto the (screen) render target. Called from updateSurface. */
	void render(SDL_Renderer* renderer, int outW, int outH);

	/* Release the TTF font while SDL + SDL_ttf are still initialized. MUST run
	 * before SDL_Quit(): otherwise the _font shared_ptr deleter fires TTF_CloseFont
	 * during ~SdlOverlay() after SDL teardown -> use-after-free SIGSEGV. */
	void releaseFont();

  private:
	enum Action
	{
		ActNone,
		ActDisconnect,
		ActFullscreen,
		ActMinimize
	};

	struct Button
	{
		SDL_FRect rect{};
		std::string label;
		Action action = ActNone;
		SDL_Color bg{};
	};

	void ensureFont();
	void layout(int outW, int outH);
	[[nodiscard]] int hitButton(float x, float y) const;
	void drawRect(SDL_Renderer* r, const SDL_FRect& rc, SDL_Color c) const;
	void drawText(SDL_Renderer* r, const std::string& s, float x, float y, SDL_Color c) const;
	void trigger(Action a) const;
	void forceRedraw() const;

	SdlContext* _sdl = nullptr;
	std::shared_ptr<TTF_Font> _font;
	bool _open = false;
	int _laidOutW = 0;
	int _laidOutH = 0;
	int _hover = -1;
	float _panelW = 136.0f;
	float _peekW = 5.0f;
	SDL_FRect _panel{};
	std::vector<Button> _buttons;
};
