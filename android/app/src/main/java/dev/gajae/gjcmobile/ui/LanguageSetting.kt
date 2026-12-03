package dev.gajae.gjcmobile.ui

import android.content.Context
import android.content.res.Resources
import androidx.core.content.edit
import dev.gajae.gjcmobile.core.AppLanguage
import dev.gajae.gjcmobile.core.L10n

/** The user's language choice in the app's plain preferences; no stored choice follows the system language. */
object LanguageSetting {
    private const val PREFS = "gjcm_ui"
    private const val KEY = "language"

    /** The explicit choice, or null when the app follows the system language. */
    fun choice(context: Context): AppLanguage? = AppLanguage.of(prefs(context).getString(KEY, null))

    /** Sets [L10n.language] from the stored choice and the device's language. */
    fun apply(context: Context) {
        L10n.language = AppLanguage.resolve(prefs(context).getString(KEY, null), Resources.getSystem().configuration.locales[0].language)
    }

    fun save(context: Context, choice: AppLanguage?) {
        prefs(context).edit { if (choice == null) remove(KEY) else putString(KEY, choice.tag) }
        apply(context)
    }

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
