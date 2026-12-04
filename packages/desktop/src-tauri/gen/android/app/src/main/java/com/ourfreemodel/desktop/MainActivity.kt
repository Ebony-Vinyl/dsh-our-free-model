package com.ourfreemodel.desktop

import android.os.Bundle
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
  }

  // Android WebView 只有在可聚焦时才会把输入框的焦点交给输入法。
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webView.isFocusable = true
    webView.isFocusableInTouchMode = true
    webView.requestFocus()
  }
}
