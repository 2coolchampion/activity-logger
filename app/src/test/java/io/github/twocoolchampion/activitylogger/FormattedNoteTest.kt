package io.github.twocoolchampion.activitylogger

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class FormattedNoteTest {
    private val field = NativeNoteField(RuntimeEnvironment.getApplication())

    @Test
    fun `selected text supports overlapping styles and round trips without touching the words`() {
        field.bindDocument("one two", "")
        field.setSelection(0, 3)
        field.applyStyle(NoteStyle.BOLD)
        field.setSelection(1, 5)
        field.applyStyle(NoteStyle.ITALIC)
        assertEquals("one two", field.text.toString())
        val formats = field.formatJson
        val reopened = NativeNoteField(RuntimeEnvironment.getApplication())
        reopened.bindDocument("one two", formats)
        reopened.setSelection(1, 3)
        assertEquals(setOf(NoteStyle.BOLD, NoteStyle.ITALIC), reopened.activeStyles())
        reopened.applyStyle(NoteStyle.BOLD)
        assertEquals(setOf(NoteStyle.ITALIC), reopened.activeStyles())
        reopened.setSelection(0, 1)
        assertEquals(setOf(NoteStyle.BOLD), reopened.activeStyles())
    }

    @Test
    fun `formatting a paragraph applies headings to whole lines and Normal keeps emphasis`() {
        field.bindDocument("first\nsecond", "")
        field.setSelection(0, 2)
        field.applyStyle(NoteStyle.BOLD)
        field.setSelection(2)
        field.applyStyle(NoteStyle.H1)
        field.setSelection(0, 5)
        assertEquals(setOf(NoteStyle.H1), field.activeStyles())
        field.setSelection(6, 12)
        assertEquals(emptySet<NoteStyle>(), field.activeStyles())
        field.applyStyle(NoteStyle.H2)
        field.setSelection(0, 5)
        field.applyStyle(null)
        field.setSelection(0, 2)
        assertEquals(setOf(NoteStyle.BOLD), field.activeStyles())
        field.setSelection(6, 12)
        assertEquals(setOf(NoteStyle.H2), field.activeStyles())
    }

    @Test
    fun `typing at the start of a paragraph uses that paragraph heading`() {
        field.bindDocument("Title\nbody", """[["h1",0,6],["h2",6,10]]""")
        field.setSelection(6)
        assertEquals(setOf(NoteStyle.H2), field.activeStyles())
        field.text.insert(6, "A ")
        field.setSelection(6, 12)
        assertEquals(setOf(NoteStyle.H2), field.activeStyles())
        field.applyStyle(null)
        field.setSelection(6)
        field.text.insert(6, "B ")
        field.setSelection(6, 14)
        assertEquals(emptySet<NoteStyle>(), field.activeStyles())
    }

    @Test
    fun `IME replacing an entire composing word leaves its existing emphasis intact`() {
        field.bindDocument("hel", """[["b",0,1],["i",2,3]]""")
        field.text.replace(0, 3, "hell")
        field.setSelection(0, 1)
        assertEquals(setOf(NoteStyle.BOLD), field.activeStyles())
        field.setSelection(1, 2)
        assertEquals(emptySet<NoteStyle>(), field.activeStyles())
        field.setSelection(2, 4)
        assertEquals(setOf(NoteStyle.ITALIC), field.activeStyles())
    }

    @Test
    fun `typing with a caret style records the native range and survives reopening`() {
        field.bindDocument("aa", "")
        field.setSelection(1)
        field.applyStyle(NoteStyle.UNDERLINE)
        field.applyStyle(NoteStyle.STRIKE)
        val offsets = mutableListOf<Pair<Int?, Int?>>()
        field.onDocumentChange = { _, _, start, removed -> offsets += start to removed }
        field.text.insert(1, "a")
        field.setSelection(1, 2)
        assertEquals(setOf(NoteStyle.UNDERLINE, NoteStyle.STRIKE), field.activeStyles())
        assertEquals(listOf(1 to 0), offsets)
        val reopened = NativeNoteField(RuntimeEnvironment.getApplication())
        reopened.bindDocument(field.text.toString(), field.formatJson)
        reopened.setSelection(1, 2)
        assertEquals(field.activeStyles(), reopened.activeStyles())
        assertThrows(IllegalArgumentException::class.java) {
            NoteFormatting.validate(reopened.formatJson, "")
        }
    }

    @Test
    fun `oversized paste keeps the selected words and allows subsequent typing`() {
        field.bindDocument("kept", "")
        var rejected = false
        field.onLimitReached = { rejected = true }
        field.text.replace(0, 4, "😀".repeat(MAX_NOTE_UTF8_BYTES / 4 + 1))
        assertEquals(true, rejected)
        assertEquals("kept", field.text.toString())
        field.text.append("!")
        assertEquals("kept!", field.text.toString())
    }
}
