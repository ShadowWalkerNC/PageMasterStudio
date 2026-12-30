; Source-only NSIS hooks: no automatic app/model/network operation.
!macro NSIS_HOOK_PREFINISHPAGE
  !ifdef MUI_FINISHPAGE_RUN
    !undef MUI_FINISHPAGE_RUN
  !endif
!macroend
!macro NSIS_HOOK_POSTINSTALL
  SetShellVarContext current
  CreateDirectory "$SMPROGRAMS\PageMaster Studio"
  CreateShortCut "$SMPROGRAMS\PageMaster Studio\Set up optional offline voices.lnk" "$INSTDIR\kokoro-setup\Setup-Kokoro.cmd" "PageMasterStudio"
!macroend
!macro NSIS_HOOK_POSTUNINSTALL
  SetShellVarContext current
  Delete "$SMPROGRAMS\PageMaster Studio\Set up optional offline voices.lnk"
!macroend
