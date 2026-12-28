package app.streami.desktop

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.MimeTypeMap
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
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
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileOutputStream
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
  private var subtitleContainer: FrameLayout? = null
  private var subtitleView: TextView? = null
  private var subtitleScale = 1f
  private var subtitleBackground = 0.55f
  private var subtitlePosition = 10f
  private var lastSubtitleText = ""
  private var rendererReady = false
  private var initialIntentHandled = false
  private val pendingMagnets = mutableListOf<String>()
  private var backCallback: OnBackPressedCallback? = null
  private var backPending = false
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

    override fun onPositionDiscontinuity(
      oldPosition: Player.PositionInfo,
      newPosition: Player.PositionInfo,
      reason: Int
    ) {
      val p = player ?: return
      emitTime(p)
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
    installBackHandler()
    if (!initialIntentHandled) {
      initialIntentHandled = true
      handleMagnetIntent(activity.intent)
    }
  }

  private fun installBackHandler() {
    if (backCallback != null) return
    val app = activity as? AppCompatActivity ?: return
    val callback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (backPending) return
        val view = webView
        if (view == null) {
          isEnabled = false
          app.onBackPressedDispatcher.onBackPressed()
          isEnabled = true
          return
        }
        backPending = true
        val timeout = Runnable {
          if (!backPending) return@Runnable
          backPending = false
          isEnabled = false
          app.onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
        handler.postDelayed(timeout, 800)
        view.evaluateJavascript(
          "(function(){try{return window.__streamiAndroidBack ? window.__streamiAndroidBack() : false}catch(e){return false}})()"
        ) { result ->
          handler.removeCallbacks(timeout)
          if (!backPending) return@evaluateJavascript
          backPending = false
          if (result == "true") return@evaluateJavascript
          isEnabled = false
          app.onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
      }
    }
    app.onBackPressedDispatcher.addCallback(app, callback)
    backCallback = callback
  }

  override fun onNewIntent(intent: Intent) {
    handleMagnetIntent(intent)
  }

  override fun onPause(activity: AppCompatActivity) {
    activity.runOnUiThread {
      player?.pause()
    }
  }

  override fun onDestroy(activity: AppCompatActivity) {
    handler.removeCallbacks(ticker)
    backCallback?.remove()
    backCallback = null
    activity.runOnUiThread {
      player?.release()
      player = null
      playerView?.let { view ->
        (view.parent as? ViewGroup)?.removeView(view)
      }
      playerView = null
      subtitleContainer?.let { view ->
        (view.parent as? ViewGroup)?.removeView(view)
      }
      subtitleContainer = null
      subtitleView = null
    }
  }

  private fun handleMagnetIntent(intent: Intent?) {
    if (intent == null || intent.action != Intent.ACTION_VIEW) return
    val url = intent.dataString ?: return
    if (!url.startsWith("magnet:", ignoreCase = true)) return
    if (rendererReady) {
      emitMagnet(url)
    } else {
      pendingMagnets.add(url)
    }
  }

  private fun emitMagnet(url: String) {
    val payload = JSObject()
    payload.put("url", url)
    val script = "window.__streamiAndroidMagnetEvent && window.__streamiAndroidMagnetEvent(${payload})"
    webView?.post {
      webView?.evaluateJavascript(script, null)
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
    ensureSubtitleView()
    return view
  }

  private fun dp(value: Float): Int =
    (value * activity.resources.displayMetrics.density).roundToInt()

  private fun ensureSubtitleView(): FrameLayout {
    val existing = subtitleContainer
    if (existing != null && subtitleView != null) return existing
    val content = activity.findViewById<ViewGroup>(android.R.id.content)
    val container = FrameLayout(activity).apply {
      clipChildren = false
      visibility = View.GONE
    }
    val text = TextView(activity).apply {
      setTextColor(Color.WHITE)
      gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
      setShadowLayer(2f, 0f, 1f, Color.BLACK)
      setLineSpacing(0f, 1.1f)
      maxLines = 6
      ellipsize = TextUtils.TruncateAt.END
      visibility = View.GONE
    }
    container.addView(
      text,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
      )
    )
    content.addView(container, FrameLayout.LayoutParams(1, 1))
    subtitleContainer = container
    subtitleView = text
    applySubtitleStyle()
    applySubtitleText()
    return container
  }

  private fun applySubtitleStyle() {
    val text = subtitleView ?: return
    text.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f * subtitleScale)
    val alpha = (subtitleBackground.coerceIn(0f, 1f) * 255f).roundToInt()
    text.background = GradientDrawable().apply {
      setColor(Color.argb(alpha, 0, 0, 0))
      cornerRadius = dp(6f).toFloat()
    }
    text.setPadding(dp(10f), dp(4f), dp(10f), dp(4f))
    updateSubtitleLayout()
  }

  private fun applySubtitleText() {
    val container = subtitleContainer ?: return
    val text = subtitleView ?: return
    if (lastSubtitleText.isBlank()) {
      text.text = ""
      text.visibility = View.GONE
      container.visibility = View.GONE
    } else {
      text.text = lastSubtitleText
      text.visibility = View.VISIBLE
      container.visibility = View.VISIBLE
      container.bringToFront()
    }
  }

  private fun updateSubtitleLayout() {
    val container = subtitleContainer ?: return
    val text = subtitleView ?: return
    val params = text.layoutParams as? FrameLayout.LayoutParams ?: return
    val height = if (fullscreen) {
      activity.resources.displayMetrics.heightPixels
    } else {
      val rect = pendingRect
      val density = if (rect != null && rect.dpr > 0f) rect.dpr else activity.resources.displayMetrics.density
      if (rect != null) (rect.height * density).roundToInt() else container.height
    }
    params.leftMargin = dp(16f)
    params.rightMargin = dp(16f)
    params.bottomMargin = (height * subtitlePosition.coerceIn(0f, 50f) / 100f)
      .roundToInt()
      .coerceAtLeast(dp(4f))
    params.gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
    text.layoutParams = params
    text.requestLayout()
  }

  private fun applyRectToView(view: View, rect: PlayerRect) {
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

  private fun applyRect(view: PlayerView, rect: PlayerRect) {
    applyRectToView(view, rect)
    subtitleContainer?.let { applyRectToView(it, rect) }
    updateSubtitleLayout()
  }

  private fun applyFullscreen(view: PlayerView, value: Boolean) {
    if (value) {
      view.layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
      view.requestLayout()
      subtitleContainer?.layoutParams = FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
      subtitleContainer?.requestLayout()
    } else {
      pendingRect?.let { applyRect(view, it) }
    }
    updateSubtitleLayout()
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
        lastSubtitleText = ""
        applySubtitleText()
        applyRect(view, rect)
        view.visibility = View.VISIBLE
        view.bringToFront()
        subtitleContainer?.bringToFront()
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
      lastSubtitleText = ""
      applySubtitleText()
      subtitleContainer?.visibility = View.GONE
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

  @Command
  fun consumeMagnets(invoke: Invoke) {
    rendererReady = true
    val payload = JSObject()
    val magnets = JSArray()
    for (url in pendingMagnets) {
      magnets.put(url)
    }
    pendingMagnets.clear()
    payload.put("magnets", magnets)
    invoke.resolve(payload)
  }

  @Command
  fun setSubtitleText(invoke: Invoke) {
    val text = invoke.getArgs().optString("text", "")
    activity.runOnUiThread {
      lastSubtitleText = text
      ensureSubtitleView()
      applySubtitleText()
      invoke.resolve()
    }
  }

  @Command
  fun setSubtitleStyle(invoke: Invoke) {
    val args = invoke.getArgs()
    val scale = args.optDouble("scale", 1.0).toFloat().coerceIn(0.5f, 2.5f)
    val background = args.optDouble("background", 0.55).toFloat().coerceIn(0f, 1f)
    val position = args.optDouble("position", 10.0).toFloat().coerceIn(0f, 50f)
    activity.runOnUiThread {
      subtitleScale = scale
      subtitleBackground = background
      subtitlePosition = position
      ensureSubtitleView()
      applySubtitleStyle()
      invoke.resolve()
    }
  }

  @Command
  fun pickLocalVideo(invoke: Invoke) {
    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "video/*"
        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("video/*"))
      }
      startActivityForResult(invoke, intent, "localVideoPicked")
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not open the file picker.")
    }
  }

  @ActivityCallback
  fun localVideoPicked(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode != Activity.RESULT_OK) {
      val payload = JSObject()
      payload.put("canceled", true)
      invoke.resolve(payload)
      return
    }
    val uri = result.data?.data
    if (uri == null) {
      val payload = JSObject()
      payload.put("canceled", true)
      invoke.resolve(payload)
      return
    }
    Thread {
      try {
        val file = copyPickedVideo(uri)
        handler.post {
          val payload = JSObject()
          payload.put("canceled", false)
          payload.put("path", file.absolutePath)
          payload.put("name", file.name)
          invoke.resolve(payload)
        }
      } catch (error: Exception) {
        handler.post {
          invoke.reject(error.message ?: "Could not import the selected video.")
        }
      }
    }.start()
  }

  private fun copyPickedVideo(uri: Uri): File {
    val resolver = activity.contentResolver
    var displayName = "video"
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
      if (cursor.moveToFirst()) {
        val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (index >= 0) {
          val value = cursor.getString(index)
          if (!value.isNullOrBlank()) displayName = value
        }
      }
    }
    var safeName = sanitizeFileName(displayName)
    if (safeName.isBlank()) safeName = "video"
    if (!hasVideoExtension(safeName)) {
      val extension = videoExtensionForMime(resolver.getType(uri))
      if (extension != null) safeName = "$safeName.$extension"
    }
    if (!hasVideoExtension(safeName)) {
      throw IllegalArgumentException("That file is not a supported video.")
    }
    val baseDir = activity.getExternalFilesDir(Environment.DIRECTORY_MOVIES)
      ?: File(activity.filesDir, "Movies")
    val directory = File(baseDir, "Streami")
    if (!directory.exists() && !directory.mkdirs()) {
      throw IllegalStateException("Could not create the downloads folder.")
    }
    var target = File(directory, safeName)
    var counter = 1
    while (target.exists()) {
      val dot = safeName.lastIndexOf('.')
      val stem = if (dot > 0) safeName.substring(0, dot) else safeName
      val extension = if (dot > 0) safeName.substring(dot) else ""
      target = File(directory, "$stem ($counter)$extension")
      counter += 1
    }
    val temp = File(directory, ".import-${System.currentTimeMillis()}.tmp")
    try {
      val input = resolver.openInputStream(uri)
        ?: throw IllegalStateException("Could not read the selected file.")
      input.use { source ->
        FileOutputStream(temp).use { output ->
          val buffer = ByteArray(1024 * 1024)
          while (true) {
            val read = source.read(buffer)
            if (read < 0) break
            output.write(buffer, 0, read)
          }
        }
      }
      if (!temp.renameTo(target)) {
        temp.copyTo(target, overwrite = true)
        temp.delete()
      }
    } catch (error: Exception) {
      temp.delete()
      throw error
    }
    return target
  }

  private fun sanitizeFileName(name: String): String {
    val base = File(name).name
    val cleaned = base.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").trim().trim('.')
    if (cleaned.length <= 180) return cleaned
    val dot = cleaned.lastIndexOf('.')
    val extension = if (dot > 0 && cleaned.length - dot <= 10) cleaned.substring(dot) else ""
    return cleaned.substring(0, 180 - extension.length) + extension
  }

  private fun hasVideoExtension(name: String): Boolean {
    val extension = name.substringAfterLast('.', "").lowercase()
    return extension in VIDEO_EXTENSIONS
  }

  private fun videoExtensionForMime(mime: String?): String? {
    if (mime.isNullOrBlank()) return null
    return when (mime.lowercase()) {
      "video/mp4" -> "mp4"
      "video/x-matroska" -> "mkv"
      "video/webm" -> "webm"
      "video/quicktime" -> "mov"
      "video/ogg" -> "ogv"
      "video/x-msvideo" -> "avi"
      "video/x-ms-wmv" -> "wmv"
      "video/x-flv" -> "flv"
      "video/mpeg" -> "mpg"
      "video/mp2t" -> "ts"
      "video/3gpp" -> "3gp"
      "video/3gpp2" -> "3g2"
      "video/x-ms-asf" -> "wmv"
      else -> MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.lowercase()
    }
  }

  companion object {
    private val VIDEO_EXTENSIONS = setOf(
      "mp4", "m4v", "mkv", "webm", "mov", "ogv", "ogm", "avi", "wmv", "flv",
      "mpg", "mpeg", "ts", "m2ts", "3gp", "3g2", "vob"
    )
  }
}
