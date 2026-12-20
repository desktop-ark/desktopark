package com.desktopark.client

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Secrets at rest — the Android twin of the Windows Credential Manager entry.
 *
 * Values are AES-256-GCM encrypted with a key that lives in the Android
 * Keystore (non-exportable; hardware-backed where the device has it) and only
 * the ciphertext is written to app-private SharedPreferences. If the key is
 * ever invalidated, reads return null and the user simply signs in again.
 */
object SecretStore {
    private const val TAG = "DesktopArk"
    private const val KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "desktopark_secret_v1"
    private const val PREFS = "desktopark_secure"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_TAG_BITS = 128

    /** Only names Rust actually uses (api.rs). Anything else is refused. */
    private val ALLOWED_KEYS = setOf("desktop_bearer_token")
    /** Bearer tokens are well under this; caps what can be written. */
    const val MAX_VALUE_LEN = 8192

    fun isAllowedKey(key: String) = key in ALLOWED_KEYS

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        gen.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    fun put(ctx: Context, name: String, value: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val ct = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val packed = b64(cipher.iv) + ":" + b64(ct)
        prefs(ctx).edit().putString(name, packed).apply()
    }

    fun get(ctx: Context, name: String): String? {
        val packed = prefs(ctx).getString(name, null) ?: return null
        return try {
            val (iv, ct) = packed.split(':', limit = 2).let { unb64(it[0]) to unb64(it[1]) }
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(GCM_TAG_BITS, iv))
            String(cipher.doFinal(ct), Charsets.UTF_8)
        } catch (e: Exception) {
            // Corrupt entry or invalidated key: drop it; the user re-signs in.
            Log.w(TAG, "secret '$name' unreadable, clearing: $e")
            delete(ctx, name)
            null
        }
    }

    fun delete(ctx: Context, name: String) {
        prefs(ctx).edit().remove(name).apply()
    }

    private fun b64(b: ByteArray) = Base64.encodeToString(b, Base64.NO_WRAP)
    private fun unb64(s: String) = Base64.decode(s, Base64.NO_WRAP)
}
