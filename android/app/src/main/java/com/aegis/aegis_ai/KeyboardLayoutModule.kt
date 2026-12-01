package com.aegis.aegis_ai

import android.view.WindowManager
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.uimanager.ViewManager

class KeyboardLayoutModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
  override fun getName() = "AegisKeyboardLayout"

  @ReactMethod
  fun setMode(mode: String, promise: Promise) {
    UiThreadUtil.runOnUiThread {
      val activity = reactApplicationContext.currentActivity
      if (activity == null) {
        promise.resolve(false)
        return@runOnUiThread
      }

      val softInputMode = if (mode == "pan") {
        WindowManager.LayoutParams.SOFT_INPUT_ADJUST_PAN
      } else {
        WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
      }
      activity.window.setSoftInputMode(softInputMode)
      promise.resolve(true)
    }
  }
}

class KeyboardLayoutPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext) = listOf(KeyboardLayoutModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
