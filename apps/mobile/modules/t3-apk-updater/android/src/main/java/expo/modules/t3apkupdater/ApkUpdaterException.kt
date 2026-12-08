package expo.modules.t3apkupdater

import expo.modules.kotlin.exception.CodedException

internal class ApkUpdaterException(code: String, message: String, cause: Throwable? = null) :
  CodedException(code, message, cause) {
  companion object {
    const val DOWNLOAD = "ERR_APK_DOWNLOAD"
    const val INVALID = "ERR_APK_INVALID"
    const val INSTALL = "ERR_APK_INSTALL"
  }
}
