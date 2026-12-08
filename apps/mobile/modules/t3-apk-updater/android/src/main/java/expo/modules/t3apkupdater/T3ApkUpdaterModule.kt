package expo.modules.t3apkupdater

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class T3ApkUpdaterModule : Module() {
  @Volatile private var foreground = false

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("T3ApkUpdater")
    Events(INSTALL_RESULT_EVENT)

    OnCreate { InstallResultHolder.attach(this@T3ApkUpdaterModule) }
    OnDestroy { InstallResultHolder.detach(this@T3ApkUpdaterModule) }
    OnActivityEntersForeground {
      foreground = true
      InstallResultHolder.showPendingConfirmation()
    }
    OnActivityEntersBackground { foreground = false }

    // The shared async queue is a single thread; a long download must not hold it.
    AsyncFunction("download") Coroutine { url: String, fileName: String ->
      withContext(Dispatchers.IO) { ApkDownloader.download(context, url, fileName) }
    }
    AsyncFunction("install") Coroutine { path: String ->
      withContext(Dispatchers.IO) { ApkInstaller.install(context, path) }
    }
    // Before API 26 the "unknown sources" switch is global and the install dialog handles it.
    Function("canRequestPackageInstalls") {
      Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()
    }
    Function("openInstallPermissionSettings") {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return@Function false
      val activity = appContext.currentActivity ?: return@Function false
      val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
      try {
        activity.startActivity(intent)
        true
      } catch (e: ActivityNotFoundException) {
        false
      }
    }
  }

  internal fun sendInstallResult(status: String, message: String) {
    sendEvent(INSTALL_RESULT_EVENT, mapOf("status" to status, "message" to message))
  }

  /** Returns false when the confirmation has to wait for the app to come to the foreground. */
  internal fun startConfirmation(confirmation: Intent): Boolean {
    if (!foreground) return false
    val launcher = appContext.currentActivity ?: appContext.reactContext ?: return false
    try {
      launcher.startActivity(Intent(confirmation).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (e: ActivityNotFoundException) {
      sendInstallResult("failed", e.message ?: "No activity to confirm the install")
    }
    return true
  }

  private companion object {
    const val INSTALL_RESULT_EVENT = "onInstallResult"
  }
}
