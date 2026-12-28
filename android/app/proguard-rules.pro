# R8 runs on release builds only: a debug APK proves nothing about these rules.
#
# Capacitor ships its own rules (they keep every plugin class, ours included),
# and so do AndroidX and Play services. What follows is what nobody ships.

# @capgo/capacitor-updater has rules of its own but does not export them to the
# app (no consumerProguardFiles in its build.gradle), so they are repeated here.
-keepattributes *Annotation*, Signature
-keep class ee.forgr.capacitor_updater.** { *; }

# The same plugin looks these two up by name to stamp each page load
# (installReadyGenerationScript); renamed, the lookup fails with only a warning.
-keep class androidx.webkit.WebViewFeature {
    public static final java.lang.String DOCUMENT_START_SCRIPT;
    public static boolean isFeatureSupported(java.lang.String);
}
-keep class androidx.webkit.WebViewCompat {
    public static *** addDocumentStartJavaScript(android.webkit.WebView, java.lang.String, java.util.Set);
}

# Capacitor reads its own annotations at run time, but its rules keep only the
# classes that carry them. Nothing implements an annotation in code, so R8 took
# @CapacitorPlugin for always null and dropped what reads it: checkPermissions()
# answered nothing (measured 2026-12-28), which startLiveForeground() trips on
# before it can start the live service.
-keep @interface com.getcapacitor.** { *; }
