# Upriv vault settings
# Configuración de la bóveda de Upriv
# Upriv 保险库设置
# Upriv वॉल्ट सेटिंग

Upriv reads this folder when this export is imported into a new vault. It is not one of the vault's files, and the new vault does not keep it.
Upriv lee esta carpeta al importar esta exportación en una bóveda nueva. No es un archivo de la bóveda, y la bóveda nueva no la conserva.
将此导出文件导入新保险库时，Upriv 会读取此文件夹。它不是保险库中的文件，新保险库也不会保留它。
इस एक्सपोर्ट को नए वॉल्ट में इम्पोर्ट करते समय Upriv यह फ़ोल्डर पढ़ता है। यह वॉल्ट की फ़ाइल नहीं है, और नया वॉल्ट इसे नहीं रखता।

The vault's own files are in the folder beside this one.
Los archivos de la bóveda están en la carpeta junto a esta.
保险库自身的文件位于此文件夹旁边的文件夹中。
वॉल्ट की अपनी फ़ाइलें इस फ़ोल्डर के बगल वाले फ़ोल्डर में हैं।

`config.toml` holds the vault's settings, when the export included them.
`config.toml` contiene la configuración de la bóveda, si la exportación la incluyó.
如果导出时包含了保险库设置，它们保存在 `config.toml` 中。
अगर एक्सपोर्ट में वॉल्ट की सेटिंग शामिल थीं, तो वे `config.toml` में हैं।

`export.json` names the unlock effort the vault opened with, when the export included its settings. The new vault starts with it.
`export.json` indica el esfuerzo de desbloqueo con el que se abría la bóveda, si la exportación incluyó su configuración. La bóveda nueva empieza con él.
如果导出时包含了保险库设置，`export.json` 记录保险库的解锁强度。新保险库以此为初始值。
अगर एक्सपोर्ट में वॉल्ट की सेटिंग शामिल थीं, तो `export.json` बताती है कि वॉल्ट किस अनलॉक प्रयास से खुलता था। नया वॉल्ट उसी से शुरू होता है।

`.upriv-workspace.json` holds the file manager workspace, when the export included it: open tabs, expanded folders, and view choices.
`.upriv-workspace.json` contiene el espacio de trabajo del gestor de archivos, si la exportación lo incluyó: pestañas abiertas, carpetas expandidas y opciones de vista.
如果导出时包含了文件管理器工作区，它保存在 `.upriv-workspace.json` 中：打开的标签页、展开的文件夹和视图选项。
अगर एक्सपोर्ट में फ़ाइल मैनेजर का वर्कस्पेस शामिल था, तो वह `.upriv-workspace.json` में है: खुले टैब, खुले फ़ोल्डर और व्यू के विकल्प।

Importing works without any of these files. Do not edit them by hand.
La importación funciona sin ninguno de estos archivos. No los edite a mano.
缺少这些文件也可以导入。请勿手动编辑它们。
इन फ़ाइलों के बिना भी इम्पोर्ट काम करता है। इन्हें हाथ से न बदलें।
