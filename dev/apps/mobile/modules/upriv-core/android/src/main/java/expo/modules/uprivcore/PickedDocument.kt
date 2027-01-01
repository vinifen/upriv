package expo.modules.uprivcore

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract.Document
import java.io.FileNotFoundException
import org.json.JSONObject
import uniffi.upriv_ffi.SafFsCallback

/**
 * One file the person picked on the system's file screen, mounted for core to
 * read: the mount's root is the file itself. It answers what it is and opens
 * it, and nothing else, so nothing writes to it or looks beside it. Nothing is
 * copied into app storage.
 */
internal class PickedDocument(private val context: Context, private val uri: Uri) : SafFsCallback {
  override fun dispatch(op: String, payload: String): String = try {
    val request = JSONObject(payload)
    when {
      request.optString("rel").isNotEmpty() -> refuse("invalid_input")
      op == "stat" -> stat()
      op == "open" && !request.optBoolean("write") -> open()
      else -> refuse("permission_denied")
    }
  } catch (_: FileNotFoundException) {
    refuse("not_found")
  } catch (_: SecurityException) {
    refuse("permission_denied")
  } catch (_: Exception) {
    refuse("other")
  }

  /** A size or a date the provider does not tell is left out. */
  private fun stat(): String {
    val reply = JSONObject().put("ok", true)
    // Every column: a provider may fail a query that names one it does not have.
    val row = context.contentResolver.query(uri, null, null, null, null)
      ?: return reply.put("kind", "missing").toString()
    return row.use {
      if (!it.moveToFirst()) return reply.put("kind", "missing").toString()
      val told = listOf(Document.COLUMN_SIZE to "len", Document.COLUMN_LAST_MODIFIED to "mtime")
      for ((column, key) in told) {
        val index = it.getColumnIndex(column)
        if (index >= 0 && !it.isNull(index)) reply.put(key, it.getLong(index))
      }
      reply.put("kind", "file").toString()
    }
  }

  /** The file, or the pipe a provider hands it through, as one in the cloud. Core owns what it gets. */
  private fun open(): String {
    val descriptor = context.contentResolver.openFileDescriptor(uri, "r")
      ?: return refuse("other")
    return JSONObject().put("ok", true).put("fd", descriptor.detachFd()).toString()
  }

  private fun refuse(code: String): String =
    JSONObject().put("ok", false).put("err", code).put("message", "picked file").toString()
}
