package expo.modules.uprivcore

import android.content.ComponentCallbacks
import android.content.Context
import android.content.res.Configuration

/**
 * What the phone's settings say about the room a text takes: the letter size and the display
 * size. One string, compared whole.
 */
internal fun textMetrics(configuration: Configuration): String =
  "${configuration.fontScale} ${configuration.densityDpi}"

/** The event of [TextMetricsWatch], with the new metrics in `metrics`. */
internal const val TEXT_METRICS_CHANGE = "onTextMetricsChange"

/** Tells each change of [textMetrics] while it is watching, also with the app on the screen. */
internal class TextMetricsWatch(private val onChange: (String) -> Unit) : ComponentCallbacks {
  private var watched: Context? = null
  private var last = ""

  @Synchronized
  fun start(context: Context) {
    if (watched != null) return
    val app = context.applicationContext
    last = textMetrics(app.resources.configuration)
    app.registerComponentCallbacks(this)
    watched = app
  }

  @Synchronized
  fun stop() {
    watched?.unregisterComponentCallbacks(this)
    watched = null
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    val now = textMetrics(newConfig)
    if (now == last) return
    last = now
    onChange(now)
  }

  override fun onLowMemory() = Unit
}
