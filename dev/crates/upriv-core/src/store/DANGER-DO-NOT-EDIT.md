# Danger of permanent data loss

**Do not edit, delete, move, or rename anything in this folder.**
Use Upriv to access your files. A single change here can destroy a document or lock you out of the entire vault.

## Why the password alone isn't enough

Your password unlocks the encryption keys stored in the vault header and in each encrypted file. If all copies of those keys are lost or damaged, even the correct password cannot recover your files.

## What's inside

- **`header/`** holds two copies of the vault header, including the protected keys.
- **`index/`** holds two encrypted copies of the file and folder index.
- **`data/`** contains one encrypted file per document.
- **`positions.json`** is updated when you lock the vault. Upriv uses it to locate the parts of encrypted files to overwrite when you delete a vault or backup with **Overwrite the keys** selected.

Upriv manages these files automatically. **Never replace a header or index by hand.**
