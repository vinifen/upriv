package expo.modules.uprivcore

import android.net.Uri
import android.util.Base64
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import java.io.IOException
import java.io.InterruptedIOException
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import uniffi.upriv_ffi.invoke

private const val READ_METHOD = "vault_fs_read_range"

/** What one read asks core for: within its 4 MiB cap (`VAULT_FS_MAX_INLINE_BYTES`). */
private const val READ_BYTES = 1024 * 1024

/**
 * One vault file for Media3, read by range from core into RAM: no file, no
 * content URI, and no cache. The player's loading thread waits for each read,
 * which runs on the read lane, as a PDF's do. The bytes held here are wiped
 * before each read and when the source closes.
 */
@OptIn(UnstableApi::class)
internal class VaultRangeDataSource(
  private val vaultId: String,
  private val path: String,
  private val size: Long,
) : BaseDataSource(/* isNetwork= */ false) {
  /** The last read: `buffered` bytes from file offset `bufferStart`. */
  private val buffer = ByteArray(READ_BYTES)
  private var bufferStart = 0L
  private var buffered = 0
  private var position = 0L
  private var remaining = 0L
  private var uri: Uri? = null
  private var opened = false

  override fun open(dataSpec: DataSpec): Long {
    uri = dataSpec.uri
    transferInitializing(dataSpec)
    if (dataSpec.position > size) {
      throw DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
    }
    position = dataSpec.position
    remaining = size - position
    val bounded = dataSpec.length != C.LENGTH_UNSET.toLong()
    if (bounded) remaining = minOf(remaining, dataSpec.length)
    opened = true
    transferStarted(dataSpec)
    return if (bounded) dataSpec.length else remaining
  }

  override fun read(target: ByteArray, offset: Int, length: Int): Int {
    if (length == 0) return 0
    if (remaining == 0L) return C.RESULT_END_OF_INPUT
    if (position < bufferStart || position >= bufferStart + buffered) {
      fill(position)
      if (buffered == 0) {
        // The file holds less than its size said: it changed, and its tab opens it again.
        remaining = 0
        return C.RESULT_END_OF_INPUT
      }
    }
    val at = (position - bufferStart).toInt()
    val count = minOf(length.toLong(), remaining, (buffered - at).toLong()).toInt()
    System.arraycopy(buffer, at, target, offset, count)
    position += count
    remaining -= count
    bytesTransferred(count)
    return count
  }

  override fun getUri(): Uri? = uri

  override fun close() {
    wipe()
    uri = null
    if (opened) {
      opened = false
      transferEnded()
    }
  }

  private fun wipe() {
    buffer.fill(0)
    buffered = 0
  }

  /** Reads the bytes from `from` on into [buffer]. */
  private fun fill(from: Long) {
    wipe()
    bufferStart = from
    val length = minOf(READ_BYTES.toLong(), size - from).toInt()
    val params =
      JSONObject()
        .put("id", vaultId)
        .put("path", path)
        .put("offset", from)
        .put("len", length)
        .toString()
    val raw =
      try {
        runBlocking(CoreLanes.laneFor(READ_METHOD, params)) { invoke(READ_METHOD, params) }
      } catch (_: InterruptedException) {
        // The player let go of this load (a seek, a release); the read ends unread.
        Thread.currentThread().interrupt()
        throw InterruptedIOException()
      } catch (error: RuntimeException) {
        throw IOException("internal_error", error)
      }
    val answer = runCatching { JSONObject(raw) }.getOrNull() ?: throw IOException("internal_error")
    val result =
      answer.takeIf { it.optBoolean("ok") }?.optJSONObject("result")
        ?: throw IOException(answer.optJSONObject("error")?.optString("code") ?: "internal_error")
    val bytes =
      runCatching { Base64.decode(result.optString("contentB64"), Base64.DEFAULT) }.getOrNull()
        ?: throw IOException("internal_error")
    try {
      buffered = minOf(bytes.size, buffer.size)
      System.arraycopy(bytes, 0, buffer, 0, buffered)
    } finally {
      bytes.fill(0)
    }
  }

  /** Sources of one file: the player makes one for each load. */
  class Factory(
    private val vaultId: String,
    private val path: String,
    private val size: Long,
  ) : DataSource.Factory {
    override fun createDataSource(): DataSource = VaultRangeDataSource(vaultId, path, size)
  }
}
