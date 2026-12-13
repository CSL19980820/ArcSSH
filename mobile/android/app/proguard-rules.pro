# Keep JNI bridge entry points and native methods
-keep class com.arcssh.mobile.CoreNative {
    *;
}

# Keep WebView @JavascriptInterface classes and methods
-keepattributes *Annotation*
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.arcssh.mobile.MainActivity$AndroidNativeBridge {
    *;
}
-keepclassmembers class com.arcssh.mobile.MainActivity$AndroidNativeBridge {
    *;
}
