package io.github.twocoolchampion.activitylogger

import com.lemonappdev.konsist.api.Konsist
import com.lemonappdev.konsist.api.declaration.KoFileDeclaration
import com.lemonappdev.konsist.api.verify.assertFalse
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.jetbrains.kotlin.lexer.KotlinLexer
import org.jetbrains.kotlin.lexer.KtTokens
import org.junit.Assert.assertEquals
import org.junit.Test
import org.w3c.dom.Element

class ArchitectureGuardrailTest {
    @Test
    fun installedComponentsKeepTheirFullyQualifiedNames() {
        val frozenComponents =
            setOf(WIDGET_RECEIVER, "$APP_PACKAGE.CloudSyncWorker", "$APP_PACKAGE.DriveBackupWorker")
        val declarations = production.classes(includeNested = false, includeLocal = false)
        for (name in frozenComponents) {
            assertEquals(name, 1, declarations.count { it.fullyQualifiedName == name })
        }
    }

    @Test
    fun manifestRegistersTheFrozenWidgetReceiver() {
        val manifest = File(Konsist.projectRootPath, "app/src/main/AndroidManifest.xml")
        val parser = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        val receivers = parser.newDocumentBuilder().parse(manifest).getElementsByTagName("receiver")
        val names =
            (0 until receivers.length).map {
                val name = (receivers.item(it) as Element).getAttributeNS(ANDROID_NAMESPACE, "name")
                if (name.startsWith(".")) APP_PACKAGE + name else name
            }
        assertEquals(WIDGET_RECEIVER, 1, names.count { it == WIDGET_RECEIVER })
    }

    @Test
    fun renderingFilesDoNotImportSqliteOrContentValues() {
        guardedFiles(
                "VoiceScreen",
                "BackupScreen",
                "NoteEditorPanel",
                "NativeNoteField",
                "NoteFormatting",
                includeRichText = true,
            )
            .assertFalse(strict = true) { file ->
                file.imports.any {
                    it.name.isInPackage("android.database.sqlite") ||
                        it.name == "android.content.ContentValues" ||
                        (it.name == "android.content" && it.isWildcard)
                }
            }
    }

    @Test
    fun domainAndFormatHelpersDoNotImportSqliteOrWorkManager() {
        guardedFiles(
                "NoteEditor",
                "NoteAutosave",
                "NoteFormatting",
                "BackupLog",
                includeRichText = true,
            )
            .assertFalse(strict = true) { file ->
                file.imports.any {
                    it.name.isInPackage("android.database.sqlite") ||
                        it.name.isInPackage("androidx.work")
                }
            }
    }

    @Test
    fun productionDoesNotUseGlobalScope() {
        production.files.assertFalse(strict = true) { it.text.usesIdentifier("GlobalScope") }
    }

    @Test
    fun uiEntryPointsDoNotUseRunBlocking() {
        guardedFiles("MainActivity", "VoiceScreen", "BackupScreen", "NoteEditorPanel").assertFalse(
            strict = true
        ) {
            it.text.usesIdentifier("runBlocking")
        }
    }

    private fun guardedFiles(
        vararg names: String,
        includeRichText: Boolean = false,
    ): List<KoFileDeclaration> {
        val required = names.toSet()
        // NoteFormatting is the current implementation. Include RichTextDocument if it is
        // introduced.
        val files =
            production.files.filter {
                it.name in required || (includeRichText && it.name == "RichTextDocument")
            }
        assertEquals(
            "Missing required source files",
            emptySet<String>(),
            required - files.map { it.name }.toSet(),
        )
        return files
    }

    // Identifiers in qualified references and alias imports are tokens too. Comments and strings
    // are ignored.
    private fun String.usesIdentifier(name: String): Boolean {
        val lexer = KotlinLexer()
        lexer.start(this)
        while (lexer.tokenType != null) {
            if (
                lexer.tokenType == KtTokens.IDENTIFIER &&
                    lexer.tokenText.removeSurrounding("`") == name
            ) {
                return true
            }
            lexer.advance()
        }
        return false
    }

    private fun String.isInPackage(packageName: String) =
        this == packageName || startsWith("$packageName.")

    private companion object {
        const val APP_PACKAGE = "io.github.twocoolchampion.activitylogger"
        const val WIDGET_RECEIVER = "$APP_PACKAGE.RecordVoiceWidgetReceiver"
        const val ANDROID_NAMESPACE = "http://schemas.android.com/apk/res/android"
        val production by lazy { Konsist.scopeFromProduction(moduleName = "app") }
    }
}
