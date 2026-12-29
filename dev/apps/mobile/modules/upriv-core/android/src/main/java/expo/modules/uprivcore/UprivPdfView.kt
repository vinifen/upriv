package expo.modules.uprivcore

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.annotation.RequiresApi
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.ByteArrayInputStream
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import uniffi.upriv_ffi.invoke

private const val ASSET_HOST = "appassets.androidplatform.net"
private const val ASSET_ORIGIN = "https://$ASSET_HOST"
/** `npm run build:pdf-viewer` (apps/mobile) writes the page into the module's assets. */
private const val PAGE_URL = "$ASSET_ORIGIN/assets/pdf-viewer/index.html"
/** The name the page reaches Kotlin by (`apps/mobile/pdf-viewer/viewer.ts`). */
private const val CHANNEL = "uprivPdf"
private const val READ_METHOD = "vault_fs_read_range"
/** Same cap as core's `VAULT_FS_MAX_INLINE_BYTES`; the page asks for 1 MiB at most. */
private const val MAX_READ_BYTES = 4 * 1024 * 1024
/** The oldest Chromium that runs the page and pdf.js's worker (`target` of `pdf-viewer/vite.config.mjs`). */
private const val MIN_CHROMIUM = 119
private val CHROMIUM_IN_USER_AGENT = Regex("Chrome/(\\d+)")

/** The link schemes a PDF may open, as `markdownLinkHref` allows them. */
private val LINK_SCHEMES = setOf("http", "https", "mailto")

/**
 * A PDF of an open vault, drawn by the shared pdf.js viewer in a WebView: the
 * page (`pdf-viewer/` among the module's assets) is served by
 * `WebViewAssetLoader`, and it asks for ranges of the one file this view was
 * given, which Kotlin reads from core. The bytes never pass through the RN JS
 * thread or a file. The page names no path and reaches no other method; it
 * has no file or content access, no cache, and no navigation, and any other
 * request is refused.
 */
@SuppressLint("ViewConstructor", "SetJavaScriptEnabled")
class UprivPdfView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  private val onDocument by EventDispatcher()
  private val onPage by EventDispatcher()
  private val onZoom by EventDispatcher()
  private val onPassword by EventDispatcher()
  private val onLink by EventDispatcher()
  private val onFailed by EventDispatcher()

  /** Props: the open vault and the file to read. [load] keeps the pair it opens. */
  var vaultId = ""
  var path = ""
  /** What the page opens with (JSON: size, page, zoom, pageLabel), passed through as is. */
  var options = ""

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private val assetLoader =
    WebViewAssetLoader.Builder()
      .setDomain(ASSET_HOST)
      .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
      .build()
  /** `null` once destroyed, and on a phone whose WebView is off or missing, where building one throws. */
  private var webView: WebView? = runCatching { WebView(context) }.getOrNull()
  private var reply: JavaScriptReplyProxy? = null
  private var loaded = false

  /** The vault and file [load] opened: every range reads these, whatever the props say later. */
  private var source: Source? = null

  private data class Source(val vaultId: String, val path: String)

  init {
    webView?.let(::setUp)
  }

  private fun setUp(web: WebView) {
    web.setBackgroundColor(Color.TRANSPARENT)
    web.settings.apply {
      javaScriptEnabled = true
      allowFileAccess = false
      allowContentAccess = false
      domStorageEnabled = false
      cacheMode = WebSettings.LOAD_NO_CACHE
      javaScriptCanOpenWindowsAutomatically = false
      setSupportMultipleWindows(false)
      setSupportZoom(false)
      builtInZoomControls = false
      displayZoomControls = false
      setGeolocationEnabled(false)
    }
    if (WebViewFeature.isFeatureSupported(WebViewFeature.SAFE_BROWSING_ENABLE)) {
      WebSettingsCompat.setSafeBrowsingEnabled(web.settings, false)
    }
    web.webViewClient = Client()
    addView(web, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  /** Loads the page once every prop is set. */
  fun load() {
    if (loaded || vaultId.isEmpty() || path.isEmpty() || options.isEmpty()) return
    loaded = true
    val web = webView
    if (web == null) {
      onFailed(mapOf("kind" to "missing", "code" to ""))
      return
    }
    source = Source(vaultId, path)
    if (tooOld(web) || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      onFailed(mapOf("kind" to "unsupported", "code" to ""))
      return
    }
    WebViewCompat.addWebMessageListener(web, CHANNEL, setOf(ASSET_ORIGIN)) { _, message, origin, isMainFrame, proxy ->
      if (isMainFrame && origin == Uri.parse(ASSET_ORIGIN)) received(message.data, proxy)
    }
    web.loadUrl(PAGE_URL)
  }

  /** An older WebView loads the page and never runs its script, and says nothing about it. */
  private fun tooOld(web: WebView): Boolean {
    val version = CHROMIUM_IN_USER_AGENT.find(web.settings.userAgentString)?.groupValues?.get(1)
    return (version?.toIntOrNull() ?: MIN_CHROMIUM) < MIN_CHROMIUM
  }

  fun goToPage(page: Int) = post(JSONObject().put("type", "goToPage").put("page", page))

  /** `fit`, or a scale (1 is 100%). */
  fun setZoom(zoom: String) {
    val value: Any = if (zoom == "fit") zoom else zoom.toDoubleOrNull() ?: return
    post(JSONObject().put("type", "setZoom").put("zoom", value))
  }

  /** The PDF's own password, for pdf.js only; nothing here keeps it. */
  fun submitPassword(password: String) =
    post(JSONObject().put("type", "password").put("password", password))

  fun destroy() {
    scope.cancel()
    reply = null
    val web = webView ?: return
    webView = null
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      WebViewCompat.removeWebMessageListener(web, CHANNEL)
    }
    web.stopLoading()
    removeView(web)
    // Ends the page, and with it the file's bytes pdf.js holds.
    web.destroy()
  }

  private fun post(message: JSONObject) {
    reply?.postMessage(message.toString())
  }

  private fun received(data: String?, proxy: JavaScriptReplyProxy) {
    val message = data?.let { runCatching { JSONObject(it) }.getOrNull() } ?: return
    when (message.optString("type")) {
      "ready" -> {
        reply = proxy
        val opening = runCatching { JSONObject(options) }.getOrNull() ?: return
        post(JSONObject().put("type", "open").put("options", opening))
      }
      "read" -> read(message.optInt("id"), message.optLong("offset", -1), message.optInt("length", -1))
      "event" -> forward(message)
    }
  }

  private fun read(id: Int, offset: Long, length: Int) {
    val opened = source
    if (opened == null || offset < 0 || length !in 1..MAX_READ_BYTES) {
      post(rangeFailed(id, "invalid_request"))
      return
    }
    val params =
      JSONObject()
        .put("id", opened.vaultId)
        .put("path", opened.path)
        .put("offset", offset)
        .put("len", length)
        .toString()
    scope.launch {
      val raw =
        runCatching {
          withContext(CoreLanes.dispatcher(READ_METHOD)) { invoke(READ_METHOD, params) }
        }.getOrNull()
      val answer = raw?.let { runCatching { JSONObject(it) }.getOrNull() }
      val bytes = answer?.takeIf { it.optBoolean("ok") }?.optJSONObject("result")?.optString("contentB64")
      if (bytes != null) {
        post(JSONObject().put("type", "range").put("id", id).put("b64", bytes))
      } else {
        post(rangeFailed(id, answer?.optJSONObject("error")?.optString("code") ?: "internal_error"))
      }
    }
  }

  private fun rangeFailed(id: Int, code: String) =
    JSONObject().put("type", "rangeFailed").put("id", id).put("code", code)

  private fun forward(event: JSONObject) {
    when (event.optString("name")) {
      "document" -> onDocument(mapOf("pages" to event.optInt("pages")))
      "page" -> onPage(mapOf("page" to event.optInt("page")))
      "zoom" ->
        onZoom(mapOf("zoom" to event.opt("zoom").toString(), "scale" to event.optDouble("scale", 1.0)))
      "password" -> onPassword(mapOf("wrong" to event.optBoolean("wrong")))
      "failed" -> onFailed(mapOf("kind" to event.optString("kind"), "code" to event.optString("code")))
      "link" -> openLink(event.optString("url"))
    }
  }

  /** A link of the PDF, already checked by the page; only web pages and email go to the system. */
  private fun openLink(url: String) {
    val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return
    if (uri.scheme !in LINK_SCHEMES || !uri.userInfo.isNullOrEmpty()) return
    onLink(mapOf("url" to url))
  }

  private inner class Client : WebViewClient() {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
      assetLoader.shouldInterceptRequest(request.url)
        ?: WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

    @RequiresApi(Build.VERSION_CODES.O)
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
      destroy()
      onFailed(mapOf("kind" to "crashed", "code" to ""))
      return true
    }
  }
}
