package expo.modules.uprivcore

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.Settings
import android.text.Spanned
import android.text.method.PasswordTransformationMethod
import android.text.method.SingleLineTransformationMethod
import android.text.style.LineHeightSpan
import android.util.Base64
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import com.facebook.react.uimanager.PixelUtil
import com.facebook.react.views.text.internal.span.CustomLineHeightSpan
import expo.modules.kotlin.activityresult.AppContextActivityResultLauncher
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import uniffi.upriv_ffi.SafFsCallback
import uniffi.upriv_ffi.appVersion
import uniffi.upriv_ffi.configureRuntime
import uniffi.upriv_ffi.giveUps
import uniffi.upriv_ffi.importContentFd
import uniffi.upriv_ffi.invoke
import uniffi.upriv_ffi.invokeSent
import uniffi.upriv_ffi.mountSafFs
import uniffi.upriv_ffi.mountSafTreeFs
import uniffi.upriv_ffi.mountedSafTrees
import uniffi.upriv_ffi.probeSafFs
import uniffi.upriv_ffi.safCleanupPending
import uniffi.upriv_ffi.setClipboard
import uniffi.upriv_ffi.unmountSafFs
import uniffi.upriv_ffi.unmountSafTreeFs

/**
 * Expo module wrapping UniFFI `upriv_ffi` (`libupriv_ffi.so`).
 *
 * Same CORE RPC surface as desktop `upriv-daemon` via `invoke(method, paramsJson)`.
 *
 * Before any Rust call we pin app home through UniFFI `configureRuntime`
 * (`UPRIV_DEFAULT_DATA_FOLDER_ANCHOR` + `UPRIV_DISTRIBUTION=installed`) — Android has
 * no HOME / XDG_DATA_HOME; Electron sets the same env for the daemon on desktop.
 *
 * **SAF surface (`saf*` functions):** custom data folder on Android goes through
 * SAF `content://` URIs, which Rust `std::fs` cannot address. `SafDataFolder`
 * handles create / inspect / read / write on the SAF tree; TOML parsing +
 * serialization still happen in Rust via the pure `app_settings_*_toml` RPCs.
 * See `dev/docs/sdd.md` §9.4 for the Android SAF flow.
 */
class UprivCoreModule : Module() {
  @Volatile
  private var runtimeConfigured = false

  private lateinit var originalsScreen: AppContextActivityResultLauncher<Boolean, List<Uri>>
  private lateinit var filesScreen: AppContextActivityResultLauncher<PickFilesRequest, List<Uri>>
  private lateinit var saveScreen: AppContextActivityResultLauncher<SaveFileRequest, Uri?>

  /** Held while the system's file or save screen is open: a second one would leave the first unanswered. */
  private val systemScreen = Mutex()

  /** What `setFocusBlocked` was last asked for each view. Main thread only. */
  private val focusBlocked = mutableMapOf<Int, Boolean>()

  private val textMetricsWatch = TextMetricsWatch { metrics ->
    sendEvent(TEXT_METRICS_CHANGE, mapOf("metrics" to metrics))
  }

  override fun definition() = ModuleDefinition {
    Name("UprivCore")

    OnCreate {
      // React context is often still null here. Pin UniFFI runtime on the first
      // Function / AsyncFunction instead of throwing during module registration.
    }

    RegisterActivityContracts {
      originalsScreen = registerForActivityResult(PickOriginals())
      filesScreen = registerForActivityResult(PickFiles())
      saveScreen = registerForActivityResult(SaveFile())
    }

    Events(TEXT_METRICS_CHANGE)

    OnStartObserving(TEXT_METRICS_CHANGE) { textMetricsWatch.start(requireContext()) }

    OnStopObserving(TEXT_METRICS_CHANGE) { textMetricsWatch.stop() }

    OnDestroy { textMetricsWatch.stop() }

    /** What decides the room a text takes on this phone now, as one string to compare. */
    Function("textMetrics") { textMetrics(requireContext().resources.configuration) }

    Function("appVersion") {
      ensureRuntimeConfigured()
      appVersion()
    }

    /** Logical processors. The JS import pool uses this; Hermes has no `hardwareConcurrency`. */
    Function("processorCount") {
      Runtime.getRuntime().availableProcessors().coerceAtLeast(1)
    }

    AsyncFunction("invoke") Coroutine { method: String, paramsJson: String ->
      ensureRuntimeConfigured()
      val sent = giveUps()
      withContext(CoreLanes.dispatcher(method)) { invokeSent(method, paramsJson, sent) }
    }

    // Long work leaves Expo's async thread. Probes stay on the IO pool so a
    // close-phase read is not queued behind either the light lane or a close.
    AsyncFunction("invokeProbe") Coroutine { method: String, paramsJson: String ->
      if (method !in PROBE_METHODS) {
        throw CodedException("ERR_UPRIV_PROBE_METHOD", "not a probe method: $method", null)
      }
      withContext(Dispatchers.IO) {
        ensureRuntimeConfigured()
        invoke(method, paramsJson)
      }
    }

    // ---- SAF (Android Storage Access Framework) ---------------------

    /** Whether this phone holds a read/write grant on the tree of a `content://` address. */
    AsyncFunction("safHasGrant") { treeUri: String ->
      SafDataFolder.hasGrant(requireContext(), treeUri)
    }

    /**
     * Take persistable read/write permission for a `content://` tree URI so
     * the app can access it across restarts. Idempotent.
     */
    Function("safPersistPermission") { treeUri: String ->
      ensureRuntimeConfigured()
      runSafOrThrow { SafDataFolder.persist(requireContext(), treeUri) }
    }

    /**
     * Document URI for the shared Documents directory, or for the top of the
     * phone's storage while it has none.
     * Passed as the system screen's starting location so the user can confirm
     * it without browsing. This does not grant it. `Upriv` is created after.
     */
    Function("safDocumentsInitialUri") {
      SafDataFolder.documentsUprivInitialUri()
    }

    /** Whether the phone has the shared Documents directory. */
    Function("safHasDocuments") {
      SafDataFolder.hasSharedDocuments()
    }

    /**
     * Release persistable permission — best-effort (missing perm is not an error).
     * Refuses to drop the currently active data folder tree (import-folder).
     */
    Function("safReleasePermission") { treeUri: String ->
      ensureRuntimeConfigured()
      runSafOrThrow { SafDataFolder.release(requireContext(), treeUri) }
    }

    /**
     * The held grant Default's data folder lives in (Documents, or
     * Documents/Upriv). Empty until the person confirms Documents once.
     */
    Function("safDocumentsGrant") {
      ensureRuntimeConfigured()
      SafDataFolder.documentsGrant(requireContext())
    }

    /**
     * Point Rust `/upriv-saf-root` at this persisted tree. Sync so the next
     * vault RPC sees the mount, and binds only: no I/O (`checkSafRoot` asks
     * the drive). The callback must not call `invoke`.
     */
    Function("mountSafRoot") { uri: String ->
      ensureRuntimeConfigured()
      val trimmed = uri.trim()
      if (!trimmed.startsWith("content://")) {
        throw SafCodedException("saf_invalid_tree", "data folder must be a content tree")
      }
      val ctx = requireContext()
      if (safCleanupPending(null)) {
        // Core refuses the switch for the same reason (`data_folder_apply`).
        throw SafCodedException("data_folder_switch_busy", "a removal still writes in the data folder")
      }
      val tree = SafFs.bind(ctx, trimmed)
      mountSafFs(
        object : SafFsCallback {
          override fun dispatch(op: String, payload: String): String = tree.dispatch(op, payload)
        },
      )
    }

    /**
     * Whether the mounted data folder's tree answers and can hold vaults:
     * throws `saf_unauthorized`, `saf_unreachable`, or `saf_not_ready`. It
     * changes no mount, and runs off the JS thread: a drive may never answer.
     */
    AsyncFunction("checkSafRoot") Coroutine { uri: String ->
      val ctx = requireContext()
      val trimmed = uri.trim()
      withContext(Dispatchers.IO) {
        runSafOrThrow {
          // An unplugged drive keeps its grant. Report it as unreachable, not
          // as a folder that cannot store vaults.
          if (!SafTrees.isReachable(ctx, trimmed)) {
            if (!SafDataFolder.hasGrant(ctx, trimmed)) {
              throw SafException("saf_unauthorized", "pick the data folder again")
            }
            throw SafException("saf_unreachable", "data folder is not reachable")
          }
          if (!probeSafFs()) {
            throw SafException("saf_not_ready", "chosen folder cannot store vaults")
          }
        }
      }
    }

    /** Drop the Rust mount. The persistable grant stays until it is released. */
    Function("unmountSafRoot") {
      if (safCleanupPending(null)) {
        throw SafCodedException("data_folder_switch_busy", "a removal still writes in the data folder")
      }
      unmountSafFs()
      SafFs.clear()
    }

    /**
     * Let Rust reach a tree the person picked (a row of a folder list, an
     * export's folder) at its own root, and return that root. Binds only: no
     * I/O, so a drive that is away is a folder failure on its first use.
     */
    Function("mountTree") { uri: String ->
      ensureRuntimeConfigured()
      val trimmed = uri.trim()
      if (!trimmed.startsWith("content://")) {
        throw SafCodedException("saf_invalid_tree", "a picked folder must be a content tree")
      }
      val tree = SafTrees.bind(requireContext(), trimmed)
      val root = mountSafTreeFs(
        trimmed,
        object : SafFsCallback {
          override fun dispatch(op: String, payload: String): String = tree.dispatch(op, payload)
        },
      )
      SafTrees.rememberRoot(trimmed, root)
      root
    }

    /**
     * Let Rust read one file the person picked, and return its root: the root
     * is the file. Binds only, and lasts until `unmountTree`.
     */
    Function("mountDocument") { uri: String ->
      ensureRuntimeConfigured()
      val context = requireContext().applicationContext
      mountSafTreeFs(uri, PickedDocument(context, Uri.parse(uri)))
    }

    /**
     * Drop a tree's or a file's mount. A tree's grant stays until it is
     * released. `false` while a removal of a stopped export's file still
     * writes there: the mount stays.
     */
    Function("unmountTree") { uri: String ->
      if (safCleanupPending(uri.trim())) {
        false
      } else {
        unmountSafTreeFs(uri.trim())
        SafTrees.unbind(uri)
        true
      }
    }

    /** The trees Rust reaches now. */
    Function("mountedTrees") {
      mountedSafTrees()
    }

    /**
     * Before writing into a picked folder: throw `saf_unauthorized` when its
     * grant is gone, `saf_unreachable` when its drive does not answer.
     */
    Function("checkTree") { uri: String ->
      val trimmed = uri.trim()
      val ctx = requireContext()
      runSafOrThrow {
        if (!SafTrees.isReachable(ctx, trimmed)) {
          if (!SafDataFolder.hasGrant(ctx, trimmed)) {
            throw SafException("saf_unauthorized", "pick the folder again")
          }
          throw SafException("saf_unreachable", "the folder is not reachable")
        }
      }
    }

    /**
     * The documents in the folder `folderUri` of a picked tree, or in its top
     * folder for an empty `folderUri` (`SafTrees.documentsIn`). Throws
     * `saf_unreadable` when the folder cannot be listed.
     */
    AsyncFunction("safListFolder") Coroutine { treeUri: String, folderUri: String ->
      val context = requireContext()
      withContext(CoreLanes.importFiles) {
        val folder = folderUri.takeIf { it.isNotEmpty() }?.let(Uri::parse)
        SafTrees.documentsIn(context, treeUri, folder)
          ?: throw SafCodedException("saf_unreadable", "the folder cannot be listed")
      }
    }

    /**
     * Open a user-visible filesystem path or `content://` tree in the system Files app.
     * Does not decrypt `store/`. Callers pass a location the UI already shows.
     */
    Function("revealInFileManager") { osPath: String ->
      revealInFileManager(requireContext(), osPath)
    }

    /**
     * Stream one `content://` document into the open vault, under `name` in
     * the folder `parentPath` or the first free name core gives there, as the
     * job `job` (`job_stop` stops it). Returns the UniFFI JSON envelope,
     * whose result names the path the document took. Does not copy the file
     * into app cache.
     */
    AsyncFunction("importContentUri") Coroutine { vaultId: String, parentPath: String, name: String, contentUri: String, job: String ->
      ensureRuntimeConfigured()
      val context = requireContext()
      withContext(CoreLanes.importFiles) {
        streamContentUri(context, vaultId, parentPath, name, contentUri, job)
      }
    }

    // ---- Third-party notices ----------------------------------------

    /**
     * The third-party notices the APK carries: `npm run build:notices` writes
     * them into this module's assets, and its build stops without them.
     */
    AsyncFunction("thirdPartyNotices") {
      requireContext().assets.open("third-party-notices.txt").bufferedReader().use { it.readText() }
    }

    // ---- The system's file and save screens -------------------------

    AsyncFunction("pickOriginals") Coroutine { folder: Boolean ->
      ensureRuntimeConfigured()
      val context = requireContext()
      val picked = withSystemScreen { originalsScreen.launch(folder) }.orEmpty()
      withContext(Dispatchers.IO) {
        picked.distinct().map { mountOriginal(context, it) }
      }
    }

    Function("releaseOriginal") { key: String ->
      if (key.startsWith("overwrite:")) unmountSafTreeFs(key)
    }

    /**
     * Asks for a file, or for several, on the system's file screen, which opens
     * on the `content://` folder `openingAt` (empty: where the system chooses).
     * With `copy` each answer is a copy in the app's cache, for work that needs
     * a path. Empty when the person goes back.
     */
    AsyncFunction("pickFiles") Coroutine { openingAt: String, multiple: Boolean, copy: Boolean ->
      val context = requireContext()
      val picked = withSystemScreen { filesScreen.launch(PickFilesRequest(multiple, openingAt)) }
      withContext(Dispatchers.IO) {
        picked.orEmpty()
          .map { pickedFile(context, it) }
          .map { (if (copy) cachedCopy(context, it) else it).toMap() }
      }
    }

    /**
     * Saves `base64` where the person says, on the system's save screen, which
     * offers `name` in the `content://` folder `openingAt`. False when the
     * person goes back.
     */
    AsyncFunction("saveFile") Coroutine { openingAt: String, name: String, mimeType: String, base64: String ->
      val context = requireContext()
      val uri = withSystemScreen { saveScreen.launch(SaveFileRequest(name, mimeType, openingAt)) }
      if (uri != null) {
        withContext(Dispatchers.IO) {
          writeDocument(context, uri, Base64.decode(base64, Base64.DEFAULT))
        }
      }
      uri != null
    }

    // ---- Viewers ----------------------------------------------------

    /** Hides or shows the status and navigation bars while an image fills the screen. */
    AsyncFunction("setSystemBarsHidden") { hidden: Boolean ->
      appContext.currentActivity?.window?.let { setSystemBarsHidden(it, hidden) }
    }.runOnQueue(Queues.MAIN)

    // ---- Focus ------------------------------------------------------

    /**
     * Keeps the focus of a keyboard out of all that the view with the tag `tag`
     * holds, or lets it in. The last call wins, also when an earlier one was
     * still waiting for the view.
     */
    AsyncFunction("setFocusBlocked") Coroutine { tag: Int, wanted: Boolean ->
      withContext(Dispatchers.Main) {
        focusBlocked[tag] = wanted
        mountedGroup(tag)?.let { group ->
          val blocked = focusBlocked[tag] ?: wanted
          group.descendantFocusability =
            if (blocked) ViewGroup.FOCUS_BLOCK_DESCENDANTS else ViewGroup.FOCUS_BEFORE_DESCENDANTS
          if (blocked) group.clearFocus()
        }
      }
    }

    // ---- Text fields ------------------------------------------------

    /**
     * Asks the keyboard to learn nothing from the text field with the view tag
     * `tag`. The field keeps the flag, so only its first focus starts the
     * keyboard's connection to it again.
     */
    AsyncFunction("keepOutOfKeyboardLearning") { tag: Int ->
      val field = appContext.findView<EditText>(tag)
      val flag = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
      if (field != null && field.imeOptions and flag == 0) {
        field.imeOptions = field.imeOptions or flag
        field.context.getSystemService(InputMethodManager::class.java)?.restartInput(field)
      }
    }.runOnQueue(Queues.MAIN)

    /**
     * Shows or hides what the password field with the view tag `tag` holds.
     * Only the drawing changes: for the keyboard it stays a password field.
     */
    AsyncFunction("setPasswordShown") { tag: Int, shown: Boolean ->
      appContext.findView<EditText>(tag)?.let { field ->
        val start = field.selectionStart
        val end = field.selectionEnd
        field.transformationMethod =
          if (shown) SingleLineTransformationMethod.getInstance()
          else PasswordTransformationMethod.getInstance()
        field.setSelection(start, end)
      }
    }.runOnQueue(Queues.MAIN)

    /**
     * Gives the empty text field with the view tag `tag` its line height, in
     * dp. React Native sets the height on the text it puts in, so what is typed
     * into an empty field takes the font's own. This one covers no text yet and
     * grows with what is typed.
     */
    AsyncFunction("setEmptyFieldLineHeight") { tag: Int, height: Float ->
      appContext.findView<EditText>(tag)?.text?.let { text ->
        if (text.getSpans(0, text.length, LineHeightSpan::class.java).isEmpty()) {
          val span = CustomLineHeightSpan(PixelUtil.toPixelFromDIP(height))
          text.setSpan(span, 0, text.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)
        }
      }
    }.runOnQueue(Queues.MAIN)

    // ---- PDF viewer -------------------------------------------------

    /** A PDF of an open vault in pdf.js, read by range from core (`UprivPdfView`). */
    View(UprivPdfView::class) {
      Events("onLink", "onDocument", "onPage", "onZoom", "onPassword", "onFailed")
      Prop("vaultId") { view: UprivPdfView, value: String -> view.vaultId = value }
      Prop("path") { view: UprivPdfView, value: String -> view.path = value }
      Prop("options") { view: UprivPdfView, value: String -> view.options = value }
      OnViewDidUpdateProps { view: UprivPdfView -> view.load() }
      OnViewDestroys { view: UprivPdfView -> view.destroy() }
      // A view's functions run on the main thread, as the WebView needs.
      AsyncFunction("goToPage") { view: UprivPdfView, page: Int -> view.goToPage(page) }
      AsyncFunction("setZoom") { view: UprivPdfView, zoom: String -> view.setZoom(zoom) }
      AsyncFunction("submitPassword") { view: UprivPdfView, password: String ->
        view.submitPassword(password)
      }
    }
  }

  private fun requireContext(): Context =
    appContext.reactContext ?: throw IllegalStateException("UprivCore: React context not ready")

  /** What `ask` answers, or `null` while another of the system's screens is open. */
  private suspend fun <T> withSystemScreen(ask: suspend () -> T): T? {
    if (!systemScreen.tryLock()) return null
    return try {
      withContext(Dispatchers.Main) { ask() }
    } finally {
      systemScreen.unlock()
    }
  }

  /** The view with the tag `tag`. One React just made reaches the screen some frames later. */
  private suspend fun mountedGroup(tag: Int): ViewGroup? {
    repeat(FRAMES_TO_MOUNT) {
      appContext.findView<ViewGroup>(tag)?.let { return it }
      delay(FRAME_MS)
    }
    return null
  }

  private inline fun <T> runSafOrThrow(block: () -> T): T {
    return try {
      block()
    } catch (error: SafException) {
      throw SafCodedException(error.code, error.message ?: error.code)
    } catch (error: SecurityException) {
      throw SafCodedException("saf_unauthorized", error.message ?: "SAF permission denied")
    }
  }

  private fun ensureRuntimeConfigured() {
    if (runtimeConfigured) return
    synchronized(this) {
      if (runtimeConfigured) return
      val ctx = requireContext()
      val home = File(ctx.filesDir, "upriv").apply { mkdirs() }
      // App-specific directory. Android deletes it on uninstall. It holds the
      // folder pointer only. The vault is the shared Documents/Upriv grant.
      // Single path: Rust owns the env pin (parity with Electron setting the same vars).
      configureRuntime(home.absolutePath, "installed")
      // Core names this phone in every folder list and record by an ID it
      // derives from ANDROID_ID. Set before any call can need it.
      invoke("device_identity_set", deviceIdentityJson(ctx))
      // The copies a vault's file manager makes go on the clipboard marked
      // sensitive, and its close clears them while still in place.
      setClipboard(SensitiveClipboard(ctx))
      removeOldCopies(ctx)
      runtimeConfigured = true
    }
  }
}

/**
 * `ANDROID_ID` for core's `device_identity_set`. Core keeps only the ID it
 * derives from it; no name of the phone is read.
 */
private fun deviceIdentityJson(ctx: Context): String {
  val machineId =
    Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ANDROID_ID).orEmpty()
  return org.json.JSONObject().put("machineId", machineId).toString()
}

private const val FRAMES_TO_MOUNT = 10
private const val FRAME_MS = 16L

/** Light RPCs that may run beside a long heavy call. */
private val PROBE_METHODS = setOf("vault_close_phase", "vault_close_hurry")

/**
 * The thread of each call, the same lanes as the desktop daemon's
 * (`upriv-rpc` `lanes.rs`, which says what each is for). Control, light,
 * Argon2, close, keys, delete, the blobs update, and pack are one thread each.
 * File import, which the file manager's deletes share, uses up to two threads,
 * the phone cap in `import_slots_for`. A one-core phone uses one thread. The
 * file manager's reads (a range for a PDF or a player, a whole file, the tree,
 * a search) have four threads, so a read that waits for a busy session holds
 * neither the light lane nor another vault's reads.
 *
 * A `lanes.rs` test reads [dispatcher] and fails when a method's lane differs.
 */
internal object CoreLanes {
  private fun single(name: String): CoroutineDispatcher =
    Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, name).apply { isDaemon = true }
    }.asCoroutineDispatcher()

  private val control = single("upriv-control")
  private val light = single("upriv-light")
  private val argon2 = single("upriv-argon2")
  private val lifecycle = single("upriv-fs-io")
  private val keys = single("upriv-keys")
  private val delete = single("upriv-delete")
  private val blobsUpdate = single("upriv-blobs-update")
  val pack = single("upriv-pack")
  private val dataFolder = single("upriv-data-folder")
  private val folderNames = AtomicInteger()

  /**
   * Same as the desktop core's folder lane. Declared before the pool: an
   * object's members start in their order, so a later one is not set yet.
   */
  private const val FOLDER_LANE_SLOTS = 4

  /** The calls that reach a folder of a list, side by side. */
  private val folder: CoroutineDispatcher =
    Executors.newFixedThreadPool(FOLDER_LANE_SLOTS) { runnable ->
      Thread(runnable, "upriv-folder-${folderNames.getAndIncrement()}").apply { isDaemon = true }
    }.asCoroutineDispatcher()
  private val readNames = AtomicInteger()

  /** Same as the desktop core's read lane. Declared before the pool, as [FOLDER_LANE_SLOTS]. */
  private const val READ_LANE_SLOTS = 4

  /**
   * The file manager's reads, each of which waits for its vault's session
   * while that session seals. Its writes stay on the light lane, in the order
   * they come; a read that must see a write is sent once that write answered.
   */
  private val read: CoroutineDispatcher =
    Executors.newFixedThreadPool(READ_LANE_SLOTS) { runnable ->
      Thread(runnable, "upriv-read-${readNames.getAndIncrement()}").apply { isDaemon = true }
    }.asCoroutineDispatcher()
  private val importNames = AtomicInteger()
  val importFiles: CoroutineDispatcher =
    Executors.newFixedThreadPool(phoneImportThreads()) { runnable ->
      Thread(runnable, "upriv-import-${importNames.getAndIncrement()}").apply { isDaemon = true }
    }.asCoroutineDispatcher()

  /** Same cap as Rust `import_slots_for(cores, phone = true)`. One core stays one thread. */
  private fun phoneImportThreads(): Int {
    val cores = Runtime.getRuntime().availableProcessors().coerceAtLeast(1)
    return (cores - 1).coerceIn(1, 2)
  }

  fun dispatcher(method: String): CoroutineDispatcher = when (method) {
    "app_version", "data_folder_give_up", "job_status", "job_stop", "job_skip_backup",
    "job_hurry" -> control
    "vault_open", "vault_create", "vault_ingest_open" -> argon2
    "vault_close", "vault_discard_import", "vault_plain_sync",
    "vault_plain_held_answer", "vault_plain_send", "vault_plain_unsend" -> lifecycle
    "vault_change_password", "vault_change_password_finish", "vault_change_kdf",
    "vault_change_storage", "vault_rebuild" -> keys
    "vault_delete", "backup_delete", "data_folder_delete" -> delete
    "vault_blobs_update" -> blobsUpdate
    "external_overwrite", "vault_fs_import_os_file", "vault_import_probe",
    "vault_fs_delete", "vault_fs_unclaimed_delete" -> importFiles
    "vault_import_store",
    "vault_import_7z",
    "vault_import_files_zip",
    "vault_import_os_path",
    "vault_import_into",
    "vault_export",
    "vault_unfinished_sweep",
    "vault_plain_leftover_remove",
    "backup_write",
    "backup_move",
    "backup_follow_rename",
    "backup_export" -> pack
    "data_folder_export" -> dataFolder
    "folder_status", "data_folder_search", "data_folder_returned", "vault_unlocked_destination",
    "vault_unlocked_folder_attach", "vault_sessions_ended", "backup_folders",
    "backup_folder_in_use", "backup_folder_list", "backup_folder_forget",
    "backup_preview", "backup_pin", "backup_rename",
    "vault_disk_usage", "data_folder_size", "quarantined_file_list", "import_room",
    "clipboard_check_expired", "data_folder_delete_probe", "data_folder_backup_trees" -> folder
    "vault_fs_read_range", "vault_fs_read", "vault_fs_list", "vault_fs_stat",
    "vault_fs_search", "vault_fs_problems", "vault_fs_preview_fits",
    "vault_fs_revision", "vault_fs_unclaimed_list", "vault_fs_os_path" -> read
    else -> light
  }
}

/**
 * Expo `CodedException` — the JS side sees `{ code, message }` matching the
 * Rust `RpcError` shape, so mobile error handling stays uniform between
 * "TOML failure from Rust" and "SAF failure from Kotlin".
 */
private class SafCodedException(code: String, message: String) : CodedException(code, message, null)

private fun rpcError(code: String, message: String): String {
  val error = org.json.JSONObject()
  error.put("code", code)
  error.put("message", message)
  val envelope = org.json.JSONObject()
  envelope.put("ok", false)
  envelope.put("error", error)
  return envelope.toString()
}

private fun envelopeOk(raw: String): Boolean {
  return try {
    org.json.JSONObject(raw).optBoolean("ok", false)
  } catch (_: Exception) {
    false
  }
}

/** The path an import envelope says its document took. */
private fun importedPath(raw: String): String? {
  return try {
    org.json.JSONObject(raw).optJSONObject("result")?.optString("path")?.takeIf { it.isNotEmpty() }
  } catch (_: Exception) {
    null
  }
}

/**
 * Hand the content file to Rust as a file descriptor. A provider that cannot
 * open a descriptor is copied through a pipe, which holds only a small buffer.
 */
private fun streamContentUri(
  context: Context,
  vaultId: String,
  parentPath: String,
  name: String,
  contentUri: String,
  job: String,
): String {
  val uri = Uri.parse(contentUri)
  val resolver = context.contentResolver
  val descriptor =
    try {
      resolver.openFileDescriptor(uri, "r")
    } catch (_: Exception) {
      null
    }
  if (descriptor != null) {
    val fd = descriptor.detachFd()
    descriptor.close()
    return importContentFd(vaultId, parentPath, name, fd, job)
  }
  val input =
    try {
      resolver.openInputStream(uri)
    } catch (_: Exception) {
      return rpcError("import_source_unreadable", "could not read the import file")
    } ?: return rpcError("import_source_unreadable", "could not read the import file")
  val pipe =
    try {
      ParcelFileDescriptor.createPipe()
    } catch (_: Exception) {
      input.close()
      return rpcError("import_source_unreadable", "could not read the import file")
    }
  val readSide = pipe[0]
  val writeSide = pipe[1]
  val copyError = AtomicReference<Exception>(null)
  val writer =
    Thread {
      try {
        ParcelFileDescriptor.AutoCloseOutputStream(writeSide).use { out ->
          input.use { stream -> stream.copyTo(out, 256 * 1024) }
        }
      } catch (error: Exception) {
        copyError.set(error)
        runCatching { input.close() }
      }
    }
  writer.start()
  val readFd = readSide.detachFd()
  val imported =
    try {
      importContentFd(vaultId, parentPath, name, readFd, job)
    } catch (_: Exception) {
      // Rust takes the descriptor only after this call is entered. Closing it
      // here unblocks the writer when the call never reached Rust.
      closeAbandonedImportFd(readFd)
      writer.join()
      return rpcError("import_source_unreadable", "could not read the import file")
    }
  writer.join()
  val failed = copyError.get()
  if (failed != null && envelopeOk(imported)) {
    // Closing the pipe is a normal end of file, so Rust stores the bytes it
    // already read. Drop that partial document before the batch seals it.
    importedPath(imported)?.let { path -> discardPartialImport(vaultId, path) }
    return rpcError("import_source_unreadable", "could not read the import file")
  }
  return imported
}

/** Remove a document staged from a pipe that closed early, at `path`. */
private fun discardPartialImport(vaultId: String, path: String) {
  val params =
    org.json.JSONObject()
      .put("id", vaultId)
      .put("paths", org.json.JSONArray().put(path))
      .toString()
  runCatching { invoke("vault_fs_delete", params) }
}

private fun closeAbandonedImportFd(fd: Int) {
  if (fd < 0) return
  try {
    ParcelFileDescriptor.adoptFd(fd).close()
  } catch (_: Exception) {
    /* already closed */
  }
}
