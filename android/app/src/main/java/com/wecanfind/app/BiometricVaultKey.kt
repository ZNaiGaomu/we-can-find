package com.wecanfind.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import java.security.KeyStore
import java.security.MessageDigest
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Optional hardware-backed biometric unlock for the user's LocalVault secondary password.
 * Stores ONLY AES-256-GCM ciphertext whose key lives strictly inside AndroidKeyStore
 * and requires fresh biometric authentication per decrypt. Never stores plaintext!
 *
 * Hardening:
 * - SHA-256 hashed aliases prevent collisions across Unicode / CJK usernames
 * - Timestamped staging alias ensures canceling re-enrollment never destroys an existing credential
 * - Only clears stored ciphertext on permanent key invalidation / AEAD tag mismatch
 */
class BiometricVaultKey(private val activity: FragmentActivity) {

    private val prefs by lazy {
        activity.getSharedPreferences("wcf_bio_vault", Context.MODE_PRIVATE)
    }

    fun isAvailable(): Boolean {
        val bm = BiometricManager.from(activity)
        return bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) ==
            BiometricManager.BIOMETRIC_SUCCESS
    }

    fun hasCredential(username: String): Boolean {
        val key = userSlot(username)
        if (key.isEmpty()) return false
        return !prefs.getString("ct_$key", null).isNullOrEmpty() &&
            !prefs.getString("iv_$key", null).isNullOrEmpty()
    }

    fun clearCredential(username: String) {
        val slot = userSlot(username)
        if (slot.isEmpty()) return
        val savedAlias = prefs.getString("alias_$slot", null)
        prefs.edit()
            .remove("ct_$slot")
            .remove("iv_$slot")
            .remove("alias_$slot")
            .apply()
        if (!savedAlias.isNullOrBlank()) deleteKeyAlias(savedAlias)
        deleteKeyAlias(baseAlias(slot))
    }

    fun enroll(username: String, secondPassword: String, onDone: (Boolean, String) -> Unit) {
        val user = username.trim()
        val slot = userSlot(user)
        if (slot.isEmpty()) {
            onDone(false, "用户名无效")
            return
        }
        if (!isAvailable()) {
            onDone(false, "当前设备未启用强生物识别（指纹/人脸）")
            return
        }
        val stagedAlias = "${baseAlias(slot)}_${System.currentTimeMillis()}"
        try {
            val secretKey = createHardwareKey(stagedAlias)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, secretKey)

            val prompt = BiometricPrompt(
                activity,
                ContextCompat.getMainExecutor(activity),
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        try {
                            val authedCipher = result.cryptoObject?.cipher ?: throw IllegalStateException("Cipher missing")
                            val ct = authedCipher.doFinal(secondPassword.toByteArray(Charsets.UTF_8))
                            val iv = authedCipher.iv
                            val oldAlias = prefs.getString("alias_$slot", null)
                            prefs.edit()
                                .putString("ct_$slot", Base64.encodeToString(ct, Base64.NO_WRAP))
                                .putString("iv_$slot", Base64.encodeToString(iv, Base64.NO_WRAP))
                                .putString("alias_$slot", stagedAlias)
                                .apply()
                            if (!oldAlias.isNullOrBlank() && oldAlias != stagedAlias) {
                                deleteKeyAlias(oldAlias)
                            }
                            onDone(true, "ok")
                        } catch (e: Exception) {
                            deleteKeyAlias(stagedAlias)
                            onDone(false, "硬件加密失败: ${e.message}")
                        }
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        // Cancel / error cleans up ONLY staged alias, leaving any previous enrolled key intact!
                        deleteKeyAlias(stagedAlias)
                        onDone(false, errString.toString())
                    }
                }
            )
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle("开启指纹 / 人脸快捷解锁")
                .setSubtitle("验证本人身份，将二次密码加密锁入硬件安全芯片")
                .setNegativeButtonText("取消")
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .build()
            prompt.authenticate(info, BiometricPrompt.CryptoObject(cipher))
        } catch (e: Exception) {
            deleteKeyAlias(stagedAlias)
            onDone(false, "无法初始化安全芯片: ${e.message}")
        }
    }

    fun unlock(username: String, onDone: (Boolean, String) -> Unit) {
        val user = username.trim()
        val slot = userSlot(user)
        val ctB64 = prefs.getString("ct_$slot", null)
        val ivB64 = prefs.getString("iv_$slot", null)
        if (ctB64.isNullOrEmpty() || ivB64.isNullOrEmpty()) {
            onDone(false, "尚未开启指纹快捷解锁")
            return
        }
        try {
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val activeAlias = prefs.getString("alias_$slot", null) ?: baseAlias(slot)
            val secretKey = (ks.getKey(activeAlias, null) as? SecretKey)
            if (secretKey == null) {
                clearCredential(user)
                onDone(false, "安全密钥已失效，请手动输入二次密码后重新开启")
                return
            }
            val iv = Base64.decode(ivB64, Base64.NO_WRAP)
            val ct = Base64.decode(ctB64, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(128, iv))

            val prompt = BiometricPrompt(
                activity,
                ContextCompat.getMainExecutor(activity),
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        try {
                            val authedCipher = result.cryptoObject?.cipher ?: throw IllegalStateException("Cipher missing")
                            val plain = String(authedCipher.doFinal(ct), Charsets.UTF_8)
                            onDone(true, plain)
                        } catch (e: AEADBadTagException) {
                            clearCredential(user)
                            onDone(false, "安全密钥校验失败，请手动输入二次密码后重新开启")
                        } catch (e: Exception) {
                            onDone(false, "安全芯片解密异常: ${e.message}")
                        }
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        onDone(false, errString.toString())
                    }
                }
            )
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle("验证身份以解锁本地存档")
                .setSubtitle("账号：$user")
                .setNegativeButtonText("改用密码输入")
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .build()
            prompt.authenticate(info, BiometricPrompt.CryptoObject(cipher))
        } catch (e: KeyPermanentlyInvalidatedException) {
            clearCredential(user)
            onDone(false, "指纹密钥已失效（系统变更了指纹/锁屏），请手动输入二次密码后重新开启")
        } catch (e: UnrecoverableKeyException) {
            clearCredential(user)
            onDone(false, "指纹密钥无法恢复，请手动输入二次密码后重新开启")
        } catch (e: Exception) {
            onDone(false, "生物识别暂不可用，请手动输入二次密码 (${e.message})")
        }
    }

    private fun userSlot(user: String): String {
        val clean = user.trim()
        if (clean.isEmpty()) return ""
        val digest = MessageDigest.getInstance("SHA-256").digest(clean.toByteArray(Charsets.UTF_8))
        return digest.take(16).joinToString("") { "%02x".format(it) }
    }

    private fun baseAlias(slot: String): String = "wcf_sec_pwd_$slot"

    private fun deleteKeyAlias(alias: String) {
        runCatching {
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            if (ks.containsAlias(alias)) ks.deleteEntry(alias)
        }
    }

    private fun createHardwareKey(alias: String): SecretKey {
        val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true)
            .build()
        kg.init(spec)
        return kg.generateKey()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}
