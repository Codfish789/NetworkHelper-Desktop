; NetworkHelper Desktop NSIS installer lifecycle hooks (perMachine install mode).
; Automatically installs/upgrades the bundled networkhelper-service + networkhelper-core
; and cleanly uninstalls networkhelper-service on full removal while preserving
; service-manifest.json (and its authorized client SID) across in-place upgrades.

!macro NSIS_HOOK_POSTINSTALL
  IfFileExists "$INSTDIR\networkhelper-service.exe" nh_has_service_bin
    DetailPrint "Warning: Bundled networkhelper-service.exe not found in $INSTDIR; skipping SYSTEM service install."
    Goto nh_postinstall_skip
  nh_has_service_bin:
  IfFileExists "$INSTDIR\networkhelper-core.exe" nh_has_core_bin
    DetailPrint "Warning: Bundled networkhelper-core.exe not found in $INSTDIR; skipping SYSTEM service install."
    Goto nh_postinstall_skip
  nh_has_core_bin:
    DetailPrint "Installing and starting built-in NetworkHelper SYSTEM service into $PROGRAMFILES64\NetworkHelper\bin..."
    nsExec::ExecToStack '"$INSTDIR\networkhelper-service.exe" install --core-src "$INSTDIR\networkhelper-core.exe"'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      DetailPrint "ERROR: NetworkHelper SYSTEM service install failed (exit status=$0)."
      ${If} $1 != ""
        DetailPrint "  Output:  $1"
      ${EndIf}
      DetailPrint "  Command: '$INSTDIR\networkhelper-service.exe' install --core-src '$INSTDIR\networkhelper-core.exe'"
      DetailPrint "  Target:  $PROGRAMFILES64\NetworkHelper\bin"
      DetailPrint "  Possible causes: conflicting TUI scheduled task 'NetworkHelper-Core', open Services MMC lock, or security software blocking SCM registration."
    ${Else}
      ${If} $1 != ""
        DetailPrint "  $1"
      ${EndIf}
      IfFileExists "$PROGRAMFILES64\NetworkHelper\bin\networkhelper-service.exe" 0 nh_postinstall_verify_warn
        DetailPrint "Verified built-in NetworkHelper SYSTEM service binary at $PROGRAMFILES64\NetworkHelper\bin\networkhelper-service.exe."
        Goto nh_postinstall_skip
      nh_postinstall_verify_warn:
        DetailPrint "Warning: networkhelper-service.exe exited 0, but $PROGRAMFILES64\NetworkHelper\bin\networkhelper-service.exe was not found."
    ${EndIf}
  nh_postinstall_skip:
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Guard against NSIS upgrades ($UpdateMode = 1) so service-manifest.json and its preserved
  ; allowedClientSid are NOT deleted before NSIS_HOOK_POSTINSTALL performs the in-place upgrade.
  ${If} $UpdateMode <> 1
    ; Prefer the pinned SYSTEM service binary under 64-bit Program Files so uninstall succeeds
    ; even if files in $INSTDIR were modified, then fall back to the bundled binary in $INSTDIR.
    IfFileExists "$PROGRAMFILES64\NetworkHelper\bin\networkhelper-service.exe" 0 nh_preuninstall_fallback
      DetailPrint "Stopping and removing built-in NetworkHelper SYSTEM service..."
      nsExec::ExecToLog '"$PROGRAMFILES64\NetworkHelper\bin\networkhelper-service.exe" uninstall'
      Pop $0
      ${If} $0 != "0"
        DetailPrint "Warning: NetworkHelper SYSTEM service uninstall exited with status $0."
      ${EndIf}
      Goto nh_preuninstall_done
    nh_preuninstall_fallback:
    IfFileExists "$INSTDIR\networkhelper-service.exe" 0 nh_preuninstall_done
      DetailPrint "Stopping and removing built-in NetworkHelper SYSTEM service..."
      nsExec::ExecToLog '"$INSTDIR\networkhelper-service.exe" uninstall'
      Pop $0
      ${If} $0 != "0"
        DetailPrint "Warning: NetworkHelper SYSTEM service uninstall exited with status $0."
      ${EndIf}
    nh_preuninstall_done:
  ${Else}
    DetailPrint "Upgrade detected (UpdateMode=$UpdateMode); preserving NetworkHelper SYSTEM service manifest for post-install upgrade."
  ${EndIf}
!macroend
