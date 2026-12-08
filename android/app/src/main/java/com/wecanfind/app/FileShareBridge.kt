package com.wecanfind.app

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File

/**
 * Handles saving Base64 exported files (.md reports, .json backups, .zip portable vaults)
 * to Downloads (MediaStore on Android 10+) and opening Android's native Share sheet
 * so users can send files to WeChat / QQ / Feishu / PC in one tap.
 *
 * Split into prepareFile() (IO thread) and presentExport() (Main thread) so large ZIP exports never block UI.
 */
object FileShareBridge {

    data class PreparedExport(
        val safeName: String,
        val cleanMime: String,
        val cacheFile: File,
        val savedToDownloads: Boolean
    )

    fun prepareFile(context: Context, rawFilename: String, mime: String, base64Data: String): PreparedExport {
        val cleaned = rawFilename
            .replace(Regex("[\\\\/:*?\"<>|\\r\\n\\t\\u0000]+"), "_")
            .trim()
            .trimStart('.')
        val safeName = if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
            "we-can-find-export.bin"
        } else {
            cleaned
        }
        val cleanMime = mime.substringBefore(';').trim().ifEmpty { "application/octet-stream" }
        val bytes = Base64.decode(base64Data, Base64.DEFAULT)

        // 1. Copy into public Downloads/we-can-find (Android 10+ MediaStore, zero storage permission!)
        var savedToDownloads = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            savedToDownloads = runCatching {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                    put(MediaStore.Downloads.MIME_TYPE, cleanMime)
                    put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/we-can-find")
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = context.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    context.contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                    val doneVals = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                    context.contentResolver.update(uri, doneVals, null, null)
                    true
                } else {
                    false
                }
            }.getOrDefault(false)
        }

        // 2. Write shareable FileProvider copy inside cacheDir/exports
        val exportDir = File(context.cacheDir, "exports").apply { mkdirs() }
        exportDir.listFiles()?.sortedByDescending { it.lastModified() }?.drop(8)?.forEach { it.delete() }
        val outFile = File(exportDir, safeName)
        outFile.writeBytes(bytes)

        return PreparedExport(
            safeName = safeName,
            cleanMime = cleanMime,
            cacheFile = outFile,
            savedToDownloads = savedToDownloads
        )
    }

    fun presentExport(context: Context, prepared: PreparedExport, openShare: Boolean) {
        // On Android 8-9 (where MediaStore.Downloads is unavailable) or if Downloads save failed,
        // automatically open Share/Save sheet instead of showing a misleading "saved to Downloads" Toast!
        if (openShare || !prepared.savedToDownloads) {
            val contentUri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                prepared.cacheFile
            )
            val shareIntent = Intent(Intent.ACTION_SEND).apply {
                type = prepared.cleanMime
                putExtra(Intent.EXTRA_STREAM, contentUri)
                putExtra(Intent.EXTRA_SUBJECT, prepared.safeName)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(shareIntent, "分享或保存 ${prepared.safeName}").apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(chooser)
        } else {
            Toast.makeText(context, "已保存到 下载/we-can-find/${prepared.safeName}", Toast.LENGTH_SHORT).show()
        }
    }
}
