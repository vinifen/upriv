package expo.modules.uprivcore

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.system.Os
import android.util.Log
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

/**
 * The mounted data folder, which Rust addresses as `/upriv-saf-root`. Each
 * mount is a [DataFolderFs] of its own, so a drive that never answers holds
 * only the mount it was asked through.
 */
internal object SafFs {
  private val mounted = AtomicReference<DataFolderFs?>(null)

  /** Serve the data folder from the tree `uri`. Binds only: no I/O. */
  fun bind(context: Context, uri: String): DataFolderFs {
    val tree = DataFolderFs().also { it.bind(context, uri) }
    mounted.getAndSet(tree)?.clear()
    return tree
  }

  fun clear() {
    mounted.getAndSet(null)?.clear()
  }

  /** The tree bound now; empty while none is. */
  fun boundTree(): String = mounted.get()?.boundTree().orEmpty()
}

/** One mount of the data folder. */
internal class DataFolderFs :
  SafTreeFs("data folder", documentsHoldsUpriv = true, rebinds = true)

/** One other tree the person picked: a row of a folder list, or an export's folder. */
internal class PickedTreeFs :
  SafTreeFs("picked folder", documentsHoldsUpriv = false, rebinds = false)

/**
 * Every other tree the person picked, one [PickedTreeFs] each. Rust reaches
 * each at its own root (`/upriv-saf-tree/<key>`) while it is mounted here.
 * A mount only binds the tree: it does no I/O.
 */
internal object SafTrees {
  private val mounted = ConcurrentHashMap<String, PickedTreeFs>()

  /** The root Rust reaches each mounted tree at, by tree URI. */
  private val roots = ConcurrentHashMap<String, String>()

  /** The tree's file system, made and bound when it is not mounted yet. */
  fun bind(context: Context, uri: String): PickedTreeFs =
    mounted.computeIfAbsent(uri.trim()) { tree ->
      PickedTreeFs().also { it.bind(context, tree) }
    }

  /** Remember where Rust reaches `uri`, so a path under that root opens in the Files app. */
  fun rememberRoot(uri: String, root: String) {
    roots[uri.trim()] = root.trimEnd('/')
  }

  fun unbind(uri: String) {
    roots.remove(uri.trim())
    mounted.remove(uri.trim())?.clear()
  }

  /** The mounted tree a Rust path is under, and the path inside it; `null` outside every tree. */
  fun treeOf(path: String): Pair<String, String>? {
    val normalized = path.trimEnd('/')
    for ((uri, root) in roots) {
      if (normalized == root) return uri to ""
      if (normalized.startsWith("$root/")) return uri to normalized.removePrefix("$root/")
    }
    return null
  }

  /** True while the tree is mounted for Rust. */
  fun isMounted(uri: String): Boolean =
    mounted.keys().asSequence().any { SafDataFolder.sameTreeUri(it, uri) }

  /** True when the tree's own document answers a query. */
  fun isReachable(context: Context, uri: String): Boolean =
    PickedTreeFs().isReachable(context, uri.trim())

  /**
   * The documents in `folder` of the picked tree `uri` ([SafTreeFs.documentsIn]).
   * Never asked of [SafFs], whose top folder is the data folder's.
   */
  fun documentsIn(context: Context, uri: String, folder: Uri?): List<Map<String, Any>>? =
    PickedTreeFs().documentsIn(context, uri.trim(), folder)
}

/**
 * One mounted storage-access folder: a tree, or a folder inside a tree
 * (`…/tree/<tree id>/document/<document id>`), reached through that tree's
 * grant. It turns each path Rust asks for into a document there and hands
 * Rust a detached file descriptor. Nothing is copied into app storage. [what]
 * names it in error messages. When [documentsHoldsUpriv] is
 * set, a shared Documents grant is served through its `Upriv` child, as the
 * data folder is. When [rebinds] is set, `rebind` serves another folder of
 * the same tree: a phone's apply binds the data folder to the Upriv folder
 * it landed on.
 */
internal abstract class SafTreeFs(
  private val what: String,
  private val documentsHoldsUpriv: Boolean,
  private val rebinds: Boolean,
) {
  private companion object {
    // Logcat reaches adb and every bug report, so a line names the operation and the
    // error's class only: never a path, a name, a URI, or an exception's message.
    const val TAG = "UprivSafFs"
    const val MIME_DIR = DocumentsContract.Document.MIME_TYPE_DIR
    const val MIME_FILE = "application/octet-stream"
    const val REPLACING_SUFFIX = ".replacing"

    /** An aside copy's name ([asideName]): `<name>.<millis>.replacing`. */
    val ASIDE_NAME = Regex("(.+)\\.(\\d+)" + Regex.escape(REPLACING_SUFFIX))
  }

  private val treeUri = AtomicReference("")

  /**
   * Every document a lookup found or this bridge made, by path, and no more
   * than where it is and its kind: its size and date change under any writer,
   * so they are asked for each time ([detailsOf]). Listings often omit a
   * leading-dot name. A failed operation forgets them all
   * ([dispatchLocked]), and so does [rebind].
   */
  private val remembered = ConcurrentHashMap<String, Node>()

  /**
   * One directory listing per parent, used when `parentId/name` is not the
   * provider's document id. Direct query stays first so a hit does not scan.
   */
  private val childIndex = ConcurrentHashMap<String, Map<String, Node>>()

  /** The bound folder's own document, once a lookup found it. */
  @Volatile
  private var root: Node? = null

  @Volatile
  private var appContext: Context? = null

  private val gate = Any()

  /**
   * True while a replace has the previous document under its aside name.
   * Lookups then must not restore that copy. Only read and written under [gate].
   */
  private var replacing = false

  /** Serve the folder at `uri`. Called once, before the first operation. */
  fun bind(context: Context, uri: String) {
    appContext = context.applicationContext
    treeUri.set(uri.trim())
  }

  /** Refuse every later operation. Waits for none that runs: its drive may never answer. */
  fun clear() {
    treeUri.set("")
  }

  /** Forget every document found so far. */
  private fun forgetAll() {
    remembered.clear()
    childIndex.clear()
    root = null
  }

  /** The tree bound now; empty while none is. */
  fun boundTree(): String = treeUri.get()

  fun dispatch(op: String, payload: String): String =
    synchronized(gate) { dispatchLocked(op, payload) }

  private fun dispatchLocked(op: String, payload: String): String {
    val context = appContext ?: return err("permission_denied", "$what is not mounted")
    val tree = treeUri.get()
    if (!tree.startsWith("content://")) {
      return err("permission_denied", "$what is not mounted")
    }
    if (op == "rebind") return rebind(tree, payload)
    val result = runOp(context, tree, op, payload)
    val outcome = outcomeOf(result)
    if (outcome == Outcome.ANSWERED) return result
    // A removed drive answers every lookup as a miss. Rust must not read that
    // as a deleted file, so a miss on an unreachable tree is `unavailable`,
    // and nothing found before counts until it answers again.
    if (!isReachable(context, tree)) {
      forgetAll()
      return err("unavailable", "$what is not reachable")
    }
    if (outcome == Outcome.MISSING) return result
    // An operation on a document found earlier fails once that document was
    // moved or deleted outside Upriv. Forget every one, and run an operation
    // that only reads once more, so Rust gets what the provider holds.
    forgetAll()
    return if (readsOnly(op, payload)) runOp(context, tree, op, payload) else result
  }

  /**
   * Serve the folder at `uri` from now on, a folder of the tree bound now,
   * reached through the same grant. Only a [rebinds] folder answers it.
   */
  private fun rebind(tree: String, payload: String): String {
    if (!rebinds) return err("invalid_input", "$what is not bound again")
    val address = try {
      JSONObject(payload).optString("uri").trim()
    } catch (_: Throwable) {
      ""
    }
    if (!address.startsWith("content://") || !SafDataFolder.sameTreeUri(address, tree)) {
      return err("invalid_input", "not a folder of the bound tree")
    }
    forgetAll()
    // A mount cleared meanwhile stays cleared.
    if (!treeUri.compareAndSet(tree, address)) {
      return err("permission_denied", "$what is not mounted")
    }
    return ok()
  }

  /** True when the persisted tree's own document still answers a query. */
  fun isReachable(context: Context, uri: String): Boolean {
    val parsed = Uri.parse(uri.trim())
    val treeId = try {
      DocumentsContract.getTreeDocumentId(parsed)
    } catch (_: Throwable) {
      return false
    }
    return queryNode(context, DocumentsContract.buildDocumentUriUsingTree(parsed, treeId)) != null
  }

  /** What an operation's result says about the documents it looked for. */
  private enum class Outcome {
    /** Done, or failed in a way a removed drive does not cause. */
    ANSWERED,

    /** Found nothing: a stat that answers missing, or `not_found`. */
    MISSING,

    /** Failed with `other`, or answered nothing that parses. */
    FAILED,
  }

  private fun outcomeOf(result: String): Outcome {
    val json = try {
      JSONObject(result)
    } catch (_: Throwable) {
      return Outcome.FAILED
    }
    if (json.optBoolean("ok")) {
      return if (json.optString("kind") == "missing") Outcome.MISSING else Outcome.ANSWERED
    }
    return when (json.optString("err")) {
      "not_found" -> Outcome.MISSING
      "other" -> Outcome.FAILED
      else -> Outcome.ANSWERED
    }
  }

  /** True for an operation that changes nothing, so running it again is safe. */
  private fun readsOnly(op: String, payload: String): Boolean {
    if (op == "stat" || op == "list") return true
    if (op != "open") return false
    val json = try {
      JSONObject(payload)
    } catch (_: Throwable) {
      return false
    }
    return !json.optBoolean("write") &&
      !json.optBoolean("truncate") &&
      !json.optBoolean("create") &&
      !json.optBoolean("create_new")
  }

  private fun runOp(context: Context, tree: String, op: String, payload: String): String {
    return try {
      val json = if (payload.isBlank()) JSONObject() else JSONObject(payload)
      when (op) {
        "stat" -> stat(
          context,
          tree,
          json.optString("rel"),
          details = json.optBoolean("details"),
          identity = json.optBoolean("identity"),
        )
        "mkdir" -> mkdir(context, tree, json.optString("rel"))
        "remove_file" -> remove(context, tree, json.optString("rel"), recursive = false, directory = false)
        "remove_dir" -> remove(context, tree, json.optString("rel"), recursive = false, directory = true)
        "remove_dir_all" -> remove(context, tree, json.optString("rel"), recursive = true, directory = true)
        "rename" -> rename(context, tree, json.optString("from"), json.optString("to"), json.optBoolean("no_replace"))
        "list" -> list(context, tree, json.optString("rel"))
        "open" -> open(context, tree, json)
        "space" -> space(context, tree)
        else -> err("other", "unknown data folder operation")
      }
    } catch (error: SecurityException) {
      err("permission_denied", error.message ?: "permission denied")
    } catch (error: Throwable) {
      Log.w(TAG, "$op failed: ${error.javaClass.simpleName}")
      err("other", error.message ?: "data folder operation failed")
    }
  }

  private data class Node(val uri: Uri, val dir: Boolean)

  /**
   * A folder that is there does not tell what it holds, so nothing in it can
   * be called missing. [runOp] answers it as `other`.
   */
  private class FolderUnreadable(why: String) : Exception(why)

  /** What [renameTo] did. */
  private sealed interface Renamed {
    /** The document has the name asked for, at [uri]. */
    data class Done(val uri: Uri) : Renamed

    /** Another document has the name. This one has its own name back. */
    object Taken : Renamed

    object Failed : Renamed
  }

  /**
   * A file's size and last change as the provider answers them now; `null` for
   * what it leaves out.
   */
  private data class Details(val len: Long?, val modified: Long?) {
    fun into(entry: JSONObject): JSONObject {
      len?.let { entry.put("len", it) }
      modified?.let { entry.put("mtime", it) }
      return entry
    }
  }

  /**
   * Free bytes of the storage the tree is on, asked of the folder itself: the
   * provider's list of roots answers only system apps. Left out when the
   * provider opens no descriptor of a folder.
   */
  private fun space(context: Context, tree: String): String {
    val folder = rootNode(context, tree) ?: return ok()
    val stats = try {
      context.contentResolver.openFileDescriptor(folder.uri, "r")?.use { Os.fstatvfs(it.fileDescriptor) }
    } catch (error: Throwable) {
      Log.w(TAG, "space failed: ${error.javaClass.simpleName}")
      null
    } ?: return ok()
    return ok(JSONObject().put("free", stats.f_bavail * stats.f_frsize))
  }

  /**
   * What is at `rel`. The kind may come from an earlier lookup; `details`
   * asks the provider for a file's size and date as they are now.
   */
  private fun stat(
    context: Context,
    tree: String,
    rel: String,
    details: Boolean,
    identity: Boolean,
  ): String {
    var node = resolve(context, tree, rel)
    var found: Details? = null
    if (details && node != null && !node.dir) {
      found = detailsOf(context, node.uri)
      if (found == null) {
        // The document found earlier is gone. Look for what has its name now.
        forgetAll()
        node = resolve(context, tree, rel)
        if (node != null && !node.dir) found = detailsOf(context, node.uri)
        if (found == null && node?.dir != true) node = null
      }
    }
    if (node == null) return ok(JSONObject().put("kind", "missing"))
    val result = JSONObject().put("kind", if (node.dir) "dir" else "file")
    found?.into(result)
    if (identity) result.put("identity", node.uri.toString())
    return ok(result)
  }

  private fun mkdir(context: Context, tree: String, rel: String): String {
    if (rel.isEmpty()) return err("already_exists", "data folder already exists")
    val parentRel = parentRel(rel) ?: return err("invalid_input", "invalid path")
    val name = leaf(rel) ?: return err("invalid_input", "invalid path")
    val parent = resolve(context, tree, parentRel)
      ?: return err("not_found", "parent is missing")
    if (!parent.dir) return err("not_a_directory", "parent is a file")
    if (findChild(context, tree, parent, name, rel) != null) {
      return err("already_exists", "already exists")
    }
    val created = createDocument(context, parent.uri, MIME_DIR, name)
    if (created == null) {
      dropChildIndex(parent)
      val found = findChild(context, tree, parent, name, rel)
      if (found == null || !found.dir) return err("other", "cannot create directory")
      remember(rel, found)
      return ok()
    }
    remember(rel, Node(created, true))
    return ok()
  }

  private fun remove(
    context: Context,
    tree: String,
    rel: String,
    recursive: Boolean,
    directory: Boolean,
  ): String {
    val node = resolve(context, tree, rel)
      ?: return err("not_found", "no such file or directory")
    if (directory && !node.dir) return err("not_a_directory", "not a directory")
    if (!directory && node.dir) return err("is_a_directory", "is a directory")
    if (node.dir && !recursive) {
      // The provider deletes a folder with everything in it, so a folder
      // whose listing failed is never taken for an empty one.
      val listed = listChildrenResult(context, tree, node)
      if (!listed.ok) return err("other", "cannot list directory")
      if (listed.children.isNotEmpty()) return err("not_empty", "directory not empty")
    }
    if (!deleteTree(context, tree, node, recursive)) return err("other", "cannot delete")
    forget(rel)
    dropChildIndex(node)
    val parentRel = parentRel(rel)
    if (parentRel != null) {
      resolve(context, tree, parentRel)?.let { dropChildIndex(it) }
    }
    return ok()
  }

  private fun deleteTree(context: Context, tree: String, node: Node, recursive: Boolean): Boolean {
    if (recursive && node.dir) {
      for (child in listChildren(context, tree, node)) {
        if (!deleteTree(context, tree, child.node, true)) return false
      }
    }
    return deleteDocument(context, node.uri)
  }

  private fun rename(context: Context, tree: String, fromRel: String, toRel: String, noReplace: Boolean): String {
    val from = resolve(context, tree, fromRel)
      ?: return err("not_found", "no such file or directory")
    val toParentRel = parentRel(toRel) ?: return err("invalid_input", "invalid path")
    val toName = leaf(toRel) ?: return err("invalid_input", "invalid path")
    val toParent = resolve(context, tree, toParentRel)
      ?: return err("not_found", "destination parent is missing")
    if (!toParent.dir) return err("not_a_directory", "destination parent is a file")
    val fromParentRel = parentRel(fromRel) ?: return err("invalid_input", "invalid path")
    val fromName = leaf(fromRel) ?: return err("invalid_input", "invalid path")
    if (noReplace) {
      dropChildIndex(toParent)
      if (findChild(context, tree, toParent, toName, toRel) != null) {
        return err("already_exists", "already exists")
      }
    }
    val sameParent = fromParentRel == toParentRel
    if (!sameParent) {
      return moveAcross(context, tree, from, fromRel, fromParentRel, fromName, toParent, toRel, toName)
    }
    // DocumentsContract will not rename onto a name that already exists.
    // Every atomic write renames a temp file onto its target, so move the
    // current document aside first, then put it back if the rename fails.
    // A crash between the two renames leaves the aside copy, which the next
    // lookup of that name restores (see restoreInterruptedReplace).
    val existing = if (fromRel == toRel) {
      null
    } else {
      findChild(context, tree, toParent, toName, toRel)
    }
    return whileReplacing {
      val backupName = asideName(toName)
      val backupRel = childRel(toParentRel, backupName)
      var backup: Uri? = null
      if (existing != null && !sameDocument(existing.uri, from.uri)) {
        if (noReplace) return err("already_exists", "already exists")
        if (existing.dir) return err("is_a_directory", "destination is a directory")
        val aside = renameTo(context, tree, toParent, existing.uri, toName, backupName, backupRel)
        forget(toRel)
        dropChildIndex(toParent)
        if (aside !is Renamed.Done) return err("other", "cannot replace")
        backup = aside.uri
      }
      val renamed = renameTo(context, tree, toParent, from.uri, fromName, toName, toRel)
      forget(fromRel)
      dropChildIndex(toParent)
      if (renamed !is Renamed.Done) {
        if (backup != null) {
          renameTo(context, tree, toParent, backup, backupName, toName, toRel)
          forget(backupRel)
          dropChildIndex(toParent)
        }
        return notRenamed(renamed)
      }
      if (backup != null) {
        if (!deleteDocument(context, backup)) {
          Log.w(TAG, "replaced a document but could not delete the previous one")
        }
        forget(backupRel)
      }
      remember(toRel, Node(renamed.uri, from.dir))
      ok()
    }
  }

  /** How a rename that did not land answers. */
  private fun notRenamed(renamed: Renamed): String =
    if (renamed is Renamed.Taken) err("already_exists", "already exists") else err("other", "cannot rename")

  /** Run `block` with a document under its aside name: no lookup restores that copy meanwhile. */
  private inline fun <T> whileReplacing(block: () -> T): T {
    val wasReplacing = replacing
    replacing = true
    try {
      return block()
    } finally {
      replacing = wasReplacing
    }
  }

  /**
   * Move `from` into the folder `toParent` under `toName`, which Rust checked
   * that folder does not hold. The provider moves a document under the name it
   * has and refuses a folder that already holds that name, so a document whose
   * name changes takes `toName` in its own folder first, when nothing there
   * has it, and moves after. When its own folder holds `toName`, it moves
   * under its name and takes `toName` there. A move that does not end under
   * `toName` puts the document and its name back.
   */
  private fun moveAcross(
    context: Context,
    tree: String,
    from: Node,
    fromRel: String,
    fromParentRel: String,
    fromName: String,
    toParent: Node,
    toRel: String,
    toName: String,
  ): String {
    val fromParent = resolve(context, tree, fromParentRel)
      ?: return err("not_found", "source parent is missing")
    val renamedRel = childRel(fromParentRel, toName)
    val renameFirst = fromName != toName &&
      findChild(context, tree, fromParent, toName, renamedRel) == null
    val source = if (renameFirst) {
      val renamed = renameTo(context, tree, fromParent, from.uri, fromName, toName, renamedRel)
      forget(fromRel)
      dropChildIndex(fromParent)
      if (renamed !is Renamed.Done) return err("other", "cannot rename")
      renamed.uri
    } else {
      from.uri
    }
    val sourceName = if (renameFirst) toName else fromName
    val putNameBack = { uri: Uri, name: String ->
      if (name != fromName) renameTo(context, tree, fromParent, uri, name, fromName, fromRel)
    }
    val moved = moveDocument(context, source, fromParent, toParent)
    forget(fromRel)
    forget(renamedRel)
    dropChildIndex(fromParent)
    dropChildIndex(toParent)
    if (moved == null) {
      putNameBack(source, sourceName)
      return err("other", "cannot move")
    }
    val landed = displayName(context, moved)
    val placed = when (landed) {
      toName -> Renamed.Done(moved)
      null -> Renamed.Failed
      else -> renameTo(context, tree, toParent, moved, landed, toName, toRel)
    }
    if (placed !is Renamed.Done) {
      val back = moveDocument(context, moved, toParent, fromParent)
      if (back != null) putNameBack(back, landed ?: sourceName)
      dropChildIndex(fromParent)
      dropChildIndex(toParent)
      return notRenamed(placed)
    }
    remember(toRel, Node(placed.uri, from.dir))
    return ok()
  }

  private fun moveDocument(context: Context, uri: Uri, from: Node, to: Node): Uri? =
    try {
      DocumentsContract.moveDocument(context.contentResolver, uri, from.uri, to.uri)
    } catch (error: Throwable) {
      Log.w(TAG, "moveDocument failed: ${error.javaClass.simpleName}")
      null
    }

  /** The path of `name` inside the folder at `parentRel`. */
  private fun childRel(parentRel: String, name: String): String =
    if (parentRel.isEmpty()) name else "$parentRel/$name"

  /**
   * Rename the document at `uri` in `parent` from `fromName` to `toName`,
   * whose path is `toRel`. Every caller found `toName` free just before. The
   * provider numbers a name taken meanwhile (`name (1)`) and answers success,
   * so the name is read after the rename. One that is not `toName` is put
   * back. Another document that has the name is left untouched.
   */
  private fun renameTo(
    context: Context,
    tree: String,
    parent: Node,
    uri: Uri,
    fromName: String,
    toName: String,
    toRel: String,
  ): Renamed {
    val renamed = renameDocument(context, uri, toName)
    if (renamed != null) {
      val landed = displayName(context, renamed) ?: return Renamed.Failed
      if (landed == toName) return Renamed.Done(renamed)
      val back = renameDocument(context, renamed, fromName)
      val isBack = back != null && displayName(context, back) == fromName
      return if (isBack && childNow(context, tree, parent, toName, toRel) != null) {
        Renamed.Taken
      } else {
        Renamed.Failed
      }
    }
    // Some providers rename the document and still return null, or throw: the
    // one of Android 9 looks for the old name after its rename, and fails.
    val current = displayName(context, uri)
    if (current == toName) return Renamed.Done(uri)
    if (current != null) return Renamed.Failed
    // Nothing has the old name. `toName` was free, so what has it now is this
    // document.
    val found = childNow(context, tree, parent, toName, toRel) ?: return Renamed.Failed
    return Renamed.Done(found.uri)
  }

  private fun renameDocument(context: Context, uri: Uri, name: String): Uri? =
    try {
      DocumentsContract.renameDocument(context.contentResolver, uri, name)
    } catch (error: Throwable) {
      Log.w(TAG, "renameDocument failed: ${error.javaClass.simpleName}")
      null
    }

  /**
   * What has `name` in `parent` now; `null` also when the folder does not
   * tell. For work that is under way, which has something to put back.
   */
  private fun childNow(context: Context, tree: String, parent: Node, name: String, rel: String): Node? {
    dropChildIndex(parent)
    return try {
      findChild(context, tree, parent, name, rel)
    } catch (_: FolderUnreadable) {
      null
    }
  }

  private fun displayName(context: Context, uri: Uri): String? {
    return try {
      context.contentResolver.query(
        uri,
        arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME),
        null,
        null,
        null,
      )?.use { cursor ->
        if (!cursor.moveToFirst()) return null
        val col = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
        if (col < 0) null else cursor.getString(col)
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun list(context: Context, tree: String, rel: String): String {
    val node = resolve(context, tree, rel)
      ?: return err("not_found", "no such directory")
    if (!node.dir) return err("not_a_directory", "not a directory")
    val listed = listChildrenResult(context, tree, node)
    if (!listed.ok) return err("other", "cannot list directory")
    val indexed = indexByDisplayName(listed.children)
      ?: return err("already_exists", "duplicate name")
    dropStaleAsides(context, node, rel, indexed)
    val entries = JSONArray()
    for ((name, child) in indexed) {
      val entry = JSONObject()
        .put("name", name)
        .put("kind", if (child.node.dir) "dir" else "file")
      entries.put(if (child.node.dir) entry else child.details.into(entry))
    }
    return ok(JSONObject().put("entries", entries))
  }

  /**
   * The documents in `folder` of `tree` (`null`: its top folder) as the
   * provider lists them, for an import the app streams: one question answers
   * every name, kind, and size (`-1` when not told). `null` when the folder
   * cannot be listed.
   */
  fun documentsIn(context: Context, tree: String, folder: Uri?): List<Map<String, Any>>? {
    val parent = if (folder == null) rootNode(context, tree) ?: return null else Node(folder, true)
    val listed = listChildrenResult(context, tree, parent)
    if (!listed.ok) return null
    return listed.children.map { child ->
      mapOf(
        "name" to child.name,
        "uri" to child.node.uri.toString(),
        "dir" to child.node.dir,
        "size" to (child.details.len ?: -1L),
      )
    }
  }

  private fun open(context: Context, tree: String, json: JSONObject): String {
    val rel = json.optString("rel")
    val read = json.optBoolean("read")
    val write = json.optBoolean("write")
    val truncate = json.optBoolean("truncate")
    val create = json.optBoolean("create")
    val createNew = json.optBoolean("create_new")
    val parentRel = parentRel(rel) ?: return err("invalid_input", "invalid path")
    val name = leaf(rel) ?: return err("invalid_input", "invalid path")
    val parent = resolve(context, tree, parentRel)
      ?: return err("not_found", "parent is missing")
    if (!parent.dir) return err("not_a_directory", "parent is a file")
    var existing = findChild(context, tree, parent, name, rel)
    if (createNew && existing != null) return err("already_exists", "already exists")
    var createdUri: Uri? = null
    if (existing == null && (create || createNew)) {
      createdUri = createDocument(context, parent.uri, MIME_FILE, name, exclusive = createNew)
      if (createdUri == null) {
        dropChildIndex(parent)
        if (createNew) return err("other", "exclusive creation failed")
        existing = findChild(context, tree, parent, name, rel)
        if (existing == null) return err("other", "cannot create file")
      }
    }
    val node = existing
      ?: createdUri?.let { Node(it, false) }
      ?: return err("not_found", "no such file")
    if (node.dir) return err("is_a_directory", "is a directory")
    if (createdUri != null) remember(rel, node)
    if (createNew) {
      // Never truncate, replace or adopt a second document on a failed reservation.
      return openFd(context, node.uri, "rw") ?: err("other", "cannot open reserved file")
    }
    val mode = when {
      truncate && read -> "rwt"
      truncate || (!read && write) -> "wt"
      read && write -> "rw"
      write -> "w"
      else -> "r"
    }
    return openDescriptor(context, tree, parent, parentRel, node, name, rel, mode, truncate)
  }

  private fun openDescriptor(
    context: Context,
    tree: String,
    parent: Node,
    parentRel: String,
    node: Node,
    name: String,
    rel: String,
    mode: String,
    truncate: Boolean,
  ): String {
    openFd(context, node.uri, mode)?.let { return it }
    if (!truncate) return err("other", "cannot open file")
    // A read-write fd of the old document still has the previous bytes.
    // Rust then refuses the truncating open, so try the truncating modes first.
    if (mode != "w") openFd(context, node.uri, "w")?.let { return it }
    if (mode != "rwt") openFd(context, node.uri, "rwt")?.let { return it }
    return replaceThenOpen(context, tree, parent, parentRel, node, name, rel)
  }

  /**
   * Move the current document aside, create and open a replacement under the
   * same name, then delete the aside copy. A failed replacement puts the
   * aside copy back, so the previous bytes are not dropped first.
   */
  private fun replaceThenOpen(
    context: Context,
    tree: String,
    parent: Node,
    parentRel: String,
    node: Node,
    name: String,
    rel: String,
  ): String {
    val backupName = asideName(name)
    val backupRel = childRel(parentRel, backupName)
    return whileReplacing {
      val aside = renameTo(context, tree, parent, node.uri, name, backupName, backupRel)
      forget(rel)
      dropChildIndex(parent)
      if (aside !is Renamed.Done) return err("other", "cannot open file")
      val created = createDocument(context, parent.uri, MIME_FILE, name)
      val opened = created?.let { openFd(context, it, "rw") }
      if (created == null || opened == null) {
        created?.let { deleteDocument(context, it) }
        val restored = renameTo(context, tree, parent, aside.uri, backupName, name, rel)
        forget(backupRel)
        dropChildIndex(parent)
        if (restored is Renamed.Done) remember(rel, Node(restored.uri, false))
        return err("other", "cannot open file")
      }
      if (!deleteDocument(context, aside.uri)) {
        Log.w(TAG, "replaced a document but could not delete the previous one")
      }
      forget(backupRel)
      dropChildIndex(parent)
      remember(rel, Node(created, false))
      opened
    }
  }

  private fun openFd(context: Context, uri: Uri, mode: String): String? {
    val pfd = try {
      context.contentResolver.openFileDescriptor(uri, mode)
    } catch (error: Throwable) {
      Log.w(TAG, "openFileDescriptor($mode) failed: ${error.javaClass.simpleName}")
      null
    } ?: return null
    val fd = pfd.detachFd()
    if (fd < 0) return null
    return ok(JSONObject().put("fd", fd))
  }

  private fun resolve(context: Context, tree: String, rel: String): Node? {
    var current = rootNode(context, tree) ?: return null
    if (rel.isEmpty()) return current
    val parts = rel.split('/').filter { it.isNotEmpty() }
    var walked = ""
    for (name in parts) {
      if (name == "." || name == "..") return null
      walked = if (walked.isEmpty()) name else "$walked/$name"
      current = findChild(context, tree, current, name, walked) ?: return null
    }
    return current
  }

  /** The bound folder, asked for until it answers as a folder; `null` while it does not. */
  private fun rootNode(context: Context, tree: String): Node? {
    root?.let { return it }
    val parsed = Uri.parse(tree)
    // A folder inside its tree is that folder's document, else the tree's own.
    val uri = if (DocumentsContract.isDocumentUri(context, parsed)) {
      parsed
    } else {
      val treeId = try {
        DocumentsContract.getTreeDocumentId(parsed)
      } catch (_: Throwable) {
        return null
      }
      DocumentsContract.buildDocumentUriUsingTree(parsed, treeId)
    }
    if (!documentsHoldsUpriv || !SafDataFolder.isSharedDocumentsTree(tree)) {
      return queryNode(context, uri)?.takeIf { it.dir }?.also { root = it }
    }
    // The remember key is not a vault path. A file named Upriv inside the
    // data folder must not reuse this cache entry.
    val base = Node(uri, true)
    val existing = findChild(context, tree, base, "Upriv", "\u0000Upriv")
    if (existing != null) return if (existing.dir) existing else null
    val created = createDocument(context, base.uri, MIME_DIR, "Upriv") ?: return null
    return Node(created, true)
  }

  private data class Listed(val name: String, val node: Node, val details: Details)

  private fun remember(rel: String, node: Node) {
    if (rel.isNotEmpty()) remembered[rel] = node
  }

  private fun forget(rel: String) {
    remembered.remove(rel)
    val prefix = "$rel/"
    for (key in remembered.keys) {
      if (key.startsWith(prefix)) remembered.remove(key)
    }
  }

  private fun dropChildIndex(parent: Node) {
    childIndex.remove(parent.uri.toString())
  }

  /**
   * What has `name` in `parent`; `null` when nothing does. Throws
   * [FolderUnreadable] when the folder is there and does not tell.
   */
  private fun findChild(
    context: Context,
    tree: String,
    parent: Node,
    name: String,
    childRel: String,
  ): Node? {
    remembered[childRel]?.let { return it }
    val parentId = try {
      DocumentsContract.getDocumentId(parent.uri)
    } catch (_: Throwable) {
      return null
    }
    val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(tree), SafDataFolder.childId(parentId, name))
    queryNode(context, uri, name)?.let { node ->
      remember(childRel, node)
      return node
    }
    val children = listing(context, tree, parent)
    val listed = children[name]
      ?: (if (replacing) null else restoreInterruptedReplace(context, tree, parent, name, childRel, children))
      ?: return null
    remember(childRel, listed)
    return listed
  }

  /**
   * Cached children of `parent`, none when it is gone. A failed listing is not
   * cached. Throws [FolderUnreadable] when the folder still answers and its
   * listing failed, or gives two documents one name.
   */
  private fun listing(context: Context, tree: String, parent: Node): Map<String, Node> {
    val key = parent.uri.toString()
    childIndex[key]?.let { return it }
    val listed = listChildrenResult(context, tree, parent)
    if (!listed.ok) {
      if (queryNode(context, parent.uri) == null) return emptyMap()
      throw FolderUnreadable("cannot list directory")
    }
    val byName = indexByDisplayName(listed.children)
      ?: throw FolderUnreadable("two documents have one name")
    val map = byName.mapValues { it.value.node }
    return childIndex.putIfAbsent(key, map) ?: map
  }

  private fun asideName(name: String): String =
    "$name.${System.currentTimeMillis()}$REPLACING_SUFFIX"

  /** What an aside copy's name says: the file it is a version of, and when it was set aside. */
  private data class Aside(val of: String, val millis: Long)

  private fun asideOf(child: String): Aside? {
    val match = ASIDE_NAME.matchEntire(child) ?: return null
    val (of, millis) = match.destructured
    return Aside(of, millis.toLongOrNull() ?: return null)
  }

  /**
   * Delete each aside copy a replace left beside a file that is in place
   * (the app stopped before the replace deleted it, or that delete failed),
   * and leave it out of `children`, the listing of the folder at `parentRel`.
   * An aside copy beside a missing file stays: the next lookup of that name
   * restores it. One whose delete fails stays listed.
   */
  private fun dropStaleAsides(
    context: Context,
    parent: Node,
    parentRel: String,
    children: MutableMap<String, Listed>,
  ) {
    val stale = children.filter { (child, listed) ->
      !listed.node.dir && asideOf(child)?.let { children[it.of]?.node?.dir == false } == true
    }
    if (stale.isEmpty()) return
    for ((child, listed) in stale) {
      if (deleteDocument(context, listed.node.uri)) {
        children.remove(child)
        forget(childRel(parentRel, child))
        Log.i(TAG, "deleted an aside copy an earlier replace left")
      }
    }
    dropChildIndex(parent)
  }

  /**
   * A replace interrupted between its two renames (drive pulled, app killed)
   * leaves the only copy of `name` under its aside name. Rename the newest
   * aside copy back so the file is not reported missing. Throws
   * [FolderUnreadable] when that fails: the file is there, not missing.
   */
  private fun restoreInterruptedReplace(
    context: Context,
    tree: String,
    parent: Node,
    name: String,
    rel: String,
    children: Map<String, Node>,
  ): Node? {
    val (aside, node) = children.entries
      .filter { (child, node) -> !node.dir && asideOf(child)?.of == name }
      .maxByOrNull { (child, _) -> asideOf(child)?.millis ?: 0 }
      ?: return null
    val restored = whileReplacing { renameTo(context, tree, parent, node.uri, aside, name, rel) }
    dropChildIndex(parent)
    if (restored !is Renamed.Done) {
      throw FolderUnreadable("cannot restore an interrupted replace")
    }
    Log.i(TAG, "restored a document from an interrupted replace")
    return Node(restored.uri, false)
  }

  /**
   * One entry per display name. The same document listed twice is one entry.
   * `null` when two documents have one name: neither can stand for both.
   */
  private fun indexByDisplayName(children: List<Listed>): LinkedHashMap<String, Listed>? {
    val map = LinkedHashMap<String, Listed>(children.size)
    for (child in children) {
      val previous = map[child.name]
      if (previous == null) {
        map[child.name] = child
        continue
      }
      if (sameDocument(previous.node.uri, child.node.uri)) continue
      return null
    }
    return map
  }

  private fun sameDocument(left: Uri, right: Uri): Boolean {
    val leftId = documentIdOrNull(left) ?: return false
    val rightId = documentIdOrNull(right) ?: return false
    return leftId == rightId
  }

  private fun documentIdOrNull(uri: Uri): String? {
    return try {
      DocumentsContract.getDocumentId(uri)
    } catch (_: Throwable) {
      null
    }
  }

  private fun listChildren(context: Context, tree: String, parent: Node): List<Listed> {
    return listChildrenResult(context, tree, parent).children
  }

  private data class ChildListing(val ok: Boolean, val children: List<Listed>)

  /** `ok` is false when the provider query itself failed. */
  private fun listChildrenResult(
    context: Context,
    tree: String,
    parent: Node,
  ): ChildListing {
    val parentId = try {
      DocumentsContract.getDocumentId(parent.uri)
    } catch (_: Throwable) {
      return ChildListing(ok = false, children = emptyList())
    }
    val parsed = Uri.parse(tree)
    val children = DocumentsContract.buildChildDocumentsUriUsingTree(parsed, parentId)
    val out = ArrayList<Listed>()
    try {
      context.contentResolver.query(
        children,
        arrayOf(
          DocumentsContract.Document.COLUMN_DOCUMENT_ID,
          DocumentsContract.Document.COLUMN_DISPLAY_NAME,
          DocumentsContract.Document.COLUMN_MIME_TYPE,
          DocumentsContract.Document.COLUMN_SIZE,
          DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        ),
        null,
        null,
        null,
      )?.use { cursor ->
        val idCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
        val nameCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
        val mimeCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
        while (cursor.moveToNext()) {
          if (nameCol < 0 || idCol < 0) continue
          val name = cursor.getString(nameCol) ?: continue
          val id = cursor.getString(idCol) ?: continue
          val mime = if (mimeCol >= 0) cursor.getString(mimeCol) else null
          val uri = DocumentsContract.buildDocumentUriUsingTree(parsed, id)
          out.add(Listed(name, Node(uri, mime == MIME_DIR), reportedDetails(cursor)))
        }
      } ?: return ChildListing(ok = false, children = emptyList())
    } catch (error: Throwable) {
      Log.w(TAG, "list children failed: ${error.javaClass.simpleName}")
      return ChildListing(ok = false, children = emptyList())
    }
    return ChildListing(ok = true, children = out)
  }

  /** The size and date a row holds; a provider may leave out either. `0` bytes is an empty file. */
  private fun reportedDetails(cursor: android.database.Cursor): Details {
    fun number(column: String): Long? {
      val at = cursor.getColumnIndex(column)
      return if (at < 0 || cursor.isNull(at)) null else cursor.getLong(at).takeIf { it >= 0 }
    }
    return Details(
      len = number(DocumentsContract.Document.COLUMN_SIZE),
      modified = number(DocumentsContract.Document.COLUMN_LAST_MODIFIED),
    )
  }

  /** The size and date of the document at `uri` now; `null` when nothing is there. */
  private fun detailsOf(context: Context, uri: Uri): Details? {
    return try {
      context.contentResolver.query(
        uri,
        arrayOf(
          DocumentsContract.Document.COLUMN_SIZE,
          DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        ),
        null,
        null,
        null,
      )?.use { cursor -> if (cursor.moveToFirst()) reportedDetails(cursor) else null }
    } catch (_: Throwable) {
      null
    }
  }

  /**
   * Make `name` in `parent`; `null` when that failed. A provider that found the
   * name taken makes `name (1)`: that new document goes, and nothing was made.
   */
  private fun createDocument(context: Context, parent: Uri, mime: String, name: String, exclusive: Boolean = false): Uri? {
    val created = try {
      DocumentsContract.createDocument(context.contentResolver, parent, mime, name)
    } catch (error: Throwable) {
      Log.w(TAG, "createDocument failed: ${error.javaClass.simpleName}")
      null
    }
    if (created != null) {
      val landed = displayName(context, created)
      if (landed == name) return created
      if (landed != null) deleteDocument(context, created)
      return null
    }
    if (exclusive) return null
    // Some providers create a leading-dot name and still return null, and
    // directory listings skip that name. The document id is parent + "/" + name.
    val tree = treeUri.get()
    val parentId = try {
      DocumentsContract.getDocumentId(parent)
    } catch (_: Throwable) {
      return null
    }
    val guessed = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(tree), SafDataFolder.childId(parentId, name))
    return if (queryNode(context, guessed, name) != null) guessed else null
  }

  private fun deleteDocument(context: Context, uri: Uri): Boolean {
    return try {
      DocumentsContract.deleteDocument(context.contentResolver, uri)
    } catch (error: Throwable) {
      Log.w(TAG, "deleteDocument failed: ${error.javaClass.simpleName}")
      false
    }
  }

  /**
   * One query for existence and kind. A missing document is not a
   * directory listing. When `expectedName` is set, a row for a different
   * document (some providers answer with the tree root) is a miss.
   */
  private fun queryNode(context: Context, uri: Uri, expectedName: String? = null): Node? {
    return try {
      context.contentResolver.query(
        uri,
        arrayOf(
          DocumentsContract.Document.COLUMN_DOCUMENT_ID,
          DocumentsContract.Document.COLUMN_DISPLAY_NAME,
          DocumentsContract.Document.COLUMN_MIME_TYPE,
        ),
        null,
        null,
        null,
      )?.use { cursor ->
        if (!cursor.moveToFirst()) return null
        val nameCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
        val foundName =
          if (nameCol >= 0 && !cursor.isNull(nameCol)) cursor.getString(nameCol) else null
        if (expectedName != null && foundName != expectedName) {
          // A different display name is a miss. A missing name is this document
          // only when the row's id is the id we queried. Providers answer some
          // child queries with the tree root, which has another id.
          val idCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
          val foundId = if (idCol >= 0 && !cursor.isNull(idCol)) cursor.getString(idCol) else null
          val sameId = foundName == null && foundId != null && foundId == documentIdOrNull(uri)
          if (!sameId) return null
        }
        val mimeCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
        val mime = if (mimeCol >= 0) cursor.getString(mimeCol) else null
        Node(uri, mime == MIME_DIR)
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun parentRel(rel: String): String? {
    if (rel.isEmpty() || rel.startsWith("/") || rel.contains("\\") || rel.contains("\u0000")) {
      return null
    }
    val slash = rel.lastIndexOf('/')
    if (slash < 0) return ""
    return rel.substring(0, slash)
  }

  private fun leaf(rel: String): String? {
    if (rel.isEmpty()) return null
    val name = rel.substringAfterLast('/')
    if (name.isEmpty() || name == "." || name == "..") return null
    return name
  }

  private fun ok(body: JSONObject = JSONObject()): String {
    body.put("ok", true)
    return body.toString()
  }

  private fun err(code: String, message: String): String {
    return JSONObject().put("ok", false).put("err", code).put("message", message).toString()
  }
}
