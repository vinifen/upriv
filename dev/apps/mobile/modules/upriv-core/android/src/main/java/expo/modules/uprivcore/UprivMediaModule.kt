package expo.modules.uprivcore

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The file manager's audio and video player (`UprivMediaView`). A module
 * exports one view, and `UprivCoreModule` exports the PDF view.
 */
class UprivMediaModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("UprivMedia")

    // Nothing plays while Upriv is not on screen.
    OnActivityEntersBackground { UprivMediaView.pauseAll() }

    View(UprivMediaView::class) {
      Events("onReady", "onPlayingChange", "onPosition", "onNoPicture", "onFailed")
      Prop("vaultId") { view: UprivMediaView, value: String -> view.vaultId = value }
      Prop("path") { view: UprivMediaView, value: String -> view.path = value }
      Prop("size") { view: UprivMediaView, value: Double -> view.size = value }
      Prop("kind") { view: UprivMediaView, value: String -> view.kind = value }
      Prop("start") { view: UprivMediaView, value: Double -> view.start = value }
      Prop("active") { view: UprivMediaView, value: Boolean -> view.active = value }
      OnViewDidUpdateProps { view: UprivMediaView -> view.load() }
      OnViewDestroys { view: UprivMediaView -> view.destroy() }
      // A view's functions run on the main thread, as the player needs.
      AsyncFunction("enterFullscreen") { view: UprivMediaView -> view.enterFullscreen() }
      AsyncFunction("exitFullscreen") { view: UprivMediaView -> view.exitFullscreen() }
    }
  }
}
