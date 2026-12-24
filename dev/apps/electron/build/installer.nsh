; What the uninstaller deletes, also when an update runs it: the files of the
; program, by name or kind. electron-builder's own step deletes the whole
; install folder, with a data folder, a backup folder, or anything else a
; person keeps in it.

!macro customRemoveFiles
  ; The program first: while it cannot go, it is still running, and nothing
  ; else is touched.
  ClearErrors
  Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${if} ${Errors}
    Abort `Can't delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}".`
  ${endif}

  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\resources"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\icudtl.dat"
  Delete "$INSTDIR\snapshot_blob.bin"
  Delete "$INSTDIR\v8_context_snapshot.bin"
  Delete "$INSTDIR\vk_swiftshader_icd.json"
  Delete "$INSTDIR\LICENSE.electron.txt"
  Delete "$INSTDIR\LICENSES.chromium.html"
  Delete "$INSTDIR\uninstallerIcon.ico"
  Delete "$INSTDIR\${UNINSTALL_FILENAME}"

  ; Out of the install folder, so it can go. It goes only when it is empty.
  SetOutPath $TEMP
  RMDir "$INSTDIR"
!macroend
