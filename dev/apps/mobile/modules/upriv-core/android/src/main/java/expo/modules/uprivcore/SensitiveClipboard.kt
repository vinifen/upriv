package expo.modules.uprivcore

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import java.util.UUID
import uniffi.upriv_ffi.ClipboardCallback

/**
 * The phone's sensitive clipboard: core's bridge for the copies a vault's
 * file manager makes (upriv-core `clipboard`).
 *
 * A copy goes on the clipboard with the sensitive extra (Android 13 and later
 * show dots in the copy preview, and keyboards keep it out of their history;
 * the same key goes on older versions, where some keyboards read it) and an
 * id of Upriv's own. At the vault's close core asks to clear it: the clip
 * goes only while the clip in place carries that id, read from its
 * description and never from its text, so another app's clip raises no
 * "pasted from your clipboard" notice. While Android lets Upriv read none of
 * it (Upriv not in front), nothing is cleared.
 *
 * A copy Android makes on its own (press and hold in the editor, a selection
 * in the PDF page) is the system's: Upriv does not mark it, watch for it, or
 * clear it. Nothing here throws into Rust.
 */
internal class SensitiveClipboard(context: Context) : ClipboardCallback {
  private val clipboard: ClipboardManager? =
    context.applicationContext.getSystemService(ClipboardManager::class.java)

  /** The id of the copy now on the clipboard, or `""` when it took none. */
  override fun writeSensitive(text: String): String {
    val manager = clipboard ?: return ""
    return try {
      val id = UUID.randomUUID().toString()
      val clip = ClipData.newPlainText("", text)
      clip.description.extras =
        PersistableBundle().apply {
          putBoolean(SENSITIVE_KEY, true)
          putString(COPY_ID_KEY, id)
        }
      manager.setPrimaryClip(clip)
      id
    } catch (_: Throwable) {
      ""
    }
  }

  /** Whether the copy `mark` was still on the clipboard and is gone now. */
  override fun clearIfCurrent(mark: String): Boolean {
    val manager = clipboard ?: return false
    return try {
      val held = manager.primaryClipDescription?.extras?.getString(COPY_ID_KEY)
      if (held != mark) return false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        manager.clearPrimaryClip()
      } else {
        manager.setPrimaryClip(ClipData.newPlainText("", ""))
      }
      true
    } catch (_: Throwable) {
      false
    }
  }

  private companion object {
    /** `ClipDescription.EXTRA_IS_SENSITIVE` by its value: the constant exists from API 33. */
    const val SENSITIVE_KEY = "android.content.extra.IS_SENSITIVE"

    /** Upriv's own extra: the id of the copy it made. */
    const val COPY_ID_KEY = "app.upriv.copy_id"
  }
}
