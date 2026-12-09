package expo.modules.t3apkupdater

import android.content.Context
import android.content.pm.PackageInfo
import android.os.Build
import java.io.File
import java.io.IOException
import java.net.URL
import javax.net.ssl.HttpsURLConnection

internal object ApkDownloader {
  private const val DIRECTORY = "apk-updates"
  private val FILE_NAME = Regex("^[A-Za-z0-9._-]+\\.apk$")

  fun download(context: Context, url: String, fileName: String): String {
    if (!FILE_NAME.matches(fileName)) {
      throw ApkUpdaterException(ApkUpdaterException.DOWNLOAD, "Invalid APK file name: $fileName")
    }
    val directory = File(context.cacheDir, DIRECTORY)
    directory.listFiles()?.forEach { it.deleteRecursively() }
    val target = File(directory, fileName)
    val temporary = File(directory, "$fileName.part")
    try {
      if (!directory.isDirectory && !directory.mkdirs()) throw IOException("Cannot create ${directory.path}")
      fetch(url, temporary)
      if (!temporary.renameTo(target)) throw IOException("Cannot move the download to ${target.path}")
    } catch (e: IOException) {
      throw ApkUpdaterException(ApkUpdaterException.DOWNLOAD, "APK download failed: ${e.message}", e)
    } finally {
      temporary.delete()
    }
    verify(context, target)
    return target.absolutePath
  }

  // HttpURLConnection follows same-protocol redirects across hosts (GitHub's asset CDN)
  // but never an https -> http downgrade, which surfaces here as a 3xx status.
  private fun fetch(url: String, into: File) {
    val connection = URL(url).openConnection() as? HttpsURLConnection
      ?: throw IOException("Not an HTTPS URL: $url")
    connection.instanceFollowRedirects = true
    connection.connectTimeout = 15_000
    connection.readTimeout = 30_000
    try {
      val status = connection.responseCode
      if (status !in 200..299) {
        throw ApkUpdaterException(ApkUpdaterException.DOWNLOAD, "APK download failed: HTTP $status")
      }
      connection.inputStream.use { input -> into.outputStream().use { input.copyTo(it) } }
    } finally {
      connection.disconnect()
    }
  }

  @Suppress("DEPRECATION")
  private fun verify(context: Context, apk: File) {
    val packageManager = context.packageManager
    val archive = packageManager.getPackageArchiveInfo(apk.path, 0)
    val installed = packageManager.getPackageInfo(context.packageName, 0)
    val problem = when {
      archive == null -> "The download is not a readable APK"
      archive.packageName != context.packageName ->
        "The APK is for ${archive.packageName}, not ${context.packageName}"
      versionCode(archive) <= versionCode(installed) ->
        "The APK version code ${versionCode(archive)} is not newer than ${versionCode(installed)}"
      else -> null
    }
    if (problem != null) {
      apk.delete()
      throw ApkUpdaterException(ApkUpdaterException.INVALID, problem)
    }
  }

  @Suppress("DEPRECATION")
  private fun versionCode(info: PackageInfo): Long =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()
}
