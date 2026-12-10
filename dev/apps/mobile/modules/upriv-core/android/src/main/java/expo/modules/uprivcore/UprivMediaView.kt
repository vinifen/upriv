package expo.modules.uprivcore

import android.annotation.SuppressLint
import android.app.Dialog
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.view.ViewGroup
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.ui.PlayerView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.Collections
import java.util.WeakHashMap

/**
 * RAM the player holds ahead of where it plays: core's `MEDIA_STREAM_RAM_BYTES`,
 * which a media tab's preview check counts.
 */
private const val BUFFER_BYTES = 32 * 1024 * 1024

/** Seconds of the file the player keeps ahead, as long as they fit in [BUFFER_BYTES]. */
private const val MIN_BUFFER_MS = 15_000
private const val MAX_BUFFER_MS = 20_000

/** While a file plays, how often it says where it is. */
private const val POSITION_EVERY_MS = 1_000L

/** Media3 numbers its I/O errors 2000 to 2999: here, a read core refused. */
private val READ_ERRORS = 2000..2999

private val EXTENSION = Regex("^[a-z0-9]{1,8}$")

/**
 * The label Media3 knows the stream by. It holds no name or folder of the
 * file, only its extension, which tells the extractors which format to try
 * first.
 */
private fun streamUri(path: String): Uri {
  val extension = path.substringAfterLast('/').substringAfterLast('.', "").lowercase()
  val uri = Uri.Builder().scheme("upriv-media").authority("stream")
  if (EXTENSION.matches(extension)) uri.appendPath("file.$extension")
  return uri.build()
}

/**
 * Every read is local: one that fails is the file's or the vault's, and
 * reading it again changes nothing, so the failure shows at once.
 */
@OptIn(UnstableApi::class)
private class NoRetry : DefaultLoadErrorHandlingPolicy() {
  override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long =
    C.TIME_UNSET
}

/**
 * An audio or video file of an open vault, played by Media3 from RAM. Its
 * bytes come by range from core ([VaultRangeDataSource]), with no file,
 * cache, or download, and the player buffers at most [BUFFER_BYTES] ahead.
 * There is no media session, notification, or service, nothing goes to the
 * platform's playback metrics, and no wake lock is held: it plays only while
 * Upriv is on screen, which stays on meanwhile. It pauses when its file
 * manager is hidden ([active]), when the app leaves the foreground
 * ([pauseAll]), when another app takes the sound, and when headphones are
 * unplugged. A video fills the screen in a dialog of its own. The props that
 * name the file are read once, when [load] makes the player.
 */
@SuppressLint("ViewConstructor")
@OptIn(UnstableApi::class)
class UprivMediaView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  private val onReady by EventDispatcher()
  private val onPlayingChange by EventDispatcher()
  private val onPosition by EventDispatcher()
  private val onNoPicture by EventDispatcher()
  private val onFailed by EventDispatcher()

  /** Props: the open vault, the file and its size, `video` or `audio`, and the second it starts at. */
  var vaultId = ""
  var path = ""
  var size = -1.0
  var kind = ""
  var start = 0.0

  /** False while its file manager is hidden: playback pauses, and full screen ends. */
  var active = true
    set(value) {
      field = value
      if (!value) {
        player?.pause()
        exitFullscreen()
      }
    }

  private val playerView = PlayerView(context)
  private var player: ExoPlayer? = null

  /** A video track plays: the picture shows, and the video may fill the screen. */
  private var showsPicture = false
  private var ready = false

  /** The start was checked against the file's length once that was known. */
  private var startChecked = false
  private var fullscreen: Fullscreen? = null
  private val reportEverySecond =
    object : Runnable {
      override fun run() {
        reportPosition()
        postDelayed(this, POSITION_EVERY_MS)
      }
    }

  private class Fullscreen(val dialog: Dialog, val view: PlayerView)

  init {
    configure(playerView)
    addView(playerView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    live.add(this)
  }

  /** Makes the player once every prop that names the file is set. */
  fun load() {
    if (player != null || vaultId.isEmpty() || path.isEmpty() || size < 0 || kind.isEmpty()) return
    showsPicture = kind == "video"
    val loadControl =
      DefaultLoadControl.Builder()
        .setBufferDurationsMs(
          MIN_BUFFER_MS,
          MAX_BUFFER_MS,
          DefaultLoadControl.DEFAULT_BUFFER_FOR_PLAYBACK_MS,
          DefaultLoadControl.DEFAULT_BUFFER_FOR_PLAYBACK_AFTER_REBUFFER_MS,
        )
        .setTargetBufferBytes(BUFFER_BYTES)
        .setPrioritizeTimeOverSizeThresholds(false)
        .build()
    val sound =
      AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(if (showsPicture) C.AUDIO_CONTENT_TYPE_MOVIE else C.AUDIO_CONTENT_TYPE_MUSIC)
        .build()
    val made =
      ExoPlayer.Builder(context)
        .setLoadControl(loadControl)
        .setAudioAttributes(sound, /* handleAudioFocus= */ true)
        .setHandleAudioBecomingNoisy(true)
        .setUsePlatformDiagnostics(false)
        .build()
    val source =
      ProgressiveMediaSource.Factory(VaultRangeDataSource.Factory(vaultId, path, size.toLong()))
        .setLoadErrorHandlingPolicy(NoRetry())
        .createMediaSource(MediaItem.fromUri(streamUri(path)))
    made.addListener(Events())
    made.setMediaSource(source, startMs())
    made.prepare()
    player = made
    playerView.player = made
    if (!showsPicture) keepControlsShown()
  }

  /**
   * Fills the screen with the video, in a dialog of its own; Back or its
   * button leaves. The way in is the path bar's button: the view in the pane
   * shows none, since Media3 offers no way to hide one once it shows.
   */
  fun enterFullscreen() {
    val playing = player ?: return
    val activity = appContext.currentActivity ?: return
    if (fullscreen != null || !showsPicture || !active) return
    val view = PlayerView(activity)
    configure(view)
    // Before the listener: setting the state calls it.
    view.setFullscreenButtonState(true)
    view.setFullscreenButtonClickListener { isFullscreen -> if (!isFullscreen) exitFullscreen() }
    view.keepScreenOn = playing.isPlaying
    val dialog = Dialog(activity, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
    dialog.setContentView(
      view,
      ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
    )
    dialog.setOnDismissListener { exitFullscreen() }
    fullscreen = Fullscreen(dialog, view)
    dialog.show()
    dialog.window?.let { setSystemBarsHidden(it, true) }
    PlayerView.switchTargetView(playing, playerView, view)
  }

  fun exitFullscreen() {
    val shown = fullscreen ?: return
    fullscreen = null
    player?.let { PlayerView.switchTargetView(it, shown.view, playerView) }
    shown.dialog.setOnDismissListener(null)
    shown.dialog.dismiss()
  }

  /** Ends playback and lets go of the player, its decoders, and every byte they buffered. */
  fun destroy() {
    live.remove(this)
    removeCallbacks(reportEverySecond)
    exitFullscreen()
    playerView.keepScreenOn = false
    playerView.player = null
    player?.release()
    player = null
  }

  private fun startMs(): Long = (start * 1000).toLong().coerceAtLeast(0)

  /** What both views of the player share: no artwork, no next or previous, the spinner while it waits to play. */
  private fun configure(view: PlayerView) {
    view.setShutterBackgroundColor(Color.TRANSPARENT)
    view.setArtworkDisplayMode(PlayerView.ARTWORK_DISPLAY_MODE_OFF)
    view.setShowNextButton(false)
    view.setShowPreviousButton(false)
    view.setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
  }

  /** Audio's controls stay on screen; a video's hide after a while. */
  private fun keepControlsShown() {
    playerView.setControllerShowTimeoutMs(0)
    playerView.setControllerHideOnTouch(false)
    playerView.showController()
  }

  /** Where the file is, in seconds; at its end, the start, where it plays from next. */
  private fun reportPosition() {
    val playing = player ?: return
    val seconds =
      if (playing.playbackState == Player.STATE_ENDED) 0.0 else playing.currentPosition / 1000.0
    onPosition(mapOf("seconds" to seconds))
  }

  private inner class Events : Player.Listener {
    override fun onPlaybackStateChanged(playbackState: Int) {
      val playing = player ?: return
      if (playbackState != Player.STATE_READY && playbackState != Player.STATE_ENDED) return
      if (!startChecked) {
        startChecked = true
        // A second kept from an earlier play that the file's length no longer reaches.
        val duration = playing.duration
        if (startMs() > 0 && duration != C.TIME_UNSET && startMs() >= duration) {
          playing.seekTo(0)
          return
        }
      }
      if (!ready) {
        ready = true
        onReady(emptyMap())
      }
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
      playerView.keepScreenOn = isPlaying
      fullscreen?.view?.keepScreenOn = isPlaying
      removeCallbacks(reportEverySecond)
      if (isPlaying) postDelayed(reportEverySecond, POSITION_EVERY_MS)
      reportPosition()
      onPlayingChange(mapOf("playing" to isPlaying))
    }

    override fun onPositionDiscontinuity(
      oldPosition: Player.PositionInfo,
      newPosition: Player.PositionInfo,
      reason: Int,
    ) {
      if (reason == Player.DISCONTINUITY_REASON_SEEK) reportPosition()
    }

    override fun onTracksChanged(tracks: Tracks) {
      if (!showsPicture || tracks.isEmpty || tracks.isTypeSelected(C.TRACK_TYPE_VIDEO)) return
      showsPicture = false
      exitFullscreen()
      keepControlsShown()
      onNoPicture(emptyMap())
    }

    override fun onPlayerError(error: PlaybackException) {
      exitFullscreen()
      onFailed(mapOf("kind" to (if (error.errorCode in READ_ERRORS) "read_failed" else "unsupported")))
    }
  }

  companion object {
    /** The player views that exist, so the app leaving the foreground pauses each. Main thread only. */
    private val live: MutableSet<UprivMediaView> = Collections.newSetFromMap(WeakHashMap())

    /** The app left the foreground: nothing plays behind it. */
    fun pauseAll() {
      for (view in live.toList()) view.player?.pause()
    }
  }
}
