; PageMaster Studio Windows x64. Interactive fresh installation only.
Unicode true
RequestExecutionLevel user
SetCompressor /SOLID zlib
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"
!ifndef REVIEWED_PAYLOAD
 !error "Real installer held pending independent complete license/notice, exact legacy AppId and payload approval"
!endif
!define LEGACY_INNO_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PageMaster.Studio.V1.Private.R53.x64_is1"
!ifndef PAYLOAD_ROOT
 !error "Reviewed fixed payload required"
!endif
!ifndef OUTPUT_FILE
 !error "Output path required"
!endif
!ifndef BRAND_ICON
 !error "Reviewed approved icon required"
!endif
!define ID "com.pagemaster.studio"
!define NSIS_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PageMasterStudio-NSIS-com.pagemaster.studio"
!define TAURI_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\com.pagemaster.studio"
!define WV2 "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define MUI_ICON "${BRAND_ICON}"
!define MUI_UNICON "${BRAND_ICON}"
!define MUI_ABORTWARNING
Name "PageMaster Studio"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\PageMasterStudio"
VIProductVersion "0.1.3.0"
VIAddVersionKey "ProductName" "PageMaster Studio"
VIAddVersionKey "FileDescription" "PageMaster Studio 0.1.3 Setup for Windows x64 (unsigned)"
VIAddVersionKey "ProductVersion" "0.1.3"
VIAddVersionKey "FileVersion" "0.1.3"
VIAddVersionKey "LegalCopyright" "PageMaster contributors"
Var CheckPath
Var PlainOK
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${PAYLOAD_ROOT}\LICENSE-MIT"
!insertmacro MUI_PAGE_LICENSE "${PAYLOAD_ROOT}\LICENSE-APACHE"
!insertmacro MUI_PAGE_LICENSE "${PAYLOAD_ROOT}\UNSIGNED-NOTICE.txt"
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

!macro PlainPath Prefix
Function ${Prefix}CheckPlainPath
 StrCpy $PlainOK "0"
 ; NSIS GetFullPathName can fail for a fresh destination.
 ; Resolve lexically, then verify the fixed drive and every existing ancestor.
 StrCpy $0 "$CheckPath"
 System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r1, p 0)i.r2'
 IntCmp $2 0 done done +1
 IntCmp $2 ${NSIS_MAX_STRLEN} done +1 done
 StrCmp $1 "$CheckPath" 0 done
 ${GetRoot} "$0" $1
 StrLen $2 $1
 StrCmp $2 "2" 0 done
 StrCpy $1 "$1\"
 System::Call 'kernel32::GetDriveTypeW(w r1)i.r2'
 StrCmp $2 "3" 0 done
 loop:
 StrLen $2 $0
 StrCmp $2 "2" 0 +2
  StrCpy $0 "$0\"
 System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
 Pop $3
 StrCmp $1 "-1" 0 existing
 StrCmp $3 "2" parent
 StrCmp $3 "3" parent done
 existing:
 IntOp $2 $1 & 0x400
 StrCmp $2 "0" 0 done
 IntOp $2 $1 & 0x10
 StrCmp $2 "0" done
 parent:
 StrLen $2 $0
 StrCmp $2 "3" success
 ${GetParent} "$0" $1
 StrCmp $1 "" done
 StrCmp $1 $0 done
 StrCpy $0 $1
 Goto loop
 success:
 StrCpy $PlainOK "1"
 done:
FunctionEnd
!macroend
!insertmacro PlainPath ""
!insertmacro PlainPath "un."

!macro AssertNoKey Hive Key
 ReadRegStr $0 ${Hive} "${Key}" "DisplayName"
 StrCmp $0 "" +2
  Goto blocked
 ReadRegStr $0 ${Hive} "${Key}" "UninstallString"
 StrCmp $0 "" +2
  Goto blocked
 ReadRegStr $0 ${Hive} "${Key}" "InstallLocation"
 StrCmp $0 "" +2
  Goto blocked
!macroend
!macro CheckKeys
 !insertmacro AssertNoKey HKCU "${LEGACY_INNO_KEY}"
 !insertmacro AssertNoKey HKLM "${LEGACY_INNO_KEY}"
 !insertmacro AssertNoKey HKCU "${TAURI_KEY}"
 !insertmacro AssertNoKey HKLM "${TAURI_KEY}"
 !insertmacro AssertNoKey HKCU "${NSIS_KEY}"
 !insertmacro AssertNoKey HKLM "${NSIS_KEY}"
!macroend
Function CheckFresh
 SetRegView 64
 !insertmacro CheckKeys
 SetRegView 32
 !insertmacro CheckKeys
 SetRegView 64
 StrCpy $CheckPath "$INSTDIR"
 Call CheckPlainPath
 StrCmp $PlainOK "1" 0 blocked
 StrCpy $0 "$INSTDIR"
 System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
 Pop $3
 StrCmp $1 "-1" 0 blocked
 StrCmp $3 "2" +2
 StrCmp $3 "3" 0 blocked
 StrCpy $0 "$LOCALAPPDATA\PageMaster Studio"
 System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
 Pop $3
 StrCmp $1 "-1" 0 blocked
 StrCmp $3 "2" +2
 StrCmp $3 "3" 0 blocked
 StrCpy $0 "$LOCALAPPDATA\Programs\PageMaster Studio"
 System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
 Pop $3
 StrCmp $1 "-1" 0 blocked
 StrCmp $3 "2" +2
 StrCmp $3 "3" 0 blocked
 StrCpy $CheckPath "$SMPROGRAMS"
 Call CheckPlainPath
 StrCmp $PlainOK "1" 0 blocked
 StrCpy $0 "$SMPROGRAMS\PageMaster Studio"
 System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
 Pop $3
 StrCmp $1 "-1" 0 blocked
 StrCmp $3 "2" +2
 StrCmp $3 "3" 0 blocked
 StrCpy $0 "$LOCALAPPDATA\Programs\PageMaster Studio V1 Private R5-3"
 System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
 Pop $3
 StrCmp $1 "-1" 0 blocked
 StrCmp $3 "2" +2
 StrCmp $3 "3" 0 blocked
 IfFileExists "$SMPROGRAMS\PageMaster Studio V1 (Private R5.3).lnk" blocked
 IfFileExists "$DESKTOP\PageMaster Studio V1 (Private R5.3).lnk" blocked
 IfFileExists "$DESKTOP\PageMaster Studio.lnk" blocked
 Return
 blocked:
 MessageBox MB_OK|MB_ICONSTOP "Existing installation or uncertain location found. No overwrite or downgrade. Preserve books and use reviewed migration."
 Abort
FunctionEnd
Function CheckWebView
 SetRegView 32
 ReadRegStr $0 HKLM "${WV2}" "pv"
 StrCmp $0 "" user
 ${VersionCompare} "$0" "0.0.0.0" $1
 StrCmp $1 "1" present
 user:
 ReadRegStr $0 HKCU "${WV2}" "pv"
 StrCmp $0 "" user64
 ${VersionCompare} "$0" "0.0.0.0" $1
 StrCmp $1 "1" present
 user64:
 SetRegView 64
 ReadRegStr $0 HKCU "${WV2}" "pv"
 StrCmp $0 "" absent
 ${VersionCompare} "$0" "0.0.0.0" $1
 StrCmp $1 "1" present
 absent:
 MessageBox MB_OK|MB_ICONSTOP "Microsoft Edge WebView2 Evergreen Runtime is required. Obtain it from Microsoft. Setup does not download or change it."
 Abort
 present:
 SetRegView 64
FunctionEnd
Function .onInit
 IfSilent refuse
 ${IfNot} ${RunningX64}
  MessageBox MB_OK|MB_ICONSTOP "64-bit Windows required."
  Abort
 ${EndIf}
 SetShellVarContext current
 StrCpy $INSTDIR "$LOCALAPPDATA\Programs\PageMasterStudio"
 Call CheckFresh
 Call CheckWebView
 Return
 refuse:
 MessageBox MB_OK "Run the interactive installer to review setup options." /SD IDOK
 Abort
FunctionEnd
Section "PageMaster Studio (reader, builder, CLI)" SEC_CORE
 SectionIn RO
 Call CheckFresh
 Call CheckWebView
 SetOverwrite off
 ClearErrors
 SetOutPath "$INSTDIR"
 File "${PAYLOAD_ROOT}\PageMasterStudio.exe"
 File "${PAYLOAD_ROOT}\PageMasterStudio.ico"
 File "${PAYLOAD_ROOT}\pagemaster-cli.exe"
 File "${PAYLOAD_ROOT}\LICENSE-MIT"
 File "${PAYLOAD_ROOT}\LICENSE-APACHE"
 File "${PAYLOAD_ROOT}\README.md"
 File "${PAYLOAD_ROOT}\CHANGELOG.md"
 File "${PAYLOAD_ROOT}\THIRD_PARTY_NOTICES.md"
 File "${PAYLOAD_ROOT}\THIRD_PARTY_LICENSE_TEXTS.zip"
 File "${PAYLOAD_ROOT}\MPL-SOURCE-ACCESS.md"
 File "${PAYLOAD_ROOT}\MPL-SOURCES.zip"
 File "${PAYLOAD_ROOT}\UNSIGNED-NOTICE.txt"
 File "${PAYLOAD_ROOT}\RELEASE-MANIFEST.json"
 SetOutPath "$INSTDIR\kokoro-setup"
 File "${PAYLOAD_ROOT}\kokoro-setup\Setup-Kokoro.cmd"
 File "${PAYLOAD_ROOT}\kokoro-setup\Setup-Kokoro.ps1"
 File "${PAYLOAD_ROOT}\kokoro-setup\kokoro-pins.json"
 File "${PAYLOAD_ROOT}\kokoro-setup\kokoro_synth.py"
 File "${PAYLOAD_ROOT}\kokoro-setup\kokoro_worker.py"
 File "${PAYLOAD_ROOT}\kokoro-setup\THIRD-PARTY-NOTICES.md"
 File "${PAYLOAD_ROOT}\kokoro-setup\README.md"
 IfErrors failure
 SetOutPath "$INSTDIR"
 WriteUninstaller "$INSTDIR\Uninstall.exe"
 IfErrors failure
 CreateDirectory "$SMPROGRAMS\PageMaster Studio"
 CreateShortCut "$SMPROGRAMS\PageMaster Studio\PageMaster Studio.lnk" "$INSTDIR\PageMasterStudio.exe" "" "$INSTDIR\PageMasterStudio.ico" 0
 CreateShortCut "$SMPROGRAMS\PageMaster Studio\Uninstall PageMaster Studio.lnk" "$INSTDIR\Uninstall.exe"
 IfErrors failure
 SetRegView 64
 WriteRegStr HKCU "${NSIS_KEY}" "ProductId" "${ID}"
 WriteRegStr HKCU "${NSIS_KEY}" "DisplayName" "PageMaster Studio"
 WriteRegStr HKCU "${NSIS_KEY}" "DisplayVersion" "0.1.3"
 WriteRegStr HKCU "${NSIS_KEY}" "DisplayIcon" '$\"$INSTDIR\PageMasterStudio.ico$\",0'
 WriteRegStr HKCU "${NSIS_KEY}" "InstallLocation" "$INSTDIR"
 WriteRegStr HKCU "${NSIS_KEY}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
 WriteRegDWORD HKCU "${NSIS_KEY}" "NoModify" 1
 WriteRegDWORD HKCU "${NSIS_KEY}" "NoRepair" 1
 IfErrors failure
 Goto done
 failure:
 MessageBox MB_OK|MB_ICONSTOP "Installation incomplete. Preserve program folder and seek review. Existing books and profiles were not touched."
 Abort
 done:
SectionEnd
Section /o "Desktop shortcut" SEC_DESKTOP
 IfFileExists "$DESKTOP\PageMaster Studio.lnk" done
 StrCpy $CheckPath "$DESKTOP"
 Call CheckPlainPath
 StrCmp $PlainOK "1" 0 done
 SetOutPath "$INSTDIR"
 ClearErrors
 CreateShortCut "$DESKTOP\PageMaster Studio.lnk" "$INSTDIR\PageMasterStudio.exe" "" "$INSTDIR\PageMasterStudio.ico" 0
 IfErrors done
 WriteRegDWORD HKCU "${NSIS_KEY}" "DesktopShortcut" 1
 done:
SectionEnd
Section /o "Optional offline voice setup shortcut (does not run setup)" SEC_VOICE
 SetOutPath "$INSTDIR\kokoro-setup"
 ClearErrors
 CreateShortCut "$SMPROGRAMS\PageMaster Studio\Set up optional offline voices.lnk" "$INSTDIR\kokoro-setup\Setup-Kokoro.cmd" "PageMasterStudio"
 IfErrors done
 WriteRegDWORD HKCU "${NSIS_KEY}" "VoiceShortcut" 1
 done:
SectionEnd

Function un.onInit
 SetShellVarContext current
 SetRegView 64
 StrCmp "$INSTDIR" "$LOCALAPPDATA\Programs\PageMasterStudio" 0 refuse
 ReadRegStr $0 HKCU "${NSIS_KEY}" "InstallLocation"
 StrCmp $0 "$INSTDIR" 0 refuse
 ReadRegStr $0 HKCU "${NSIS_KEY}" "ProductId"
 StrCmp $0 "${ID}" 0 refuse
 StrCpy $CheckPath "$INSTDIR"
 Call un.CheckPlainPath
 StrCmp $PlainOK "1" 0 refuse
 StrCpy $CheckPath "$INSTDIR\kokoro-setup"
 Call un.CheckPlainPath
 StrCmp $PlainOK "1" 0 refuse
 StrCpy $CheckPath "$SMPROGRAMS\PageMaster Studio"
 Call un.CheckPlainPath
 StrCmp $PlainOK "1" 0 refuse
 Return
 refuse:
 MessageBox MB_OK|MB_ICONSTOP "Uninstall ownership or path cannot be verified. Nothing removed."
 Abort
FunctionEnd
Section "Uninstall"
 ClearErrors
 Delete "$INSTDIR\PageMasterStudio.exe"
 Delete "$INSTDIR\PageMasterStudio.ico"
 Delete "$INSTDIR\pagemaster-cli.exe"
 Delete "$INSTDIR\LICENSE-MIT"
 Delete "$INSTDIR\LICENSE-APACHE"
 Delete "$INSTDIR\README.md"
 Delete "$INSTDIR\CHANGELOG.md"
 Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
 Delete "$INSTDIR\THIRD_PARTY_LICENSE_TEXTS.zip"
 Delete "$INSTDIR\MPL-SOURCE-ACCESS.md"
 Delete "$INSTDIR\MPL-SOURCES.zip"
 Delete "$INSTDIR\UNSIGNED-NOTICE.txt"
 Delete "$INSTDIR\RELEASE-MANIFEST.json"
 Delete "$INSTDIR\kokoro-setup\Setup-Kokoro.cmd"
 Delete "$INSTDIR\kokoro-setup\Setup-Kokoro.ps1"
 Delete "$INSTDIR\kokoro-setup\kokoro-pins.json"
 Delete "$INSTDIR\kokoro-setup\kokoro_synth.py"
 Delete "$INSTDIR\kokoro-setup\kokoro_worker.py"
 Delete "$INSTDIR\kokoro-setup\THIRD-PARTY-NOTICES.md"
 Delete "$INSTDIR\kokoro-setup\README.md"
 IfErrors incomplete
 Delete "$SMPROGRAMS\PageMaster Studio\PageMaster Studio.lnk"
 Delete "$SMPROGRAMS\PageMaster Studio\Uninstall PageMaster Studio.lnk"
 ReadRegDWORD $0 HKCU "${NSIS_KEY}" "VoiceShortcut"
 StrCmp $0 "1" 0 +2
  Delete "$SMPROGRAMS\PageMaster Studio\Set up optional offline voices.lnk"
 ReadRegDWORD $0 HKCU "${NSIS_KEY}" "DesktopShortcut"
 StrCmp $0 "1" 0 +2
  Delete "$DESKTOP\PageMaster Studio.lnk"
 RMDir "$SMPROGRAMS\PageMaster Studio"
 RMDir "$INSTDIR\kokoro-setup"
 Delete "$INSTDIR\Uninstall.exe"
 RMDir "$INSTDIR"
 DeleteRegKey HKCU "${NSIS_KEY}"
 Goto done
 incomplete:
 MessageBox MB_OK|MB_ICONSTOP "Incomplete removal; registration retained. Close app and request review."
 Abort
 done:
SectionEnd


