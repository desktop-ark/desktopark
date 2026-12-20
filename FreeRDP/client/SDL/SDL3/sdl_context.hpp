/**
 * FreeRDP: A Remote Desktop Protocol Implementation
 * SDL Client
 *
 * Copyright 2022 Armin Novak <armin.novak@thincast.com>
 * Modified by RDD Software Inc., 2026: coalescing damage batch, overlay and perf HUD state.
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
#pragma once

#include <cstdio>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <vector>
#include <mutex>
#include <thread>
#include <atomic>
#include <cstdint>

#include <freerdp/freerdp.h>

#include <SDL3/SDL.h>

#include <sdl_common_utils.hpp>

#include "sdl_window.hpp"
#include "sdl_disp.hpp"
#include "sdl_clip.hpp"
#include "sdl_input.hpp"

#include "dialogs/sdl_connection_dialog_wrapper.hpp"
#include "sdl_overlay.hpp"

class SdlContext
{
  public:
	enum CursorType
	{
		CURSOR_NULL,
		CURSOR_DEFAULT,
		CURSOR_IMAGE
	};

	explicit SdlContext(rdpContext* context);
	SdlContext(const SdlContext& other) = delete;
	SdlContext(SdlContext&& other) = delete;
	~SdlContext() = default;

	SdlContext& operator=(const SdlContext& other) = delete;
	SdlContext& operator=(SdlContext&& other) = delete;

	[[nodiscard]] bool redraw(bool suppress = false) const;

	void setConnected(bool val);
	[[nodiscard]] bool isConnected() const;
	void cleanup();

	[[nodiscard]] bool resizeable() const;
	[[nodiscard]] bool toggleResizeable();
	[[nodiscard]] bool setResizeable(bool enable);

	[[nodiscard]] bool fullscreen() const;
	[[nodiscard]] bool toggleFullscreen();
	[[nodiscard]] bool setFullscreen(bool enter, bool forceOriginalDisplay = false);

	[[nodiscard]] bool setMinimized();

	[[nodiscard]] bool grabMouse() const;
	[[nodiscard]] bool toggleGrabMouse();
	[[nodiscard]] bool setGrabMouse(bool enter);

	[[nodiscard]] bool grabKeyboard() const;
	[[nodiscard]] bool toggleGrabKeyboard();
	[[nodiscard]] bool setGrabKeyboard(bool enter);

	[[nodiscard]] rdpContext* context() const;
	[[nodiscard]] rdpClientContext* common() const;

	[[nodiscard]] bool setCursor(CursorType type);
	[[nodiscard]] bool setCursor(const rdpPointer* cursor);
	[[nodiscard]] rdpPointer* cursor() const;
	[[nodiscard]] bool restoreCursor();

	void setMonitorIds(const std::vector<SDL_DisplayID>& ids);
	[[nodiscard]] const std::vector<SDL_DisplayID>& monitorIds() const;
	[[nodiscard]] int64_t monitorId(uint32_t index) const;

	/* ALL damage accumulated since the last present, stamped (SDL_GetTicks) with
	 * the arrival of its OLDEST rects so the perf HUD can measure composed-frame
	 * -> on-glass latency. push() COALESCES: when the SDL thread can't keep up
	 * with the server's frame rate, pending batches merge (collapsing to their
	 * bounding box past a rect cap) so pop() always hands back at most ONE
	 * draw's worth of work — newest-wins, like every other RDP client. The old
	 * per-frame queue replayed every stale frame in a catch-up loop that could
	 * never catch up: at 3220-wide AVC444 the client fell to 1 present/s with an
	 * 11 s backlog while Windows ghosted the starved window. Empty rects means
	 * "nothing pending". */
	struct DamageBatch
	{
		std::vector<SDL_Rect> rects;
		uint64_t tickMs = 0;
	};
	void push(std::vector<SDL_Rect>&& rects);
	[[nodiscard]] DamageBatch pop();

	void setHasCursor(bool val);
	[[nodiscard]] bool hasCursor() const;

	void setMetadata();

	[[nodiscard]] int start();
	[[nodiscard]] int join();
	[[nodiscard]] bool shallAbort(bool ignoreDialogs = false);

	[[nodiscard]] bool createWindows();
	[[nodiscard]] bool updateWindowList();
	[[nodiscard]] bool updateWindow(SDL_WindowID id);

	[[nodiscard]] bool drawToWindows(const std::vector<SDL_Rect>& rects = {});
	[[nodiscard]] bool drawToWindow(SdlWindow& window, const std::vector<SDL_Rect>& rects = {});
	/* Re-present the last accumulated frame + overlay without re-uploading the GDI
	 * texture. Used for overlay-only redraws (hover/open state) where no new server
	 * frame arrived, so there are no dirty rects to draw. */
	void presentWindows();
	[[nodiscard]] bool minimizeAllWindows();
	[[nodiscard]] int exitCode() const;
	[[nodiscard]] SDL_PixelFormat pixelFormat() const;

	[[nodiscard]] const SdlWindow* getWindowForId(SDL_WindowID id) const;
	[[nodiscard]] SdlWindow* getWindowForId(SDL_WindowID id);
	[[nodiscard]] SdlWindow* getFirstWindow();

	[[nodiscard]] bool addDisplayWindow(SDL_DisplayID id);
	[[nodiscard]] bool removeDisplayWindow(SDL_DisplayID id);
	[[nodiscard]] bool detectDisplays();
	[[nodiscard]] rdpMonitor getDisplay(SDL_DisplayID id) const;
	[[nodiscard]] std::vector<SDL_DisplayID> getDisplayIds() const;

	[[nodiscard]] sdlDispContext& getDisplayChannelContext();
	[[nodiscard]] sdlInput& getInputChannelContext();
	[[nodiscard]] sdlClip& getClipboardChannelContext();

	[[nodiscard]] SdlConnectionDialogWrapper& getDialog();
	[[nodiscard]] SdlOverlay& getOverlay();

	// --- Perf HUD (opt-in via DESKTOPARK_PERF_HUD=1): live codec + rx/draw fps +
	// present latency + inbound bandwidth + frame-gap, to attribute glitches
	// (host vs bandwidth vs client). Receive counters are written on the RDP IO
	// thread (endPaint + the wrapped gfx SurfaceCommand), present counters on the
	// SDL main thread (USER_UPDATE drain), all read on the SDL main thread
	// (overlay render) — so they are atomics.
	[[nodiscard]] bool perfEnabled() const;
	void perfOnFrame();                                     // RDP thread: 1 composed frame
	void perfOnGfxBytes(uint32_t codecId, uint32_t length); // RDP thread: 1 gfx surface cmd
	void perfOnStartFrame(uint32_t rdpgfxTimestamp);        // RDP thread: server frame stamp
	void perfOnPresent(uint64_t enqueuedTickMs);            // SDL thread: 1 batch on glass
	[[nodiscard]] std::string perfSample();                 // SDL thread: cached 1s HUD line

	[[nodiscard]] wLog* getWLog();

	[[nodiscard]] bool moveMouseTo(const SDL_FPoint& pos);

	[[nodiscard]] SDL_FPoint screenToPixel(SDL_WindowID id, const SDL_FPoint& pos);

	[[nodiscard]] SDL_FPoint pixelToScreen(SDL_WindowID id, const SDL_FPoint& pos);
	[[nodiscard]] SDL_FRect pixelToScreen(SDL_WindowID id, const SDL_FRect& pos,
	                                      bool round = false);

	[[nodiscard]] bool handleEvent(const SDL_Event& ev);

	[[nodiscard]] COMMAND_LINE_ARGUMENT_A* args();
	[[nodiscard]] size_t argsCount() const;

	[[nodiscard]] static int argumentHandler(const COMMAND_LINE_ARGUMENT_A* arg, void* custom);

	[[nodiscard]] CriticalSection& lock();

	[[nodiscard]] std::vector<rdpPointer*>& pointers();
	[[nodiscard]] bool contains(const rdpPointer* ptr) const;

  private:
	[[nodiscard]] bool resizeToScale(SdlWindow* window);
	[[nodiscard]] bool useLocalScale() const;

	[[nodiscard]] static BOOL preConnect(freerdp* instance);
	[[nodiscard]] static BOOL postConnect(freerdp* instance);
	static void postDisconnect(freerdp* instance);
	static void postFinalDisconnect(freerdp* instance);
	[[nodiscard]] static BOOL desktopResize(rdpContext* context);
	[[nodiscard]] static BOOL playSound(rdpContext* context, const PLAY_SOUND_UPDATE* play_sound);
	[[nodiscard]] static BOOL beginPaint(rdpContext* context);
	[[nodiscard]] static BOOL endPaint(rdpContext* context);
	[[nodiscard]] static DWORD WINAPI rdpThreadRun(SdlContext* sdl);

	[[nodiscard]] bool eventToPixelCoordinates(SDL_WindowID id, SDL_Event& ev);

	[[nodiscard]] SDL_FPoint applyLocalScaling(const SDL_FPoint& val) const;
	void removeLocalScaling(float& x, float& y) const;

	[[nodiscard]] bool handleEvent(const SDL_WindowEvent& ev);
	[[nodiscard]] bool handleEvent(const SDL_DisplayEvent& ev);
	[[nodiscard]] bool handleEvent(const SDL_MouseButtonEvent& ev);
	[[nodiscard]] bool handleEvent(const SDL_MouseMotionEvent& ev);
	[[nodiscard]] bool handleEvent(const SDL_MouseWheelEvent& ev);
	[[nodiscard]] bool handleEvent(const SDL_TouchFingerEvent& ev);

	void addOrUpdateDisplay(SDL_DisplayID id);
	void deleteDisplay(SDL_DisplayID id);

	[[nodiscard]] bool createPrimary();
	[[nodiscard]] std::string windowTitle() const;
	[[nodiscard]] bool waitForWindowsCreated();

	void sdl_client_cleanup(int exit_code, const std::string& error_msg);
	[[nodiscard]] int sdl_client_thread_connect(std::string& error_msg);
	[[nodiscard]] int sdl_client_thread_run(std::string& error_msg);

	[[nodiscard]] int error_info_to_error(DWORD* pcode, char** msg, size_t* len) const;

	void applyMonitorOffset(SDL_WindowID window, float& x, float& y) const;

	[[nodiscard]] std::vector<SDL_DisplayID>
	updateDisplayOffsetsForNeighbours(SDL_DisplayID id,
	                                  const std::vector<SDL_DisplayID>& ignore = {});
	void updateMonitorDataFromOffsets();

	rdpContext* _context = nullptr;
	wLog* _log = nullptr;

	std::atomic<bool> _connected = false;
	bool _cursor_visible = true;
	std::unique_ptr<rdpPointer, void (*)(rdpPointer*)> _cursor;
	CursorType _cursorType = CURSOR_NULL;
	std::vector<SDL_DisplayID> _monitorIds;
	std::mutex _queue_mux;
	DamageBatch _pending;
	/* SDL */
	bool _fullscreen = false;
	bool _resizeable = false;
	bool _grabMouse = false;
	bool _grabKeyboard = false;
	int _exitCode = -1;
	std::atomic<bool> _rdpThreadRunning = false;
	SDL_PixelFormat _sdlPixelFormat = SDL_PIXELFORMAT_UNKNOWN;
	/* Last time (ms, SDL_GetTicks) we nudged a present on mouse motion to keep a
	 * software-drawn remote cursor smooth between server frames. Throttles those
	 * presents to ~120 Hz. See handleEvent(const SDL_MouseMotionEvent&). */
	Uint64 _lastCursorPresentMs = 0;

	CriticalSection _critical;

	using SDLSurfacePtr = std::unique_ptr<SDL_Surface, decltype(&SDL_DestroySurface)>;

	SDLSurfacePtr _primary;
	SDL_FPoint _localScale{ 1.0f, 1.0f };

	sdlDispContext _disp;
	sdlInput _input;
	sdlClip _clip;

	SdlConnectionDialogWrapper _dialog;
	SdlOverlay _overlay;

	struct PerfHud
	{
		// One byte-counter per GFX codec bucket (indexes match kGfxCodecNames in
		// sdl_context.cpp). Bytes-per-codec, not last-writer: a single frame mixes
		// AVC for the video rect with ClearCodec/Progressive for window chrome, so
		// a "last codec id" flickered between codecs even when ~all bytes were
		// H.264. The HUD shows the DOMINANT codec by bytes over the 1s window.
		static constexpr size_t kCodecSlots = 9;
		std::atomic<bool> enabled{ false };
		std::atomic<uint64_t> frames{ 0 };
		std::atomic<uint64_t> codecBytes[kCodecSlots]{};
		std::atomic<uint32_t> maxGapMs{ 0 };
		std::atomic<uint64_t> lastFrameTickMs{ 0 };
		// Client-side present tracking: SERVER-frame batches actually presented
		// (the USER_UPDATE drain loop), and their summed enqueue->on-glass latency.
		// Cursor-nudge / overlay re-presents (presentWindows) are deliberately NOT
		// counted — they would swamp the signal at ~120 Hz whenever the mouse moves.
		// The drain loop never drops batches, so a slow client shows up as RISING
		// LATENCY (and draw < rx only when the event loop itself stalls, e.g. a
		// window drag's modal loop).
		std::atomic<uint64_t> presents{ 0 };
		std::atomic<uint64_t> presentLatencyMsSum{ 0 };
		std::atomic<uint32_t> maxPresentLatencyMs{ 0 };
		// CADENCE ATTRIBUTION — a per-second count can look perfect while frames
		// arrive in bursts, which is exactly what "metrics fine but video glitchy"
		// means. Three max-gap meters, one per leg:
		//   SOURCE  — deltas of the SERVER's StartFrame timestamps: uneven here
		//             means capture/encode judder on the guest, baked in at origin.
		//   ARRIVAL — deltas of endPaint wall-clock (maxGapMs above): uneven here
		//             but even at source = network/relay jitter.
		//   PRESENT — deltas of on-glass presents: uneven only here = client-side
		//             pacing (upload/present stalls, event-loop hiccups).
		std::atomic<uint32_t> maxSrcGapMs{ 0 };
		std::atomic<uint32_t> lastSrcMsOfDay{ UINT32_MAX }; // UINT32_MAX = none seen yet
		std::atomic<uint64_t> srcFrames{ 0 };
		std::atomic<uint32_t> maxPresentGapMs{ 0 };
		std::atomic<uint64_t> lastPresentTickMs{ 0 };
		uint64_t lastSampleTickMs = 0; // SDL-thread only
		std::string line;              // SDL-thread only (cached display text)
		// 1 Hz text mirror of the HUD line (path via DESKTOPARK_PERF_LOG, set by
		// the launcher next to the wlog). Flushed per line so the LAST sample
		// before a crash survives. SDL-thread only.
		std::FILE* logFile = nullptr;
		bool logOpenTried = false;
	};
	PerfHud _perf;

	std::map<SDL_DisplayID, rdpMonitor> _displays;
	std::map<SDL_WindowID, SdlWindow> _windows;
	std::map<SDL_DisplayID, std::pair<SDL_Rect, SDL_Rect>> _offsets;

	uint32_t _windowWidth = 0;
	uint32_t _windowHeigth = 0;
	WinPREvent _windowsCreatedEvent;
	std::thread _thread;
	std::vector<COMMAND_LINE_ARGUMENT_A> _args;
	std::vector<rdpPointer*> _valid_pointers;
};
