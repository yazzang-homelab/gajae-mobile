package dev.gajae.gjcmobile.ui

import android.app.Application
import android.content.res.Configuration

/** Sets the app language before any activity, widget update or background worker builds text. */
class GjcApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        LanguageSetting.apply(this)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        LanguageSetting.apply(this) // the device language changed; matters while the app follows the system
    }
}
