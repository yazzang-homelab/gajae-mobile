package dev.gajae.gjcmobile.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import dev.gajae.gjcmobile.core.AppLanguage
import dev.gajae.gjcmobile.core.tr

/** Language switch: follow the system, 한국어, English or 简体中文. Each language is named in itself so it can be found from any of them. */
@Composable
fun LanguageMenu(model: AppModel) {
    var open by remember { mutableStateOf(false) }
    Box {
        TextButton(onClick = { open = true }) {
            Text(tr("언어", "Language", "语言") + " · " + model.language.nativeName, color = Palette.muted)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            val options = listOf<AppLanguage?>(null) + AppLanguage.entries
            options.forEach { choice ->
                DropdownMenuItem(
                    text = { Text(choice?.nativeName ?: tr("시스템 언어", "System language", "跟随系统")) },
                    trailingIcon = { if (choice == model.languageChoice) Icon(Icons.Filled.Check, contentDescription = tr("선택됨", "Selected", "已选择"), tint = Palette.gajaeRed) },
                    onClick = { open = false; model.chooseLanguage(choice) },
                )
            }
        }
    }
}

private val AppLanguage.nativeName: String
    get() = when (this) {
        AppLanguage.KOREAN -> "한국어"
        AppLanguage.ENGLISH -> "English"
        AppLanguage.CHINESE -> "简体中文"
    }
