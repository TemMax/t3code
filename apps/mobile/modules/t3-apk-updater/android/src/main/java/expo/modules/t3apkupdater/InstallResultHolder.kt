package expo.modules.t3apkupdater

import android.content.Intent

/** Process-wide bridge from [InstallResultReceiver] to the live module, if any. */
internal object InstallResultHolder {
  private var module: T3ApkUpdaterModule? = null
  private var pendingConfirmation: Intent? = null

  @Synchronized
  fun attach(module: T3ApkUpdaterModule) {
    this.module = module
  }

  @Synchronized
  fun detach(module: T3ApkUpdaterModule) {
    if (this.module === module) this.module = null
  }

  @Synchronized
  fun report(status: String, message: String) {
    module?.sendInstallResult(status, message)
  }

  @Synchronized
  fun requestConfirmation(confirmation: Intent) {
    pendingConfirmation = confirmation
    showPendingConfirmation()
  }

  // Android blocks activity starts from the background, so the system confirmation dialog
  // is held until an activity of the app is resumed; only the latest session's is kept.
  @Synchronized
  fun showPendingConfirmation() {
    val confirmation = pendingConfirmation ?: return
    if (module?.startConfirmation(confirmation) == true) pendingConfirmation = null
  }
}
