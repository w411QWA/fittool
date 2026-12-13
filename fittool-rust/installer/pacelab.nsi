; PaceLab (迹步) Windows Setup Installer (NSIS 3 Unicode)
Unicode True
!include "MUI2.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "3.20.80"
!endif
!ifndef EXE_SOURCE
  !define EXE_SOURCE "..\target\release\fittool-desktop.exe"
!endif
!ifndef ICON_PATH
  !define ICON_PATH "..\public\icon.ico"
!endif
!ifndef CONFIG_SOURCE
  !define CONFIG_SOURCE "..\config.json"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "..\dist\PaceLab-${APP_VERSION}-Windows-Setup.exe"
!endif

!define APP_NAME "迹步 · PaceLab"
!define APP_EXE "PaceLab.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PaceLab"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\PaceLab"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define MUI_ICON "${ICON_PATH}"
!define MUI_UNICON "${ICON_PATH}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 ${APP_NAME}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "主程序（必选）" SecMain
  SectionIn RO
  SetOutPath "$INSTDIR"

  ; Close running instance if any before overwriting
  nsExec::ExecToLog 'taskkill /F /IM "${APP_EXE}"'

  File "/oname=${APP_EXE}" "${EXE_SOURCE}"
  File "${CONFIG_SOURCE}"
  File "/oname=icon.ico" "${ICON_PATH}"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Start Menu shortcuts
  CreateDirectory "$SMPROGRAMS\PaceLab"
  CreateShortcut "$SMPROGRAMS\PaceLab\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\icon.ico" 0
  CreateShortcut "$SMPROGRAMS\PaceLab\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\icon.ico" 0

  ; Desktop shortcut
  CreateShortcut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\icon.ico" 0

  ; Add/Remove Programs registration
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "PaceLab"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /F /IM "${APP_EXE}"'

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\PaceLab\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\PaceLab\卸载 ${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\PaceLab"

  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\config.json"
  Delete "$INSTDIR\icon.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINST_KEY}"
SectionEnd
