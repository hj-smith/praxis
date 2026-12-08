; Keep both package names and updater caches. Only the NSIS folder defaults change.
!undef APP_FILENAME
!if "${APP_ID}" == "com.hjsmith.praxis.desktop"
  !define APP_FILENAME "PraxisDesktop"
!else
  !define APP_FILENAME "Praxis"

  !macro customInit
    ; Older thin clients used Programs\praxis, which is the same path on Windows.
    ; This registry key is the NSIS GUID derived from com.hjsmith.praxis.desktop.
    ReadRegStr $0 HKCU "Software\b6784a3d-218e-576b-bcf6-73e62ece7d00" InstallLocation
    ${If} $perUserInstallationFolder == ""
    ${AndIf} $INSTDIR == $0
      StrCpy $INSTDIR "$INSTDIR Standalone"
    ${EndIf}
  !macroend
!endif
