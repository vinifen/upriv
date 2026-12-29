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

/** Temporary read/write grants only. Never stage an original in the import cache. */
internal class PickOriginals : AppContextActivityResultContract<Boolean, List<Uri>> {
  override fun createIntent(context: Context, input: Boolean): Intent {
    val intent = if (input) Intent(Intent.ACTION_OPEN_DOCUMENT_TREE) else
      Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
        .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
    return intent.putExtra(Intent.EXTRA_LOCAL_ONLY, true)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
  }

  override fun parseResult(input: Boolean, resultCode: Int, intent: Intent?): List<Uri> {
    if (resultCode != Activity.RESULT_OK || intent == null) return emptyList()
    val clip = intent.clipData ?: return listOfNotNull(intent.data)
    return (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
  }
}

/** Only the platform's local external-storage provider has the hierarchical
 * volume:path document IDs this selection checks. No persisted URI grants. */
internal class OverwriteSelection(private val context: Context, private val uri: Uri) : SafFsCallback {
  private val tree = DocumentsContract.isTreeUri(uri)
  private val id = if (tree) DocumentsContract.getTreeDocumentId(uri) else DocumentsContract.getDocumentId(uri)
  private val resolver = context.contentResolver
  private val name = id.substringAfter(':').substringAfterLast('/')

  init {
    require(uri.scheme == "content" && uri.authority == "com.android.externalstorage.documents")
    require(':' in id && name.isNotEmpty())
    val parts = id.substringAfter(':').split('/')
    require(parts.none { it.isBlank() || it == "." || it == ".." })
    require(!parts.first().equals("Android", ignoreCase = true))
  }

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
    val current = id + rel.removePrefix(name)
    val document = if (tree) DocumentsContract.buildDocumentUriUsingTree(uri, current) else uri
    val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_MIME_TYPE, Document.COLUMN_FLAGS)
    val folder = requireNotNull(resolver.query(document, columns, null, null, null)).use { row ->
      require(row.moveToFirst() && row.getString(0) == current)
      val dir = row.getString(1) == Document.MIME_TYPE_DIR
      val flags = row.getInt(2)
      require(flags and Document.FLAG_SUPPORTS_DELETE != 0)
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
  } catch (_: Exception) {
    """{"ok":false,"err":"permission_denied"}"""
  }

  /** Claim the verified document under an unpredictable sibling name.
   * Only the claimed regular file can be deleted. The original name can
   * be reused while the operation runs, so never delete through it. */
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
      while (rows.moveToNext()) {
        val child = rows.getString(0)
        val leaf = child.substringAfterLast('/')
        require(child == "$parent/$leaf" && leaf.isNotEmpty() && leaf != "." && leaf != "..")
        names.put(leaf)
      }
      require(!rows.extras.getBoolean(DocumentsContract.EXTRA_LOADING))
      names
    }
  }
}
