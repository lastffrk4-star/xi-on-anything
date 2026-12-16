package com.rubymatrix.xionanything

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.Uri as AndroidUri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.Settings
import org.json.JSONObject
import java.io.File

// A game folder copied in from wherever the player keeps one: an SD card, a USB drive, the phone's
// own storage. Android lets an app read those only through its folder picker (the Storage Access
// Framework), and only through content URIs, so the folder is copied into the install's own folder
// (installs.rs), where the game reads it as files. installs.rs starts this (android_game.rs
// folder_copy) and reads how it goes from `status` (JSON); `cancel` appearing stops it. A file already
// whole in the install is not copied again, so picking the same folder again carries on.
class FolderCopy : Activity() {
  override fun onCreate(saved: Bundle?) {
    super.onCreate(saved)
    if (saved == null) {
      val pick = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      try {
        startActivityForResult(pick, PICK)
      } catch (e: Exception) {
        write(intent.getStringExtra(STATUS)!!, "failed", error = "This phone has no folder picker: ${e.message}")
        finish()
      }
    }
  }

  @Deprecated("startActivityForResult is the plain way for an activity of its own")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    val status = intent.getStringExtra(STATUS)!!
    val tree = data?.data
    if (requestCode != PICK || resultCode != RESULT_OK || tree == null) {
      write(status, "cancelled")
      finish()
      return
    }
    val dest = File(intent.getStringExtra(DEST)!!)
    val cancel = File(intent.getStringExtra(CANCEL)!!)
    val app = applicationContext
    write(status, "copying")
    InstallService.start(this, "Copying FINAL FANTASY XI", "Looking through the folder")
    Thread {
      try {
        copy(app, tree, dest, File(status), cancel)
      } catch (e: Throwable) {
        write(status, if (cancel.exists()) "cancelled" else "failed", error = e.message ?: e.toString())
      } finally {
        cancel.delete()
        InstallService.stop(app)
      }
    }.start()
    finish()
  }

  private class Doc(val id: String, val rel: String, val size: Long)

  companion object {
    private const val PICK = 7
    private const val DEST = "dest"
    private const val STATUS = "status"
    private const val CANCEL = "cancel"
    private const val DIR = DocumentsContract.Document.MIME_TYPE_DIR

    /** installs.rs: the picker, then the copy. */
    @JvmStatic
    fun pick(context: Context, dest: String, status: String, cancel: String) {
      val intent = Intent(context, FolderCopy::class.java)
        .putExtra(DEST, dest).putExtra(STATUS, status).putExtra(CANCEL, cancel)
      if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
    }

    /** Whether the app may read a game folder where it is on shared storage. */
    @JvmStatic
    fun hasAllFilesAccess(context: Context): Boolean =
      Build.VERSION.SDK_INT < 30 || Environment.isExternalStorageManager()

    /** Android's all-files-access settings page for this app. */
    @JvmStatic
    fun requestAllFilesAccess(context: Context) {
      if (hasAllFilesAccess(context)) return
      val intent = Intent(
        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
        AndroidUri.parse("package:${context.packageName}"),
      )
      if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      try {
        context.startActivity(intent)
      } catch (e: Exception) {
        val fallback = Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
        if (context !is Activity) fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(fallback)
      }
    }

    private var folder = ""

    private fun write(status: String, state: String, done: Long = 0, total: Long = 0, file: String = "", error: String = "") {
      val json = JSONObject().put("state", state).put("done", done).put("total", total).put("file", file).put("error", error).put("folder", folder)
      val f = File(status)
      val tmp = File("$status.tmp")
      tmp.writeText(json.toString())
      tmp.renameTo(f)
    }

    private fun copy(context: Context, tree: Uri, dest: File, status: File, cancel: File) {
      val resolver = context.contentResolver
      val root = DocumentsContract.getTreeDocumentId(tree)
      folder = resolver.query(DocumentsContract.buildDocumentUriUsingTree(tree, root), arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
        ?.use { if (it.moveToFirst()) it.getString(0) else null } ?: ""
      // every file under the folder, with its path in it
      val files = ArrayList<Doc>()
      val dirs = ArrayDeque<Pair<String, String>>()
      dirs.add(root to "")
      val columns = arrayOf(
        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE,
        DocumentsContract.Document.COLUMN_SIZE,
      )
      while (dirs.isNotEmpty()) {
        if (cancel.exists()) throw InterruptedException("Stopped.")
        val (id, rel) = dirs.removeFirst()
        resolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, id), columns, null, null, null)?.use { c ->
          while (c.moveToNext()) {
            val name = c.getString(1) ?: continue
            if (name.isEmpty() || name == "." || name == ".." || name.contains('/')) continue
            val path = if (rel.isEmpty()) name else "$rel/$name"
            if (c.getString(2) == DIR) dirs.add(c.getString(0) to path)
            else files.add(Doc(c.getString(0), path, if (c.isNull(3)) 0 else c.getLong(3)))
          }
        }
        write(status.path, "copying", file = "${files.size} files found")
      }
      if (files.none { it.rel.substringAfterLast('/').equals("FFXiMain.dll", ignoreCase = true) })
        throw IllegalStateException("That folder has no FFXiMain.dll in it: pick the FINAL FANTASY XI folder (or one holding it).")
      val total = files.sumOf { it.size }
      dest.mkdirs()
      val left = files.filter { File(dest, it.rel).length() != it.size || !File(dest, it.rel).isFile }.sumOf { it.size }
      val free = StatFs(dest.path).availableBytes
      if (left > free) throw IllegalStateException("Not enough room: the copy needs %.1f GB more and this phone has %.1f GB free.".format(left / 1e9, free / 1e9))

      var done = 0L
      var shown = 0L
      val buf = ByteArray(1 shl 20)
      for (doc in files) {
        val out = File(dest, doc.rel)
        if (out.isFile && out.length() == doc.size) {
          done += doc.size
          continue
        }
        out.parentFile?.mkdirs()
        val part = File(out.path + ".part")
        resolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, doc.id)).use { input ->
          if (input == null) throw IllegalStateException("${doc.rel} could not be read")
          part.outputStream().use { output ->
            while (true) {
              val n = input.read(buf)
              if (n < 0) break
              output.write(buf, 0, n)
              done += n
              val now = System.currentTimeMillis()
              if (now - shown > 700) {
                shown = now
                if (cancel.exists()) throw InterruptedException("Stopped.")
                write(status.path, "copying", done, total, doc.rel)
                InstallService.progress(context, "Copying FINAL FANTASY XI", doc.rel, if (total > 0) done.toFloat() / total else -1f)
              }
            }
          }
        }
        if (!part.renameTo(out)) throw IllegalStateException("${out.path} could not be written")
      }
      write(status.path, "done", total, total)
    }
  }
}
