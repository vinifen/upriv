package expo.modules.uprivcore

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import expo.modules.kotlin.activityresult.AppContextActivityResultContract
import java.io.File
import java.io.IOException
import java.io.Serializable
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/** `openingAt`: the `content://` folder the screen opens on, or empty for the system's choice. */
internal data class PickFilesRequest(val multiple: Boolean, val openingAt: String) : Serializable

internal data class SaveFileRequest(
  val name: String,
  val mimeType: String,
  val openingAt: String,
) : Serializable

/** The system's file screen. Answers the documents picked, or none when the person goes back. */
internal class PickFiles : AppContextActivityResultContract<PickFilesRequest, List<Uri>> {
  override fun createIntent(context: Context, input: PickFilesRequest): Intent =
    documentIntent(Intent.ACTION_OPEN_DOCUMENT, "*/*", input.openingAt)
      .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, input.multiple)

  override fun parseResult(input: PickFilesRequest, resultCode: Int, intent: Intent?): List<Uri> {
    if (resultCode != Activity.RESULT_OK || intent == null) return emptyList()
    val several = intent.clipData ?: return listOfNotNull(intent.data)
    return (0 until several.itemCount).mapNotNull { several.getItemAt(it).uri }
  }
}

/** The system's save screen. Answers the document it made, or `null` when the person goes back. */
internal class SaveFile : AppContextActivityResultContract<SaveFileRequest, Uri?> {
  override fun createIntent(context: Context, input: SaveFileRequest): Intent =
    documentIntent(Intent.ACTION_CREATE_DOCUMENT, input.mimeType, input.openingAt)
      .putExtra(Intent.EXTRA_TITLE, input.name)

  override fun parseResult(input: SaveFileRequest, resultCode: Int, intent: Intent?): Uri? =
    intent?.data.takeIf { resultCode == Activity.RESULT_OK }
}

private fun documentIntent(action: String, mimeType: String, openingAt: String): Intent =
  Intent(action).addCategory(Intent.CATEGORY_OPENABLE).setType(mimeType).apply {
    if (openingAt.isNotEmpty()) {
      putExtra(DocumentsContract.EXTRA_INITIAL_URI, Uri.parse(openingAt))
    }
  }

/** A picked document, by the name its provider gives it; `size` is `-1` when it does not tell. */
internal data class PickedFile(val uri: Uri, val name: String, val size: Long) {
  fun toMap(): Map<String, Any> =
    mapOf("uri" to uri.toString(), "name" to name, "size" to size.toDouble())
}

internal fun pickedFile(context: Context, uri: Uri): PickedFile {
  val inAddress = uri.lastPathSegment.orEmpty().substringAfterLast('/')
  val columns = arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
  context.contentResolver.query(uri, columns, null, null, null)?.use { row ->
    if (row.moveToFirst()) {
      val size = if (row.isNull(1)) -1L else row.getLong(1)
      return PickedFile(uri, row.getString(0) ?: inAddress, size)
    }
  }
  return PickedFile(uri, inAddress, -1L)
}

private fun pickedCopies(context: Context) = File(context.cacheDir, "picked")

private val oldCopiesRemoved = AtomicBoolean()

/** Removes, once per launch, the copies of picked files an app that ended left. */
internal fun removeOldCopies(context: Context) {
  if (oldCopiesRemoved.compareAndSet(false, true)) pickedCopies(context).deleteRecursively()
}

/**
 * A copy of [file] in the app's cache, for work that needs a path. It keeps
 * the extension, which tells what the file is. A copy cut off leaves nothing.
 */
internal fun cachedCopy(context: Context, file: PickedFile): PickedFile {
  val folder = pickedCopies(context).apply { mkdirs() }
  val extension = file.name.substringAfterLast('.', "").filter(Char::isLetterOrDigit)
  val name = listOf(UUID.randomUUID().toString(), extension).filter(String::isNotEmpty)
  val copy = File(folder, name.joinToString("."))
  try {
    val source = context.contentResolver.openInputStream(file.uri)
      ?: throw IOException("the document does not open")
    source.use { from -> copy.outputStream().use { from.copyTo(it) } }
  } catch (error: Throwable) {
    copy.delete()
    throw error
  }
  return PickedFile(Uri.fromFile(copy), file.name, copy.length())
}

/** Writes `bytes` into the document `uri` the save screen made. A write that fails leaves no document. */
internal fun writeDocument(context: Context, uri: Uri, bytes: ByteArray) {
  try {
    val out = context.contentResolver.openOutputStream(uri, "wt")
      ?: throw IOException("the document does not open")
    out.use { it.write(bytes) }
  } catch (error: Throwable) {
    runCatching { DocumentsContract.deleteDocument(context.contentResolver, uri) }
    throw error
  }
}
