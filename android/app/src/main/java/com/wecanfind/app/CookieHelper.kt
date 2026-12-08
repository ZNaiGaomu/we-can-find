package com.wecanfind.app

import android.net.Uri
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject

object CookieHelper {

    fun getAll(details: JSONObject): JSONArray {
        val cm = CookieManager.getInstance()
        val url = details.optString("url", "").trim()
        val domain = details.optString("domain", "").trim().trimStart('.').lowercase()
        val urlsToQuery = linkedSetOf<String>()

        if (url.startsWith("http://") || url.startsWith("https://")) {
            urlsToQuery.add(url)
        }
        if (domain.isNotEmpty()) {
            urlsToQuery.add("https://$domain/")
            urlsToQuery.add("https://www.$domain/")
            when {
                domainMatches(domain, "xiaohongshu.com") -> {
                    urlsToQuery.add("https://edith.xiaohongshu.com/")
                    urlsToQuery.add("https://www.xiaohongshu.com/")
                }
                domainMatches(domain, "zhihu.com") -> {
                    urlsToQuery.add("https://www.zhihu.com/")
                    urlsToQuery.add("https://zhuanlan.zhihu.com/")
                    urlsToQuery.add("https://api.zhihu.com/")
                }
                domainMatches(domain, "bilibili.com") -> {
                    urlsToQuery.add("https://www.bilibili.com/")
                    urlsToQuery.add("https://api.bilibili.com/")
                    urlsToQuery.add("https://search.bilibili.com/")
                }
                domainMatches(domain, "youtube.com") -> {
                    urlsToQuery.add("https://www.youtube.com/")
                }
                domainMatches(domain, "douyin.com") -> {
                    urlsToQuery.add("https://www.douyin.com/")
                }
                domainMatches(domain, "weibo.com") -> {
                    urlsToQuery.add("https://weibo.com/")
                    urlsToQuery.add("https://s.weibo.com/")
                }
            }
        }

        val seen = linkedMapOf<String, JSONObject>()
        for (qUrl in urlsToQuery) {
            val host = runCatching { Uri.parse(qUrl).host }.getOrNull() ?: domain
            val cookieStr = runCatching { cm.getCookie(qUrl) }.getOrNull() ?: continue
            if (cookieStr.isBlank()) continue
            val parts = cookieStr.split(";")
            for (raw in parts) {
                val item = raw.trim()
                val eq = item.indexOf('=')
                if (eq <= 0) continue
                val name = item.substring(0, eq).trim()
                val value = item.substring(eq + 1).trim()
                if (name.isEmpty()) continue
                if (!seen.containsKey(name) || value.length > seen[name]!!.optString("value").length) {
                    seen[name] = JSONObject().apply {
                        put("name", name)
                        put("value", value)
                        put("domain", if (domain.isNotEmpty()) ".$domain" else host)
                        put("path", "/")
                        put("secure", qUrl.startsWith("https://"))
                        put("httpOnly", false)
                    }
                }
            }
        }

        val arr = JSONArray()
        for (obj in seen.values) arr.put(obj)
        return arr
    }

    /**
     * Precise per-domain cookie expiration (NEVER calls CookieManager.removeAllCookies(),
     * so logging out one source never signs out other sites or we-can-find itself!).
     */
    fun remove(details: JSONObject): JSONObject {
        val cm = CookieManager.getInstance()
        val url = details.optString("url", "").trim()
        val name = details.optString("name", "").trim()
        if (url.isNotEmpty() && name.isNotEmpty()) {
            val parsed = runCatching { Uri.parse(url) }.getOrNull()
            val host = parsed?.host?.lowercase() ?: ""
            val root = extractRootDomain(host)
            val targets = linkedSetOf(url)
            if (host.isNotEmpty()) targets.add("https://$host/")
            if (root.isNotEmpty()) {
                targets.add("https://$root/")
                targets.add("https://www.$root/")
            }
            for (tUrl in targets) {
                val secSuffix = if (tUrl.startsWith("https://", ignoreCase = true)) "; Secure" else ""
                cm.setCookie(tUrl, "$name=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=/")
                if (secSuffix.isNotEmpty()) {
                    // Covers __Host- and __Secure- cookies which require Secure attribute over HTTPS
                    cm.setCookie(tUrl, "$name=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=/$secSuffix")
                }
                if (host.isNotEmpty()) {
                    cm.setCookie(tUrl, "$name=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=/; Domain=$host$secSuffix")
                    cm.setCookie(tUrl, "$name=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=/; Domain=.$host$secSuffix")
                }
                if (root.isNotEmpty()) {
                    cm.setCookie(tUrl, "$name=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=/; Domain=$root$secSuffix")
                    cm.setCookie(tUrl, "$name=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=/; Domain=.$root$secSuffix")
                }
            }
            cm.flush()
        }
        return JSONObject().apply {
            put("url", url)
            put("name", name)
        }
    }

    fun flush() {
        runCatching { CookieManager.getInstance().flush() }
    }

    private fun domainMatches(domain: String, root: String): Boolean {
        return domain == root || domain.endsWith(".$root")
    }

    private fun extractRootDomain(host: String): String {
        val clean = host.trim().lowercase().removePrefix("www.")
        if (clean.isEmpty() || Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$").matches(clean)) return clean
        val parts = clean.split('.').filter { it.isNotEmpty() }
        if (parts.size <= 2) return clean
        val twoPartTlds = setOf("com.cn", "net.cn", "org.cn", "edu.cn", "gov.cn", "co.uk", "co.jp", "com.hk", "com.tw", "com.au")
        val lastTwo = "${parts[parts.size - 2]}.${parts[parts.size - 1]}"
        return if (twoPartTlds.contains(lastTwo) && parts.size >= 3) {
            "${parts[parts.size - 3]}.$lastTwo"
        } else {
            lastTwo
        }
    }
}
