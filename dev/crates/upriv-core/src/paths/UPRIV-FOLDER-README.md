# Upriv data folder
# Carpeta de datos de Upriv
# Upriv 数据文件夹
# Upriv डेटा फ़ोल्डर

This folder holds an Upriv data folder: your vaults, Upriv's settings, and the backups Upriv keeps here.
Esta carpeta contiene una carpeta de datos de Upriv: sus bóvedas, la configuración de Upriv y las copias de seguridad que Upriv guarda aquí.
此文件夹包含一个 Upriv 数据文件夹：你的保险库、Upriv 的设置，以及 Upriv 保存在这里的备份。
इस फ़ोल्डर में एक Upriv डेटा फ़ोल्डर है: आपके वॉल्ट, Upriv की सेटिंग और वे बैकअप जो Upriv यहाँ रखता है।

`.upriv/` holds the vaults, Upriv's settings, and its logs. The vaults' files are encrypted there. Never edit, move, or delete anything inside it by hand: a vault can be lost for good.
`.upriv/` contiene las bóvedas, la configuración de Upriv y sus registros. Los archivos de las bóvedas están cifrados allí. Nunca edite, mueva ni elimine nada dentro a mano: una bóveda puede perderse para siempre.
`.upriv/` 包含保险库、Upriv 的设置及其日志。保险库的文件在其中是加密的。切勿手动编辑、移动或删除其中的任何内容：保险库可能会永久丢失。
`.upriv/` में वॉल्ट, Upriv की सेटिंग और उसके लॉग हैं। वहाँ वॉल्ट की फ़ाइलें एन्क्रिप्ट की हुई हैं। इसके अंदर कुछ भी हाथ से न बदलें, न हटाएँ और न मिटाएँ: कोई वॉल्ट हमेशा के लिए खो सकता है।

`upriv-backups/` holds the backups Upriv writes for the vaults of this data folder: encrypted zip files, one folder per vault. Upriv makes it with the first backup.
`upriv-backups/` contiene las copias de seguridad que Upriv escribe para las bóvedas de esta carpeta de datos: archivos zip cifrados, una carpeta por bóveda. Upriv la crea con la primera copia.
`upriv-backups/` 包含 Upriv 为此数据文件夹中的保险库写入的备份：加密的 zip 文件，每个保险库一个文件夹。Upriv 在第一次备份时创建它。
`upriv-backups/` में वे बैकअप हैं जो Upriv इस डेटा फ़ोल्डर के वॉल्ट के लिए लिखता है: एन्क्रिप्ट की हुई zip फ़ाइलें, हर वॉल्ट का एक फ़ोल्डर। Upriv इसे पहले बैकअप के साथ बनाता है।

`upriv-unlocked/` appears while a vault is unlocked into this folder, so other apps can reach its files. For a plain-text vault those files are plain text on the disk until it locks.
`upriv-unlocked/` aparece mientras una bóveda está desbloqueada en esta carpeta, para que otras aplicaciones lleguen a sus archivos. En una bóveda de texto plano esos archivos están en texto plano en el disco hasta que se bloquea.
当保险库解锁到此文件夹时会出现 `upriv-unlocked/`，以便其他应用访问其中的文件。对于纯文本保险库，这些文件在锁定之前以纯文本形式保存在磁盘上。
जब कोई वॉल्ट इस फ़ोल्डर में अनलॉक होता है, तब `upriv-unlocked/` दिखता है, ताकि दूसरे ऐप उसकी फ़ाइलों तक पहुँच सकें। प्लेन-टेक्स्ट वॉल्ट की वे फ़ाइलें लॉक होने तक डिस्क पर प्लेन टेक्स्ट में रहती हैं।

To move or copy this data folder, quit Upriv, move or copy this whole folder, then choose it in Upriv under ⋯ → Data folder.
Para mover o copiar esta carpeta de datos, cierre Upriv, mueva o copie esta carpeta entera y luego elíjala en Upriv en ⋯ → Carpeta de datos.
要移动或复制此数据文件夹，请先退出 Upriv，移动或复制整个文件夹，然后在 Upriv 的 ⋯ → 数据文件夹 中选择它。
इस डेटा फ़ोल्डर को ले जाने या कॉपी करने के लिए Upriv बंद करें, पूरा फ़ोल्डर ले जाएँ या कॉपी करें, फिर Upriv में ⋯ → डेटा फ़ोल्डर में उसे चुनें।

Deleting this folder deletes every vault in it and its backups here, with no way back.
Eliminar esta carpeta elimina todas las bóvedas que contiene y sus copias de seguridad de aquí, sin vuelta atrás.
删除此文件夹会删除其中的所有保险库及其在此处的备份，且无法恢复。
इस फ़ोल्डर को मिटाने से उसके सभी वॉल्ट और यहाँ रखे उनके बैकअप मिट जाते हैं, और उन्हें वापस नहीं लाया जा सकता।
