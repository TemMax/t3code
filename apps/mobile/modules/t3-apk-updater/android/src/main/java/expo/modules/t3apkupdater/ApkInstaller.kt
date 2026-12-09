package expo.modules.t3apkupdater

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import java.io.File

internal object ApkInstaller {
  fun install(context: Context, path: String) {
    val apk = File(path)
    if (!apk.isFile) throw ApkUpdaterException(ApkUpdaterException.INSTALL, "No APK at $path")
    val installer = context.packageManager.packageInstaller
    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
      setAppPackageName(context.packageName)
      setSize(apk.length())
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
      }
    }
    var sessionId: Int? = null
    try {
      val id = installer.createSession(params).also { sessionId = it }
      installer.openSession(id).use { session ->
        apk.inputStream().use { input ->
          session.openWrite("base.apk", 0, apk.length()).use { output ->
            input.copyTo(output)
            session.fsync(output)
          }
        }
        session.commit(resultIntent(context, id).intentSender)
      }
    } catch (e: Exception) {
      // createSession, openSession and commit also throw SecurityException and IllegalStateException.
      sessionId?.let { runCatching { installer.abandonSession(it) } }
      throw ApkUpdaterException(ApkUpdaterException.INSTALL, "APK install session failed: ${e.message}", e)
    }
  }

  // The installer adds the status extras to this intent when it fires, so it must be mutable;
  // before API 31 PendingIntents are mutable by default and FLAG_MUTABLE does not exist.
  private fun resultIntent(context: Context, sessionId: Int): PendingIntent {
    val intent = Intent(context, InstallResultReceiver::class.java)
      .setAction(InstallResultReceiver.ACTION_INSTALL_RESULT)
    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      PendingIntent.FLAG_MUTABLE
    } else {
      PendingIntent.FLAG_UPDATE_CURRENT
    }
    return PendingIntent.getBroadcast(context, sessionId, intent, flags)
  }
}
