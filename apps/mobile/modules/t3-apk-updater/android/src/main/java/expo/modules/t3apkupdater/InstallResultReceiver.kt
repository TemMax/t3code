package expo.modules.t3apkupdater

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build

class InstallResultReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
    val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "Install status $status"
    when (status) {
      PackageInstaller.STATUS_PENDING_USER_ACTION ->
        confirmationOf(intent)?.let(InstallResultHolder::requestConfirmation)
      PackageInstaller.STATUS_SUCCESS -> Unit
      PackageInstaller.STATUS_FAILURE_ABORTED -> InstallResultHolder.report("aborted", message)
      else -> InstallResultHolder.report("failed", message)
    }
  }

  @Suppress("DEPRECATION")
  private fun confirmationOf(intent: Intent): Intent? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
    } else {
      intent.getParcelableExtra(Intent.EXTRA_INTENT)
    }

  companion object {
    const val ACTION_INSTALL_RESULT = "expo.modules.t3apkupdater.INSTALL_RESULT"
  }
}
