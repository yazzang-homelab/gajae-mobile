package dev.gajae.gjcmobile.core

/** The languages the app's own text comes in. Agent output and host text are shown as they arrive. */
enum class AppLanguage(val tag: String) {
    KOREAN("ko"),
    ENGLISH("en"),
    /** Simplified Chinese; every Chinese system language picks it. */
    CHINESE("zh");

    companion object {
        fun of(tag: String?): AppLanguage? = entries.firstOrNull { it.tag == tag }

        /**
         * The language a stored choice resolves to: an explicit choice wins; without one ("follow the system"), a Korean
         * system language picks Korean, a Chinese one picks Chinese and every other system language picks English.
         */
        fun resolve(stored: String?, systemLanguage: String): AppLanguage =
            of(stored) ?: when (systemLanguage.lowercase()) {
                "ko" -> KOREAN
                "zh" -> CHINESE
                else -> ENGLISH
            }
    }
}

/** The language every [tr] call answers in. The app sets it at start and when the user picks another language. */
object L10n {
    @Volatile
    var language: AppLanguage = AppLanguage.KOREAN
}

/** The app's text in the current [L10n.language]: each call site carries every language, so none can miss a string. */
fun tr(ko: String, en: String, zh: String): String = when (L10n.language) {
    AppLanguage.KOREAN -> ko
    AppLanguage.ENGLISH -> en
    AppLanguage.CHINESE -> zh
}

/** An English count with the noun in the right number ("1 session", "2 sessions"); Korean and Chinese need none. */
fun enCount(n: Int, one: String, many: String): String = "$n ${if (n == 1) one else many}"
