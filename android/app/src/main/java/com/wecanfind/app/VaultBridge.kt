package com.wecanfind.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.webkit.MimeTypeMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.FileNotFoundException
import java.util.concurrent.ConcurrentHashMap

/**
 * Fast, async Android Storage Access Framework (SAF) directory engine.
 * - Uses DocumentsContract queries + in-memory path->docId cache (avoids slow DocumentFile.findFile scans)
 * - Uses per-path Mutex + "wt" truncate output mode (prevents Android 10+ trailing garbage corruption!)
 * - Rejects path traversal ("..", null bytes, absolute paths)
 * - Persists folder permission across app restarts via takePersistableUriPermission
 */
class VaultBridge(private val context: Context) {

    private val prefs by lazy {
        context.getSharedPreferences("wcf_saf_vault", Context.MODE_PRIVATE)
    }
    private val docIdCache = ConcurrentHashMap<String, String>()
    private val pathLocks = ConcurrentHashMap<String, Mutex>()
    private val dirCreateLock = Mutex()

    private fun lockFor(key: String): Mutex = pathLocks.computeIfAbsent(key) { Mutex() }

    private fun sanitizeSegments(rawPath: String): List<String> {
        val norm = rawPath.replace('\\', '/').trim()
        require(norm.isNotEmpty() && !norm.startsWith("/") && !norm.contains('\u0000')) {
            "非法相对路径"
        }
        val segs = norm.split('/').filter { it.isNotEmpty() }
        require(segs.isNotEmpty()) { "路径不能为空" }
        for (s in segs) {
            require(s != "." && s != ".." && !s.contains(':')) { "禁止路径穿越: $s" }
        }
        return segs
    }

    fun savePickedTree(username: String, treeUri: Uri): JSONObject {
        val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        val persistedOk = runCatching {
            context.contentResolver.takePersistableUriPermission(treeUri, flags)
            context.contentResolver.persistedUriPermissions.any {
                it.uri == treeUri && it.isReadPermission && it.isWritePermission
            }
        }.getOrDefault(false)
        if (!persistedOk) {
            return JSONObject().apply {
                put("bound", false)
                put("error", "系统未授予该目录的持久化读写权限，请在内部存储中新建专属子目录后重试")
            }
        }
        val folderName = resolveTreeDisplayName(treeUri)
        val u = username.trim()
        prefs.edit()
            .putString("uri_$u", treeUri.toString())
            .putString("name_$u", folderName)
            .apply()
        clearCacheForUser(treeUri.toString())
        return JSONObject().apply {
            put("bound", true)
            put("folderName", folderName)
        }
    }

    fun unbindFolder(username: String) {
        val u = username.trim()
        val old = prefs.getString("uri_$u", null)
        prefs.edit().remove("uri_$u").remove("name_$u").apply()
        if (old != null) {
            clearCacheForUser(old)
            // Release persisted grant only if no other local account references the same URI
            val stillReferenced = prefs.all.entries.any { (k, v) -> k.startsWith("uri_") && v == old }
            if (!stillReferenced) {
                runCatching {
                    val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    context.contentResolver.releasePersistableUriPermission(Uri.parse(old), flags)
                }
            }
        }
    }

    fun getStatus(username: String): JSONObject {
        val u = username.trim()
        val uri = getAuthorizedTreeUri(u)
        return JSONObject().apply {
            put("bound", uri != null)
            put("folderName", if (uri != null) prefs.getString("name_$u", null) ?: resolveTreeDisplayName(uri) else "")
        }
    }

    suspend fun readText(username: String, relPath: String): String? = withContext(Dispatchers.IO) {
        val segs = sanitizeSegments(relPath)
        val treeUri = getAuthorizedTreeUri(username.trim()) ?: return@withContext null
        val docId = findDocId(treeUri, segs, createDirs = false) ?: return@withContext null
        val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
        try {
            context.contentResolver.openInputStream(docUri)?.use { input ->
                input.readBytes().toString(Charsets.UTF_8)
            }
        } catch (_e: FileNotFoundException) {
            docIdCache.remove(cacheKey(treeUri, segs))
            null
        } catch (_e: Exception) {
            docIdCache.remove(cacheKey(treeUri, segs))
            null
        }
    }

    suspend fun writeText(username: String, relPath: String, text: String): Boolean = withContext(Dispatchers.IO) {
        val segs = sanitizeSegments(relPath)
        val u = username.trim()
        val treeUri = getAuthorizedTreeUri(u) ?: throw IllegalStateException("尚未绑定手机本地文件夹")
        val lock = lockFor("$u::${segs.joinToString("/")}")
        lock.withLock {
            val parentSegs = segs.dropLast(1)
            val fileName = segs.last()
            val parentDocId = if (parentSegs.isEmpty()) {
                DocumentsContract.getTreeDocumentId(treeUri)
            } else {
                // Serialize directory creation across concurrent writers so ExternalStorageProvider never creates "dir (1)"
                dirCreateLock.withLock {
                    findDocId(treeUri, parentSegs, createDirs = true)
                } ?: throw IllegalStateException("无法创建子目录: ${parentSegs.joinToString("/")}")
            }

            val resolvedFileDocId: String = findChildByName(treeUri, parentDocId, fileName) ?: run {
                val parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, parentDocId)
                val mime = guessMime(fileName)
                val created = DocumentsContract.createDocument(context.contentResolver, parentUri, mime, fileName)
                    ?: throw IllegalStateException("无法创建文件: $relPath")
                DocumentsContract.getDocumentId(created)
                    ?: throw IllegalStateException("无法获取新建文件 ID: $relPath")
            }
            docIdCache[cacheKey(treeUri, segs)] = resolvedFileDocId
            val fileUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, resolvedFileDocId)
            val bytes = text.toByteArray(Charsets.UTF_8)

            // CRITICAL: Always open with "wt" (write + truncate) so shorter JSON never leaves trailing garbage bytes!
            val stream = try {
                context.contentResolver.openOutputStream(fileUri, "wt")
            } catch (_e: Exception) {
                context.contentResolver.openOutputStream(fileUri, "w")
            } ?: throw IllegalStateException("无法打开文件写入流: $relPath")

            stream.use { out ->
                out.write(bytes)
                out.flush()
            }
            true
        }
    }

    suspend fun listFiles(username: String, subDir: String): JSONArray = withContext(Dispatchers.IO) {
        val arr = JSONArray()
        val treeUri = getAuthorizedTreeUri(username.trim()) ?: return@withContext arr
        val dirDocId = if (subDir.isBlank()) {
            DocumentsContract.getTreeDocumentId(treeUri)
        } else {
            findDocId(treeUri, sanitizeSegments(subDir), createDirs = false) ?: return@withContext arr
        }
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId)
        val proj = arrayOf(
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED
        )
        context.contentResolver.query(childrenUri, proj, null, null, null)?.use { c ->
            while (c.moveToNext()) {
                val name = c.getString(0) ?: continue
                val mime = c.getString(1) ?: ""
                val size = c.getLong(2)
                val mtime = c.getLong(3)
                arr.put(JSONObject().apply {
                    put("name", name)
                    put("isDir", mime == DocumentsContract.Document.MIME_TYPE_DIR)
                    put("size", size)
                    put("lastModified", mtime)
                })
            }
        }
        arr
    }

    suspend fun getFingerprints(username: String, paths: List<String>): JSONObject = withContext(Dispatchers.IO) {
        val out = JSONObject()
        val treeUri = getAuthorizedTreeUri(username.trim()) ?: return@withContext out
        val proj = arrayOf(
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            DocumentsContract.Document.COLUMN_SIZE
        )
        for (p in paths) {
            val segs = runCatching { sanitizeSegments(p) }.getOrNull() ?: continue
            val docId = findDocId(treeUri, segs, createDirs = false)
            if (docId == null) {
                out.put(p, "")
                continue
            }
            val uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
            var fp = ""
            runCatching {
                context.contentResolver.query(uri, proj, null, null, null)?.use { c ->
                    if (c.moveToFirst()) {
                        fp = "${c.getLong(0)}:${c.getLong(1)}"
                    }
                }
            }
            out.put(p, fp)
        }
        out
    }

    private fun getAuthorizedTreeUri(username: String): Uri? {
        if (username.isEmpty()) return null
        val raw = prefs.getString("uri_$username", null) ?: return null
        val uri = runCatching { Uri.parse(raw) }.getOrNull() ?: return null
        val persisted = context.contentResolver.persistedUriPermissions
        val ok = persisted.any { it.uri == uri && it.isReadPermission && it.isWritePermission }
        return if (ok) uri else null
    }

    private fun findDocId(treeUri: Uri, segs: List<String>, createDirs: Boolean): String? {
        val fullKey = cacheKey(treeUri, segs)
        docIdCache[fullKey]?.let { cached ->
            if (documentExists(treeUri, cached)) return cached
            docIdCache.remove(fullKey)
        }

        var curDocId = DocumentsContract.getTreeDocumentId(treeUri)
        val built = mutableListOf<String>()
        for (i in segs.indices) {
            val seg = segs[i]
            built.add(seg)
            val ck = cacheKey(treeUri, built)
            val cached = docIdCache[ck]
            if (cached != null && documentExists(treeUri, cached)) {
                curDocId = cached
                continue
            }
            val resolvedChildId: String = findChildByName(treeUri, curDocId, seg) ?: run {
                if (!createDirs) return null
                val parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, curDocId)
                val created = DocumentsContract.createDocument(
                    context.contentResolver,
                    parentUri,
                    DocumentsContract.Document.MIME_TYPE_DIR,
                    seg
                ) ?: return null
                DocumentsContract.getDocumentId(created) ?: return null
            }
            docIdCache[ck] = resolvedChildId
            curDocId = resolvedChildId
        }
        return curDocId
    }

    private fun findChildByName(treeUri: Uri, parentDocId: String, displayName: String): String? {
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
        val proj = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME
        )
        return runCatching {
            context.contentResolver.query(childrenUri, proj, null, null, null)?.use { c ->
                while (c.moveToNext()) {
                    val id = c.getString(0) ?: continue
                    val name = c.getString(1) ?: continue
                    if (name == displayName) return@use id
                }
                null
            }
        }.getOrNull()
    }

    private fun documentExists(treeUri: Uri, docId: String): Boolean {
        val uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
        return runCatching {
            context.contentResolver.query(
                uri,
                arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID),
                null, null, null
            )?.use { it.moveToFirst() } ?: false
        }.getOrDefault(false)
    }

    private fun resolveTreeDisplayName(treeUri: Uri): String {
        val rootDocId = runCatching { DocumentsContract.getTreeDocumentId(treeUri) }.getOrNull()
        if (rootDocId != null) {
            val uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId)
            val queried = runCatching {
                context.contentResolver.query(
                    uri,
                    arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME),
                    null, null, null
                )?.use { if (it.moveToFirst()) it.getString(0) else null }
            }.getOrNull()
            if (!queried.isNullOrBlank()) return queried
            val tail = rootDocId.substringAfterLast('/').substringAfterLast(':')
            if (tail.isNotBlank()) return tail
        }
        return "手机本地文件夹"
    }

    private fun cacheKey(treeUri: Uri, segs: List<String>) = "$treeUri|${segs.joinToString("/")}"

    private fun clearCacheForUser(treePrefix: String) {
        val it = docIdCache.keys.iterator()
        while (it.hasNext()) {
            if (it.next().startsWith("$treePrefix|")) it.remove()
        }
    }

    private fun guessMime(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "").lowercase()
        val candidate = when (ext) {
            "json" -> "application/json"
            "txt" -> "text/plain"
            "zip" -> "application/zip"
            else -> return "application/octet-stream"
        }
        // Only pass a specific MIME when Android's MimeTypeMap maps it back to the exact same extension,
        // preventing ExternalStorageProvider from silently appending ".txt" onto ".log" or ".md" files!
        val mappedExt = MimeTypeMap.getSingleton().getExtensionFromMimeType(candidate)?.lowercase()
        return if (mappedExt == ext) candidate else "application/octet-stream"
    }
}
