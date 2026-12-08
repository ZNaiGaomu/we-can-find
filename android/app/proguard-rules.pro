# Keep WebView @JavascriptInterface bridges intact in minified release builds
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface, *Annotation*
-keep class com.wecanfind.app.** { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
