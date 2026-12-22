# Changelog

One section per published version, newest first. Each section is also the text of that version's GitHub Release. How versions are numbered: [`docs/gitflow/README.md`](docs/gitflow/README.md#versioning).

## 0.1.0-beta.1

The first public version of Upriv: encrypted vaults for Linux, Windows, and Android.

> [!WARNING]
> **This is a beta.** The vault format may change before 1.0.0, and a later version may not open vaults made by this one. Keep another copy of anything you cannot lose. Before you update, export each vault as a portable `.7z`: the encrypted `.zip` and the backups stay in the format of the version that wrote them.

### Which file to download

| System | File |
|--------|------|
| Ubuntu, Debian | `Upriv-0.1.0-beta.1-linux-amd64.deb` |
| Other Linux, or with no install | `Upriv-0.1.0-beta.1-linux-x86_64.AppImage` |
| Windows | `Upriv-0.1.0-beta.1-setup-x64.exe` |
| Windows, with no install | `Upriv-0.1.0-beta.1-portable-x64.exe` |
| Android | `Upriv-0.1.0-beta.1-android.apk` |

The computer files are for 64-bit x86 processors. The oldest systems they can run on are Windows 10, Ubuntu 20.04, and Debian 10 (glibc 2.28). The APK needs Android 7 or later.

The AppImage and the portable `.exe` keep your vaults in a folder beside the file, so both can run from the same external drive.

### What it does

- **Encrypted vaults:** what your files hold and what they are called are encrypted on disk (XChaCha20-Poly1305 and AES-SIV). The password goes through Argon2id, which makes each guess slow and costly. The same vault opens on Linux, Windows, and Android. No account and no server.
- **File manager inside Upriv:** read and edit text, and view PDFs, images, audio, and video, with no decrypted copy on the disk.
- **Unlocked folder (Linux and Windows, optional):** an open vault's files show up in a virtual folder that other apps can use.
- **Backups:** when a vault closes after a change, Upriv writes a copy of it, still encrypted, and keeps the latest one. The vault's settings can keep more. The copy goes beside your vaults unless you choose another folder or drive.
- **Import and export:** bring in files, folders, `.zip`, and `.7z`. Take a vault out as an encrypted `.zip`, a portable `.7z` that 7-Zip opens, or, on a computer, a plain-text `.zip` with no encryption.
- **Languages:** English, Portuguese (Brazil), and Spanish.

### Known limits

- **A forgotten password** cannot be recovered, by you or by us.
- **A vault's own name** is not encrypted, so pick one that gives nothing away.
- **Windows** may warn about an unknown publisher on the first run, because the files are not signed.
- **Ubuntu 23.10 and later:** install the `.deb`. The AppImage works there, but without Chromium's sandbox.
- **Unlocked folder:** encrypted vaults need `fuse3` on Linux and WinFsp on Windows for it. Upriv asks before it installs either, and the file manager inside Upriv works without them.
- **Android** opens encrypted vaults only in the file manager inside Upriv. Android also asks you to allow installs from the app you open the APK with.
- There is no macOS or iOS version yet.

Found a problem? [Open an issue](https://github.com/vinifen/upriv/issues). If it could expose vault contents or passwords, write in private instead: [SECURITY.md](https://github.com/vinifen/upriv/blob/main/SECURITY.md).
