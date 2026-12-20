package com.desktopark.client

import android.app.Activity
import android.content.Intent
import android.util.Log
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.freerdp.freerdpcore.application.GlobalApp
import com.freerdp.freerdpcore.domain.BookmarkBase
import com.freerdp.freerdpcore.presentation.SessionActivity
import com.freerdp.freerdpcore.services.LibFreeRDP
import com.freerdp.freerdpcore.services.PendingSessions

// ============================================================================
// Native half of src-tauri/src/mobile.rs. Called ONLY from Rust
// (run_mobile_plugin) — no capability grants these to the webview, so page JS
// can't read the token or launch sessions directly.
//
// Every argument is re-validated here: the Rust side validates too, but this is
// the last hop before the engine.
// ============================================================================

@InvokeArg
class SecretArgs {
    lateinit var key: String
    var value: String? = null
}

@InvokeArg
class SessionArgs {
    lateinit var host: String
    var port: Int = 0
    lateinit var username: String
    lateinit var password: String
    lateinit var title: String
    lateinit var codec: String
    lateinit var perf: String
    lateinit var transport: String
}

@TauriPlugin
class ArkPlugin(private val activity: Activity) : Plugin(activity) {

    // ---- secrets (Keystore-backed) -----------------------------------------

    @Command
    fun secretGet(invoke: Invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        if (!SecretStore.isAllowedKey(args.key)) return invoke.reject("Secure storage unavailable.")
        try {
            invoke.resolve(JSObject().put("value", SecretStore.get(activity, args.key)))
        } catch (e: Exception) {
            Log.e(TAG, "secretGet failed: $e")
            invoke.reject("Secure storage unavailable.")
        }
    }

    @Command
    fun secretSet(invoke: Invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        val value = args.value
        if (!SecretStore.isAllowedKey(args.key) || value == null || value.length > SecretStore.MAX_VALUE_LEN) {
            return invoke.reject("Secure storage unavailable.")
        }
        try {
            SecretStore.put(activity, args.key, value)
            invoke.resolve(JSObject())
        } catch (e: Exception) {
            Log.e(TAG, "secretSet failed: $e")
            invoke.reject("Secure storage unavailable.")
        }
    }

    @Command
    fun secretDelete(invoke: Invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        if (!SecretStore.isAllowedKey(args.key)) return invoke.reject("Secure storage unavailable.")
        SecretStore.delete(activity, args.key)
        invoke.resolve(JSObject())
    }

    // ---- sessions ----------------------------------------------------------

    @Command
    fun startSession(invoke: Invoke) {
        val a = invoke.parseArgs(SessionArgs::class.java)
        if (!isValidIpv4(a.host) || a.port !in 1..65535 ||
            a.username.isBlank() || a.username.length > USERNAME_MAX_LEN || hasControl(a.username) ||
            a.password.isEmpty() || a.password.length > PASSWORD_MAX_LEN || hasControl(a.password) ||
            a.codec !in CODECS || a.perf !in PERFS
        ) {
            return invoke.reject("Couldn't start the remote desktop session.")
        }

        val bookmark = BookmarkBase().apply {
            setLabel(a.title.take(TITLE_MAX_LEN))
            setHostname(a.host)
            setPort(a.port)
            // UI already domain-qualified it (DOMAIN\user / .\user); FreeRDP splits it.
            setUsername(a.username)
            setDomain("")
            setPassword(a.password)
        }
        applyCodec(bookmark.performanceFlags, a.codec)
        applyPerf(bookmark.performanceFlags, a.perf)
        bookmark.advancedSettings.apply {
            setRedirectSound(0)          // play on this device
            setRedirectMicrophone(false) // not offered in v1 (no RECORD_AUDIO)
            setRedirectSDCard(false)
            setSecurity(0)               // negotiate (NLA with our creds)
        }

        val ticket = PendingSessions.put(bookmark)
        Log.i(TAG, "startSession: ${a.transport} -> ${a.host}:${a.port} codec=${a.codec} perf=${a.perf}")
        activity.runOnUiThread {
            val intent = Intent(activity, SessionActivity::class.java)
                .putExtra(SessionActivity.PARAM_PENDING_SESSION, ticket)
            activity.startActivity(intent)
        }
        invoke.resolve(JSObject())
    }

    /** Starting (ticket not yet claimed) or running counts as connected. */
    @Command
    fun sessionActive(invoke: Invoke) {
        val active = PendingSessions.hasPending() || GlobalApp.getSessions().isNotEmpty()
        invoke.resolve(JSObject().put("active", active))
    }

    @Command
    fun endSessions(invoke: Invoke) {
        PendingSessions.clear()
        for (s in GlobalApp.getSessions()) {
            LibFreeRDP.disconnect(s.instance)
        }
        invoke.resolve(JSObject())
    }

    private fun applyCodec(f: BookmarkBase.PerformanceFlags, codec: String) {
        // Mirrors build_rdp_args on desktop: h264 = /gfx:AVC444, progressive =
        // plain /gfx, rfx = RemoteFX, bitmap = no GFX pipeline.
        f.setGfx(codec == "h264" || codec == "progressive")
        f.setH264(codec == "h264")
        f.setRemoteFX(codec == "rfx")
    }

    private fun applyPerf(f: BookmarkBase.PerformanceFlags, perf: String) {
        val quality = perf != "speed"
        f.setWallpaper(quality)
        f.setTheming(quality)
        f.setFontSmoothing(quality)
        // Same as desktop on every tier: no window drag contents, no menu
        // animations, no desktop composition (kills the min/max animation).
        f.setFullWindowDrag(false)
        f.setMenuAnimations(false)
        f.setDesktopComposition(false)
    }

    private fun hasControl(s: String) = s.any { it.isISOControl() }

    private fun isValidIpv4(s: String): Boolean {
        val parts = s.split('.')
        return parts.size == 4 && parts.all { p ->
            p.isNotEmpty() && p.length <= 3 && p.all { it.isDigit() } &&
                !(p.length > 1 && p.startsWith('0')) && p.toInt() <= 255
        }
    }

    companion object {
        private const val TAG = "DesktopArk"
        // Mirror src-tauri/src/lib.rs input limits.
        private const val USERNAME_MAX_LEN = 255
        private const val PASSWORD_MAX_LEN = 256
        private const val TITLE_MAX_LEN = 64
        private val CODECS = setOf("h264", "progressive", "rfx", "bitmap")
        private val PERFS = setOf("speed", "quality", "balanced")
    }
}
