# OFM Android Shell

`apps/mobile` is a minimal Java Android wrapper for the `/mobile` web application
served by OFM standalone. It stores only the normalized server URL and loads the
remote web app inside a WebView. The offline `setup.html` asset handles server
entry, validation feedback, and recovery after a failed load.

- Package: `com.ourfreemodel.mobile`
- SDK: min 26, compile 35, target 34
- Toolchain: JDK 17, Gradle 8.9, Android Gradle Plugin 8.7.3
- Runtime dependencies: Android framework APIs only

Build and device instructions are in
[`docs/mobile/ANDROID_BUILD.md`](../../docs/mobile/ANDROID_BUILD.md).
