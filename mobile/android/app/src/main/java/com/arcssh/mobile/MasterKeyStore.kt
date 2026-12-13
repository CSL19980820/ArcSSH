package com.arcssh.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Generates and unwraps the 32-byte ArcSSH vault master key using AndroidKeyStore
 * hardware-backed AES-256-GCM key encryption.
 *
 * Security invariants:
 * - The raw 32-byte master key is NEVER persisted in plaintext.
 * - Only the AES-GCM wrapped blob (12-byte IV || ciphertext || 16-byte tag) is stored in
 *   private SharedPreferences (MODE_PRIVATE).
 * - If wrapped ciphertext already exists but cannot be unwrapped, this class fails closed
 *   instead of silently rotating the key and stranding existing encrypted host credentials.
 */
object MasterKeyStore {

    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "com.arcssh.mobile.master_kek_v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_IV_LENGTH_BYTES = 12
    private const val GCM_TAG_LENGTH_BITS = 128
    private const val MASTER_KEY_BYTES = 32

    private const val PREFS_NAME = "arcssh_keystore_vault"
    private const val PREF_WRAPPED_KEY = "wrapped_master_key_v1"

    private val lock = Any()

    /**
     * Loads the existing 32-byte master key or generates and wraps a new one on first launch.
     * Returns the 64-char lowercase hex representation solely in memory.
     */
    fun loadOrCreateMasterKeyHex(context: Context): String {
        synchronized(lock) {
            val appCtx = context.applicationContext
            val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val wrappedBase64 = prefs.getString(PREF_WRAPPED_KEY, null)

            val rawKey: ByteArray = if (!wrappedBase64.isNullOrEmpty()) {
                unwrapMasterKey(wrappedBase64)
            } else {
                val generated = ByteArray(MASTER_KEY_BYTES)
                SecureRandom().nextBytes(generated)
                try {
                    val wrapped = wrapMasterKey(generated)
                    val committed = prefs.edit().putString(PREF_WRAPPED_KEY, wrapped).commit()
                    check(committed) { "Failed to persist wrapped ArcSSH master key" }
                    generated.copyOf()
                } finally {
                    generated.fill(0)
                }
            }

            return try {
                require(rawKey.size == MASTER_KEY_BYTES) {
                    "Unexpected master key length: ${rawKey.size} bytes"
                }
                toLowerHex(rawKey)
            } finally {
                rawKey.fill(0)
            }
        }
    }

    private fun getOrCreateKeyEncryptionKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) {
            return existing
        }

        val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build()

        keyGenerator.init(spec)
        return keyGenerator.generateKey()
    }

    private fun getExistingKeyEncryptionKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        return (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)
            ?: throw IllegalStateException(
                "AndroidKeyStore KEK '$KEY_ALIAS' is missing while wrapped vault key exists"
            )
    }

    private fun wrapMasterKey(rawKey: ByteArray): String {
        val kek = getOrCreateKeyEncryptionKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, kek)
        val iv = cipher.iv
        require(iv != null && iv.size == GCM_IV_LENGTH_BYTES) {
            "Unexpected GCM IV length: ${iv?.size ?: 0}"
        }
        val encrypted = cipher.doFinal(rawKey)
        val payload = ByteArray(iv.size + encrypted.size)
        System.arraycopy(iv, 0, payload, 0, iv.size)
        System.arraycopy(encrypted, 0, payload, iv.size, encrypted.size)
        return Base64.encodeToString(payload, Base64.NO_WRAP)
    }

    private fun unwrapMasterKey(wrappedBase64: String): ByteArray {
        val payload = Base64.decode(wrappedBase64, Base64.NO_WRAP)
        require(payload.size > GCM_IV_LENGTH_BYTES + (GCM_TAG_LENGTH_BITS / 8)) {
            "Corrupted wrapped master key payload"
        }
        val iv = payload.copyOfRange(0, GCM_IV_LENGTH_BYTES)
        val ciphertext = payload.copyOfRange(GCM_IV_LENGTH_BYTES, payload.size)

        val kek = getExistingKeyEncryptionKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, kek, GCMParameterSpec(GCM_TAG_LENGTH_BITS, iv))
        return cipher.doFinal(ciphertext)
    }

    private fun toLowerHex(bytes: ByteArray): String {
        val hexChars = "0123456789abcdef"
        val out = CharArray(bytes.size * 2)
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xFF
            out[i * 2] = hexChars[v ushr 4]
            out[i * 2 + 1] = hexChars[v and 0x0F]
        }
        return String(out)
    }
}
