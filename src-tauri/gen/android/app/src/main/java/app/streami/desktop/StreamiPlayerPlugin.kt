package app.streami.desktop

import android.app.Activity
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.appcompat.app.AppCompatActivity
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackGroup
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import kotlin.math.roundToInt

private data class PlayerRect(
  val x: Float,
  val y: Float,
  val width: Float,
  val height: Float,
  val dpr: Float
)

private data class TrackEntry(
  val index: Int,
  val group: TrackGroup,
  val label: String,
  val language: String,
  val selected: Boolean
)

@OptIn(UnstableApi::class)
@TauriPlugin
class StreamiPlayerPlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null
  private var player: ExoPlayer? = null
  private var playerView: PlayerView? = null
  private var currentKey: String? = null
  private var pendingRect: PlayerRect? = null
  private var fullscreen = false
  private var audioTracks: List<TrackEntry> = emptyList()
  private var subtitleTracks: List<TrackEntry> = emptyList()
  private var usingSoftwareDecoder = false
  private var lastMediaUrl: String? = null
  private var lastStartPositionMs = 0L
  private var lastAutoplay = true
  private var lastSpeed = 1f
  private val handler = Handler(Looper.getMainLooper())

  private val ticker = object : Runnable {
    override fun run() {
      val p = player ?: return
      if (p.isPlaying) {
        emitTime(p)
        handler.postDelayed(this, 500)
      }
    }
  }

  private val listener = object : Player.Listener {
    override fun onPlaybackStateChanged(playbackState: Int) {
      val p = player ?: return
      when (playbackState) {
        Player.STATE_BUFFERING -> emit("buffering")
        Player.STATE_READY -> {
          emit("ready") { payload ->
            payload.put("durationMs", durationMs(p))
          }
          if (p.isPlaying) {
            emit("playing") { payload ->
              payload.put("durationMs", durationMs(p))
            }
          }
        }
        Player.STATE_ENDED -> {
          handler.removeCallbacks(ticker)
          emit("ended") { payload ->
            payload.put("positionMs", p.currentPosition)
            payload.put("durationMs", durationMs(p))
          }
        }
        Player.STATE_IDLE -> {}
      }
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
      val p = player ?: return
      if (isPlaying) {
        emit("playing") { payload ->
          payload.put("positionMs", p.currentPosition)
          payload.put("durationMs", durationMs(p))
        }
        handler.removeCallbacks(ticker)
        handler.post(ticker)
      } else {
        handler.removeCallbacks(ticker)
        emit("paused") { payload ->
          payload.put("positionMs", p.currentPosition)
          payload.put("durationMs", durationMs(p))
        }
      }
    }

    override fun onPlayerError(error: PlaybackException) {
      val decoderError = error.errorCode == PlaybackException.ERROR_CODE_DECODING_FAILED ||
        error.errorCode == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
      val url = lastMediaUrl
      if (decoderError && !usingSoftwareDecoder && url != null) {
        val position = player?.currentPosition ?: lastStartPositionMs
        val playWhenReady = player?.playWhenReady ?: lastAutoplay
        usingSoftwareDecoder = true
        rebuildPlayer(url, position, playWhenReady, lastSpeed)
        return
      }
      handler.removeCallbacks(ticker)
      emit("error") { payload ->
        payload.put("message", error.errorCodeName + ": " + (error.message ?: "Playback failed."))
      }
    }

    override fun onTracksChanged(tracks: Tracks) {
      updateTracks(tracks)
    }
  }

  override fun load(webView: WebView) {
    this.webView = webView
  }

  override fun onPause(activity: AppCompatActivity) {
    activity.runOnUiThread {
      player?.pause()
    }
  }

  override fun onDestroy(activity: AppCompatActivity) {
    handler.removeCallbacks(ticker)
    activity.runOnUiThread {
      player?.release()
      player = null
      playerView?.let { view ->
        (view.parent as? ViewGroup)?.removeView(view)
      }
      playerView = null
    }
  }

  private fun durationMs(p: ExoPlayer): Long {
    val duration = p.duration
    return if (duration == C.TIME_UNSET || duration < 0) 0L else duration
  }

  private fun emit(type: String, configure: (JSObject) -> Unit = {}) {
    val payload = JSObject()
    payload.put("type", type)
    configure(payload)
    val json = payload.toString()
    val script = "window.__streamiAndroidPlayerEvent && window.__streamiAndroidPlayerEvent($json)"
    webView?.post {
      webView?.evaluateJavascript(script, null)
    }
  }

  private fun emitTime(p: ExoPlayer) {
    emit("time") { payload ->
      payload.put("positionMs", p.currentPosition)
      payload.put("durationMs", durationMs(p))
      payload.put("bufferedMs", p.bufferedPosition)
    }
  }

  private fun createPlayer(): ExoPlayer {
    val selector = if (usingSoftwareDecoder) {
      MediaCodecSelector.PREFER_SOFTWARE
    } else {
      MediaCodecSelector.DEFAULT
    }
    val renderersFactory = DefaultRenderersFactory(activity)
      .setMediaCodecSelector(selector)
      .setEnableDecoderFallback(true)
    return ExoPlayer.Builder(activity, renderersFactory).build().also { it.addListener(listener) }
  }

  private fun rebuildPlayer(url: String, positionMs: Long, playWhenReady: Boolean, speed: Float) {
    val view = playerView ?: return
    val old = player
    old?.removeListener(listener)
    old?.release()
    val exo = createPlayer()
    player = exo
    view.player = exo
    exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
      .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
      .clearOverridesOfType(C.TRACK_TYPE_TEXT)
      .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, false)
      .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
      .build()
    exo.setPlaybackSpeed(speed)
    exo.setMediaItem(MediaItem.fromUri(Uri.parse(url)))
    if (positionMs > 0L) exo.seekTo(positionMs)
    exo.prepare()
    exo.playWhenReady = playWhenReady
  }

  private fun ensurePlayer(): PlayerView {
    val existing = playerView
    if (existing != null && player != null) return existing
    val content = activity.findViewById<ViewGroup>(android.R.id.content)
    val view = PlayerView(activity).apply {
      useController = true
      resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
      setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
      setShutterBackgroundColor(Color.BLACK)
      setKeepContentOnPlayerReset(true)
      setBackgroundColor(Color.BLACK)
      visibility = View.GONE
    }
    view.setFullscreenButtonClickListener { isFullscreen ->
      fullscreen = isFullscreen
      applyFullscreen(view, isFullscreen)
      view.setFullscreenButtonState(isFullscreen)
      emit("fullscreen") { payload ->
        payload.put("fullscreen", isFullscreen)
      }
    }
    val exo = createPlayer()
    view.player = exo
    content.addView(view, FrameLayout.LayoutParams(1, 1))
    player = exo
    playerView = view
    return view
  }

  private fun applyRect(view: PlayerView, rect: PlayerRect) {
    val density = if (rect.dpr > 0f) rect.dpr else activity.resources.displayMetrics.density
    val width = (rect.width * density).roundToInt().coerceAtLeast(1)
    val height = (rect.height * density).roundToInt().coerceAtLeast(1)
    val params = view.layoutParams as? FrameLayout.LayoutParams
      ?: FrameLayout.LayoutParams(width, height)
    params.width = width
    params.height = height
    params.leftMargin = (rect.x * density).roundToInt()
    params.topMargin = (rect.y * density).roundToInt()
    params.gravity = Gravity.TOP or Gravity.START
    view.layoutParams = params
    view.requestLayout()
  }

  private fun applyFullscreen(view: PlayerView, value: Boolean) {
    if (value) {
      view.layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
      view.requestLayout()
    } else {
      pendingRect?.let { applyRect(view, it) }
    }
  }

  private fun updateTracks(tracks: Tracks) {
    val audio = mutableListOf<TrackEntry>()
    val subtitles = mutableListOf<TrackEntry>()
    for (group in tracks.groups) {
      when (group.type) {
        C.TRACK_TYPE_AUDIO -> {
          if (group.length > 0) {
            val format = group.getTrackFormat(0)
            val label = format.label?.takeIf { it.isNotBlank() }
              ?: format.language?.takeIf { it.isNotBlank() }
              ?: "Audio ${audio.size + 1}"
            audio.add(
              TrackEntry(
                audio.size,
                group.mediaTrackGroup,
                label,
                format.language ?: "",
                group.isSelected
              )
            )
          }
        }
        C.TRACK_TYPE_TEXT -> {
          if (group.length > 0) {
            val format = group.getTrackFormat(0)
            val label = format.label?.takeIf { it.isNotBlank() }
              ?: format.language?.takeIf { it.isNotBlank() }
              ?: "Subtitle ${subtitles.size + 1}"
            subtitles.add(
              TrackEntry(
                subtitles.size,
                group.mediaTrackGroup,
                label,
                format.language ?: "",
                group.isSelected
              )
            )
          }
        }
      }
    }
    audioTracks = audio
    subtitleTracks = subtitles
    val selectedAudio = audio.indexOfFirst { it.selected }.coerceAtLeast(0)
    val selectedSubtitle = subtitles.indexOfFirst { it.selected }
    emit("tracks") { payload ->
      val audioArray = JSArray()
      for (track in audio) {
        val item = JSObject()
        item.put("index", track.index)
        item.put("label", track.label)
        item.put("language", track.language)
        item.put("selected", track.selected)
        audioArray.put(item)
      }
      val subtitleArray = JSArray()
      for (track in subtitles) {
        val item = JSObject()
        item.put("index", track.index)
        item.put("label", track.label)
        item.put("language", track.language)
        item.put("selected", track.selected)
        subtitleArray.put(item)
      }
      payload.put("audioTracks", audioArray)
      payload.put("subtitleTracks", subtitleArray)
      payload.put("selectedAudio", selectedAudio)
      payload.put("selectedSubtitle", selectedSubtitle)
    }
  }

  @Command
  fun load(invoke: Invoke) {
    val args = invoke.getArgs()
    val url = args.optString("url", "")
    if (url.isBlank()) {
      invoke.reject("Missing media URL.")
      return
    }
    val key = args.optString("key", "stream")
    val startPosition = args.optDouble("startPosition", 0.0).coerceAtLeast(0.0)
    val autoplay = args.optBoolean("autoplay", true)
    val speed = args.optDouble("speed", 1.0).toFloat().coerceIn(0.25f, 4.0f)
    val rect = PlayerRect(
      args.optDouble("x", 0.0).toFloat(),
      args.optDouble("y", 0.0).toFloat(),
      args.optDouble("width", 1.0).toFloat(),
      args.optDouble("height", 1.0).toFloat(),
      args.optDouble("dpr", activity.resources.displayMetrics.density.toDouble()).toFloat()
    )
    activity.runOnUiThread {
      try {
        val view = ensurePlayer()
        val p = player!!
        currentKey = key
        lastMediaUrl = url
        lastStartPositionMs = (startPosition * 1000.0).toLong()
        lastAutoplay = autoplay
        lastSpeed = speed
        pendingRect = rect
        fullscreen = false
        view.setFullscreenButtonState(false)
        audioTracks = emptyList()
        subtitleTracks = emptyList()
        applyRect(view, rect)
        view.visibility = View.VISIBLE
        view.bringToFront()
        p.stop()
        p.clearMediaItems()
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
          .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
          .clearOverridesOfType(C.TRACK_TYPE_TEXT)
          .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, false)
          .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
          .build()
        p.setPlaybackSpeed(speed)
        p.setMediaItem(MediaItem.fromUri(Uri.parse(url)))
        if (startPosition > 0.0) {
          p.seekTo((startPosition * 1000.0).toLong())
        }
        p.prepare()
        p.playWhenReady = autoplay
        emit("ready") { payload ->
          payload.put("durationMs", durationMs(p))
        }
        invoke.resolve()
      } catch (error: Exception) {
        invoke.reject(error.message ?: "Could not start the native player.", error)
      }
    }
  }

  @Command
  fun play(invoke: Invoke) {
    activity.runOnUiThread {
      player?.play()
      invoke.resolve()
    }
  }

  @Command
  fun pause(invoke: Invoke) {
    activity.runOnUiThread {
      player?.pause()
      invoke.resolve()
    }
  }

  @Command
  fun seek(invoke: Invoke) {
    val position = invoke.getArgs().optDouble("position", 0.0).coerceAtLeast(0.0)
    activity.runOnUiThread {
      player?.seekTo((position * 1000.0).toLong())
      invoke.resolve()
    }
  }

  @Command
  fun setSpeed(invoke: Invoke) {
    val speed = invoke.getArgs().optDouble("speed", 1.0).toFloat().coerceIn(0.25f, 4.0f)
    activity.runOnUiThread {
      player?.setPlaybackSpeed(speed)
      invoke.resolve()
    }
  }

  @Command
  fun stop(invoke: Invoke) {
    activity.runOnUiThread {
      handler.removeCallbacks(ticker)
      player?.pause()
      player?.stop()
      player?.clearMediaItems()
      playerView?.visibility = View.GONE
      playerView?.setFullscreenButtonState(false)
      fullscreen = false
      currentKey = null
      invoke.resolve()
    }
  }

  @Command
  fun setRect(invoke: Invoke) {
    val args = invoke.getArgs()
    val rect = PlayerRect(
      args.optDouble("x", 0.0).toFloat(),
      args.optDouble("y", 0.0).toFloat(),
      args.optDouble("width", 1.0).toFloat(),
      args.optDouble("height", 1.0).toFloat(),
      args.optDouble("dpr", activity.resources.displayMetrics.density.toDouble()).toFloat()
    )
    activity.runOnUiThread {
      pendingRect = rect
      val view = playerView
      if (view != null && !fullscreen) {
        applyRect(view, rect)
      }
      invoke.resolve()
    }
  }

  @Command
  fun setFullscreen(invoke: Invoke) {
    val value = invoke.getArgs().optBoolean("fullscreen", false)
    activity.runOnUiThread {
      fullscreen = value
      val view = playerView
      if (view != null) {
        applyFullscreen(view, value)
        view.setFullscreenButtonState(value)
      }
      invoke.resolve()
    }
  }

  @Command
  fun selectAudio(invoke: Invoke) {
    val index = invoke.getArgs().optInt("index", 0)
    activity.runOnUiThread {
      val p = player
      if (p == null) {
        invoke.resolve()
        return@runOnUiThread
      }
      val track = audioTracks.getOrNull(index)
      val builder = p.trackSelectionParameters.buildUpon()
        .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
      if (track != null) {
        builder.setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, false)
        builder.addOverride(TrackSelectionOverride(track.group, 0))
      }
      p.trackSelectionParameters = builder.build()
      invoke.resolve()
    }
  }

  @Command
  fun selectSubtitle(invoke: Invoke) {
    val index = invoke.getArgs().optInt("index", -1)
    activity.runOnUiThread {
      val p = player
      if (p == null) {
        invoke.resolve()
        return@runOnUiThread
      }
      val builder = p.trackSelectionParameters.buildUpon()
        .clearOverridesOfType(C.TRACK_TYPE_TEXT)
      if (index < 0) {
        builder.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
      } else {
        val track = subtitleTracks.getOrNull(index)
        if (track != null) {
          builder.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
          builder.addOverride(TrackSelectionOverride(track.group, 0))
        }
      }
      p.trackSelectionParameters = builder.build()
      invoke.resolve()
    }
  }
}
