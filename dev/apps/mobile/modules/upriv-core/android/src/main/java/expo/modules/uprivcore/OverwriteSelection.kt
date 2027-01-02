package expo.modules.uprivcore

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.storage.StorageManager
import android.system.Os
import android.system.OsConstants
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import expo.modules.kotlin.activityresult.AppContextActivityResultContract
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import uniffi.upriv_ffi.SafFsCallback
import uniffi.upriv_ffi.mountSafTreeFs

private const val STORAGE_PROVIDER = "com.android.externalstorage.documents"

/**
 * Temporary read/write grants only. Never stage an original in the import cache.
 * The screen opens on the phone's storage: a file taken from Recent or
 * Downloads comes from a provider [OverwriteSelection] cannot use.
 */
internal class PickOriginals : AppContextActivityResultContract<Boolean, List<Uri>> {
  override fun createIntent(context: Context, input: Boolean): Intent {
    val intent = if (input) Intent(Intent.ACTION_OPEN_DOCUMENT_TREE) else
      Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
        .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
    val storage = DocumentsContract.buildDocumentUri(STORAGE_PROVIDER, "primary:")
    return intent.putExtra(Intent.EXTRA_LOCAL_ONLY, true)
      .putExtra(DocumentsContract.EXTRA_INITIAL_URI, storage)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
  }

  override fun parseResult(input: Boolean, resultCode: Int, intent: Intent?): List<Uri> {
    if (resultCode != Activity.RESULT_OK || intent == null) return emptyList()
    val clip = intent.clipData ?: return listOfNotNull(intent.data)
    return (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
  }
}

/**
 * A picked original, mounted for core. One Upriv cannot reach comes back with
 * its name alone (`path` empty), and the others still go in.
 */
internal fun mountOriginal(context: Context, uri: Uri): Map<String, String> = try {
  OverwriteSelection(context, uri).mount()
} catch (_: Exception) {
  val name = runCatching { pickedFile(context, uri).name }.getOrNull()
  mapOf("key" to "", "path" to "", "label" to (name ?: uri.lastPathSegment.orEmpty()))
}

/** The picked document, or one inside the picked folder, is not there anymore. */
private class OriginalGone : Exception()

/** Only the platform's local external-storage provider has the hierarchical
 * volume:path document IDs this selection checks. No persisted URI grants. */
internal class OverwriteSelection(private val context: Context, private val uri: Uri) : SafFsCallback {
  private val tree = DocumentsContract.isTreeUri(uri)
  private val id = if (tree) DocumentsContract.getTreeDocumentId(uri) else DocumentsContract.getDocumentId(uri)
  private val resolver = context.contentResolver

  /**
   * Whether a file this selection renames can still be reached. Android 9's
   * provider renames it and then throws. Android 12 to 15 take the grant of a
   * file picked on its own away during the rename, and a picked folder's covers
   * the new name.
   */
  private val reachesRenamed = when (Build.VERSION.SDK_INT) {
    in 0..Build.VERSION_CODES.P -> false
    in Build.VERSION_CODES.S..Build.VERSION_CODES.VANILLA_ICE_CREAM -> tree
    else -> true
  }

  /** The top of a storage (`1A2B-3C4D:`) has no name of its own, so its storage's stands for it. */
  private val name =
    if (isTop(id)) id.dropLast(1) else id.substringAfter(':').substringAfterLast('/')

  init {
    require(uri.scheme == "content" && uri.authority == STORAGE_PROVIDER)
    // The phone's whole storage, as a computer's whole home folder.
    require(':' in id && name.isNotEmpty() && id != "primary:")
    val parts = id.substringAfter(':').split('/')
    require(isTop(id) || parts.none { it.isBlank() || it == "." || it == ".." })
  }

  private fun isTop(document: String) = document.endsWith(':')

  fun mount(): Map<String, String> {
    val key = "overwrite:" + UUID.randomUUID()
    val root = mountSafTreeFs(key, this)
    return mapOf("key" to key, "path" to "$root/$name", "label" to id)
  }

  override fun dispatch(op: String, payload: String): String = try {
    val request = JSONObject(payload)
    val rel = request.getString("rel")
    require(rel == name || (tree && rel.startsWith("$name/")))
    require(rel.split('/').none { it.isEmpty() || it == "." || it == ".." })
    val current = if (rel == name) id else SafDataFolder.childId(id, rel.removePrefix("$name/"))
    val document = if (tree) DocumentsContract.buildDocumentUriUsingTree(uri, current) else uri
    val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_MIME_TYPE, Document.COLUMN_FLAGS)
    val found = resolver.query(document, columns, null, null, null) ?: throw OriginalGone()
    val folder = found.use { row ->
      if (!row.moveToFirst()) throw OriginalGone()
      require(row.getString(0) == current)
      val dir = row.getString(1) == Document.MIME_TYPE_DIR
      val flags = row.getInt(2)
      require(isTop(current) || flags and Document.FLAG_SUPPORTS_DELETE != 0)
      require(if (dir) tree else flags and Document.FLAG_SUPPORTS_WRITE != 0 &&
        flags and Document.FLAG_SUPPORTS_RENAME != 0)
      dir
    }
    val reply = JSONObject().put("ok", true)
    when (op) {
      "overwrite_inspect" -> {
        reply.put("document", Uri.encode(current))
        reply.put("relative", current.substringAfter(':'))
        if (folder) {
          reply.put("children", children(current))
          reply.put("drive", isTop(current))
          if (Build.VERSION.SDK_INT >= 30) {
            val volumeId = current.substringBefore(':')
            val volume = context.getSystemService(StorageManager::class.java).storageVolumes.firstOrNull {
              if (volumeId == "primary") it.isPrimary else it.uuid.equals(volumeId, ignoreCase = true)
            }
            reply.put("volume", volume?.directory?.absolutePath)
          }
        }
      }
      "overwrite_open" -> {
        require(!folder)
        val fd = requireNotNull(resolver.openFileDescriptor(document, "rw"))
        reply.put("fd", fd.detachFd())
      }
      "overwrite_file" -> {
        require(!folder)
        removeFile(document, current, request.getInt("fd"), reply)
      }
      else -> error("Unsupported selection operation")
    }
    reply.toString()
  } catch (_: OriginalGone) {
    """{"ok":false,"err":"not_found"}"""
  } catch (_: Exception) {
    """{"ok":false,"err":"permission_denied"}"""
  }

  /** Claim the verified document under an unpredictable sibling name.
   * Only the claimed regular file can be deleted. The original name can
   * be reused while the operation runs, so never delete through it, except
   * where the new name is out of reach ([reachesRenamed]): there the file goes
   * right after it is checked. */
  private fun removeFile(document: Uri, current: String, fd: Int, reply: JSONObject) {
    val expected = ParcelFileDescriptor.fromFd(fd).use { Os.fstat(it.fileDescriptor) }
    fun matches(candidate: Uri): Boolean {
      val actual = resolver.openFileDescriptor(candidate, "rw")?.use { Os.fstat(it.fileDescriptor) }
        ?: return false
      return OsConstants.S_ISREG(actual.st_mode) && actual.st_nlink == 1L &&
        actual.st_dev == expected.st_dev && actual.st_ino == expected.st_ino &&
        actual.st_size == expected.st_size && actual.st_mtime == expected.st_mtime
    }
    check(matches(document))
    if (!reachesRenamed) {
      reply.put("removed", DocumentsContract.deleteDocument(resolver, document))
      return
    }
    val original = current.substringAfter(':').substringAfterLast('/')
    val claimedName = "upriv-erase-" + UUID.randomUUID()
    val claimed = requireNotNull(DocumentsContract.renameDocument(resolver, document, claimedName))
    val moved = DocumentsContract.getDocumentId(claimed)
    val removed = runCatching {
      moved == current.dropLast(original.length) + claimedName &&
        matches(claimed) && DocumentsContract.deleteDocument(resolver, claimed)
    }.getOrDefault(false)
    reply.put("removed", removed)
    if (!removed) {
      val restored = runCatching {
        DocumentsContract.renameDocument(resolver, claimed, original)
      }.getOrNull()
      if (restored == null || DocumentsContract.getDocumentId(restored) != current) {
        reply.put("retained", DocumentsContract.getDocumentId(restored ?: claimed)
          .substringAfter(':').substringAfterLast('/'))
      }
    }
  }

  private fun children(parent: String): JSONArray {
    val children = DocumentsContract.buildChildDocumentsUriUsingTree(uri, parent)
    val columns = arrayOf(Document.COLUMN_DOCUMENT_ID)
    return requireNotNull(resolver.query(children, columns, null, null, null)).use { rows ->
      val names = JSONArray()
      val inside = SafDataFolder.childId(parent, "")
      while (rows.moveToNext()) {
        val child = rows.getString(0)
        val leaf = child.removePrefix(inside)
        require(child == inside + leaf && leaf.isNotEmpty() && '/' !in leaf)
        require(leaf != "." && leaf != "..")
        names.put(leaf)
      }
      require(!rows.extras.getBoolean(DocumentsContract.EXTRA_LOADING))
      names
    }
  }
}
