package com.aegis.aegis_ai

import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView

import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

import expo.modules.ReactActivityDelegateWrapper

/** Must equal App.tsx's SPLASH_START_WIDTH — the size React begins its grow
 *  from. This overlay holds the logo at exactly this size and never grows. */
private const val SPLASH_START_DP = 96f
private const val SPLASH_ASPECT = 178f / 230f

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Deliberately NOT SplashScreenManager.registerOnActivity(this). Expo's
    // manager shows the Android 12 system splash ICON, which SystemUI renders
    // through its own scaler, at a size it chooses (roughly 2/3 of a 240dp
    // box — `imageWidth` does not control it). That pipeline is both the
    // blurry one AND a size we cannot match, so the hand-off to React always
    // jumped. We draw our own overlay below at an exact dp we control.
    // If `expo prebuild` regenerates this file, restore this whole block.
    setTheme(R.style.AppTheme)
    super.onCreate(null)
    showNativeSplashOverlay()
  }

  /**
   * Native splash: the logo at SPLASH_START_DP, STATIC. It never grows.
   *
   * The GROW belongs to React (IntroSplash), which resamples the logo sharply
   * at every step. This layer must NOT animate the scale: an ImageView
   * scale-up rasterizes the drawable once and stretches that bitmap, so a
   * native grow looks blurry — that was the "blurry logo grows, then a sharp
   * one appears" bug. Staying small (a big downscale of the 920x712 asset)
   * keeps this frame crisp, and React grows from this exact size, so the
   * moving logo is the sharp one throughout.
   *
   * Keep SPLASH_START_DP equal to App.tsx's SPLASH_START_WIDTH, or React's
   * first frame will not line up with this one and the swap will jump.
   */
  private fun showNativeSplashOverlay() {
    val density = resources.displayMetrics.density
    val dp = { value: Float -> (value * density).toInt() }
    val logo = ImageView(this).apply {
      setImageResource(R.drawable.splash_window_logo_full)
      scaleType = ImageView.ScaleType.FIT_CENTER
    }
    val overlay = FrameLayout(this).apply {
      setBackgroundColor(Color.BLACK)
      addView(
        logo,
        FrameLayout.LayoutParams(dp(SPLASH_START_DP), dp(SPLASH_START_DP * SPLASH_ASPECT), Gravity.CENTER),
      )
    }
    addContentView(overlay, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

    // Fade out once React has painted its OWN matching small logo underneath.
    // React renders that small frame the instant IntroSplash mounts, so a
    // short grace after its view tree appears is enough — and because both
    // layers show the same sharp logo at the same size, the cross-fade is
    // between two identical pictures (invisible). React only begins its grow
    // after this fade is scheduled to be gone (its GROW_DELAY_MS), so the
    // moving logo is never hidden behind this overlay.
    val handler = Handler(Looper.getMainLooper())
    val startedAt = System.currentTimeMillis()
    var reactReadyAt = 0L
    var handedOff = false
    lateinit var poll: Runnable
    poll = Runnable {
      if (handedOff) return@Runnable
      val content = findViewById<ViewGroup>(android.R.id.content)
      // React's root is content's other child (works on both architectures).
      val reactHasContent = (0 until content.childCount)
        .map { content.getChildAt(it) }
        .any { it !== overlay && ((it as? ViewGroup)?.childCount ?: 0) > 0 }
      if (reactHasContent && reactReadyAt == 0L) reactReadyAt = System.currentTimeMillis()

      val now = System.currentTimeMillis()
      val paintedGrace = reactReadyAt != 0L && now - reactReadyAt >= 100L
      val timedOut = now - startedAt > 8000
      if (paintedGrace || timedOut) {
        handedOff = true
        overlay.animate().alpha(0f).setDuration(180).withEndAction {
          (overlay.parent as? ViewGroup)?.removeView(overlay)
        }.start()
      } else {
        handler.postDelayed(poll, 32)
      }
    }
    handler.postDelayed(poll, 32)
  }

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "main"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate {
    return ReactActivityDelegateWrapper(
          this,
          BuildConfig.IS_NEW_ARCHITECTURE_ENABLED,
          object : DefaultReactActivityDelegate(
              this,
              mainComponentName,
              fabricEnabled
          ){})
  }

  /**
    * Align the back button behavior with Android S
    * where moving root activities to background instead of finishing activities.
    * @see <a href="https://developer.android.com/reference/android/app/Activity#onBackPressed()">onBackPressed</a>
    */
  override fun invokeDefaultOnBackPressed() {
      if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
          if (!moveTaskToBack(false)) {
              // For non-root activities, use the default implementation to finish them.
              super.invokeDefaultOnBackPressed()
          }
          return
      }

      // Use the default back button implementation on Android S
      // because it's doing more than [Activity.moveTaskToBack] in fact.
      super.invokeDefaultOnBackPressed()
  }
}
