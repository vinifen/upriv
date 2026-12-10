package expo.modules.uprivcore

import android.app.Activity
import android.content.Context
import android.os.Build
import android.os.Bundle
import expo.modules.core.interfaces.Package
import expo.modules.core.interfaces.ReactActivityLifecycleListener

/** What Upriv adds to its activity, found by Expo's autolinking. */
class UprivCorePackage : Package {
  override fun createReactActivityLifecycleListeners(
    activityContext: Context?,
  ): List<ReactActivityLifecycleListener> = listOf(NoRecentsPicture)
}

/**
 * From Android 13 the recent apps screen shows no picture of Upriv's window,
 * so no file or vault a picture would catch stays there. Screenshots stay
 * allowed. Earlier Android has only `FLAG_SECURE`, which blocks screenshots
 * too, so there the recent apps screen keeps its picture.
 */
private object NoRecentsPicture : ReactActivityLifecycleListener {
  override fun onCreate(activity: Activity, savedInstanceState: Bundle?) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      activity.setRecentsScreenshotEnabled(false)
    }
  }
}
