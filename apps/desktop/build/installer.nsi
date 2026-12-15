; Installer of the Windows app (WIN-249) for the current user: no administrator rights, so no UAC question. Built by
; scripts/win-installer.ts from the folder electron-builder made. It only unpacks, shows and writes the entry of «Installed
; apps»; what may leave a person without a working app (the check that this version starts, closing a running one, changing
; places with it) is done by the app's own daemon: packages/daemon/src/platform/windows-setup.ts, `setup <command>`.
;
;   <setup>.exe                 installs; /S without windows
;   <setup>.exe /S --unpack     only unpacks to <app>.update\new; <app> is CODE_GREMLIN_APP_DIR (an in-app update)
;   <setup>.exe /S --register   only writes the entry and the shortcut of <app> (an in-app update that worked)
Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"
!include "WinVer.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"

; From win-installer.ts: PRODUCT, EXE, APP_ID, VERSION, SOURCE (the unpacked app), OUT, ICON, SIDE_PICTURE, SIZE_KB, NEED_MB,
; REMOVE_FILES (a script with the macro RemoveAppFiles); in a test build TEST_BUILD.
!include "${REMOVE_FILES}"
; The app's mark in <app>.update (windows-setup.ts, setupFiles): without it what is there is somebody else's.
!define UPDATE_MARK ".code-gremlin-update"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
!define DAEMON "resources\daemon\code-gremlin-daemon.exe"
; Exit codes of `setup` (windows-setup.ts, SETUP) and two of this file.
!define BLOCKED 10
!define IN_USE 11
!define FOREIGN 12
!define BUSY 13
!define DATA_INSIDE 14
!define NO_SPACE 20
!define UNPACK_FAILED 21

Name "${PRODUCT}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT}"
RequestExecutionLevel user
ManifestDPIAware true
SetCompressor /SOLID lzma
BrandingText "${PRODUCT} ${VERSION}"
ShowInstDetails hide
ShowUninstDetails hide
VIProductVersion "${VERSION_4}"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "FileDescription" "${PRODUCT} ${VERSION} installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Ingebyd, MIT License"

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDE_PICTURE}"
!define MUI_WELCOMEPAGE_TEXT "$(WelcomeText)"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!insertmacro MUI_PAGE_FINISH
!define MUI_COMPONENTSPAGE_SMALLDESC
!insertmacro MUI_UNPAGE_COMPONENTS
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Russian"

LangString WelcomeText ${LANG_ENGLISH} "${PRODUCT} will be installed for you only, without administrator rights:$\r$\n$INSTDIR$\r$\n$\r$\nIf ${PRODUCT} is open, it will be closed. Your chats and settings stay."
LangString WelcomeText ${LANG_RUSSIAN} "${PRODUCT} установится только для вас, права администратора не нужны:$\r$\n$INSTDIR$\r$\n$\r$\nЕсли ${PRODUCT} открыт, он закроется. Чаты и настройки останутся."
LangString System ${LANG_ENGLISH} "${PRODUCT} needs 64-bit Windows 10 or 11."
LangString System ${LANG_RUSSIAN} "Для ${PRODUCT} нужна 64-разрядная Windows 10 или 11."
LangString Twice ${LANG_ENGLISH} "The installer of ${PRODUCT} or its removal is already open."
LangString Twice ${LANG_RUSSIAN} "Установка или удаление ${PRODUCT} уже открыты."
LangString Unpacking ${LANG_ENGLISH} "Unpacking..."
LangString Unpacking ${LANG_RUSSIAN} "Распаковка..."
LangString Checking ${LANG_ENGLISH} "Checking that this version starts, then replacing the previous one..."
LangString Checking ${LANG_RUSSIAN} "Проверка запуска этой версии и замена прежней..."
LangString Closing ${LANG_ENGLISH} "Closing ${PRODUCT}..."
LangString Closing ${LANG_RUSSIAN} "Закрытие ${PRODUCT}..."
LangString NoSpace ${LANG_ENGLISH} "Not enough free disk space. Nothing was changed."
LangString NoSpace ${LANG_RUSSIAN} "Не хватает места на диске. Ничего не изменилось."
LangString NotUnpacked ${LANG_ENGLISH} "The files could not be unpacked: check the free disk space. Nothing was changed."
LangString NotUnpacked ${LANG_RUSSIAN} "Не удалось распаковать файлы: проверьте свободное место на диске. Ничего не изменилось."
LangString Blocked ${LANG_ENGLISH} "Version ${VERSION} does not start on this computer: Windows or an antivirus may have blocked it. Nothing was changed."
LangString Blocked ${LANG_RUSSIAN} "Версия ${VERSION} не запускается на этом компьютере: возможно, её заблокировала Windows или антивирус. Ничего не изменилось."
LangString InUse ${LANG_ENGLISH} "The folder of ${PRODUCT} is in use. Close ${PRODUCT} and the programs that work in its folder, then start the installer again. Nothing was changed."
LangString InUse ${LANG_RUSSIAN} "Папка ${PRODUCT} занята. Закройте ${PRODUCT} и программы, которые работают в его папке, и запустите установщик снова. Ничего не изменилось."
LangString Foreign ${LANG_ENGLISH} "The folder $INSTDIR holds something other than ${PRODUCT}. Move it elsewhere and start the installer again. Nothing was changed."
LangString Foreign ${LANG_RUSSIAN} "В папке $INSTDIR лежит что-то другое, не ${PRODUCT}. Уберите её и запустите установщик снова. Ничего не изменилось."
LangString ForeignUpdate ${LANG_ENGLISH} "The folder $INSTDIR.update holds something other than updates of ${PRODUCT}. Move it elsewhere and start the installer again. Nothing was changed."
LangString ForeignUpdate ${LANG_RUSSIAN} "В папке $INSTDIR.update лежит что-то другое, не обновления ${PRODUCT}. Уберите её и запустите установщик снова. Ничего не изменилось."
LangString Busy ${LANG_ENGLISH} "${PRODUCT} is updating itself right now. Try again in a minute."
LangString Busy ${LANG_RUSSIAN} "${PRODUCT} сейчас обновляется. Попробуйте через минуту."
LangString DataInside ${LANG_ENGLISH} "Your chats and settings (GREMLIN_HOME) are inside the folder of ${PRODUCT}. Move them elsewhere and try again. Nothing was changed."
LangString DataInside ${LANG_RUSSIAN} "Чаты и настройки (GREMLIN_HOME) лежат внутри папки ${PRODUCT}. Перенесите их в другое место и попробуйте снова. Ничего не изменилось."
LangString Failed ${LANG_ENGLISH} "${PRODUCT} could not be installed. The previous version, if there was one, is in its place."
LangString Failed ${LANG_RUSSIAN} "Не удалось установить ${PRODUCT}. Прежняя версия, если она была, на месте."
LangString Details ${LANG_ENGLISH} "Details:"
LangString Details ${LANG_RUSSIAN} "Подробности:"
LangString unInUse ${LANG_ENGLISH} "${PRODUCT} could not be closed. Close it and start the removal again."
LangString unInUse ${LANG_RUSSIAN} "Не удалось закрыть ${PRODUCT}. Закройте его и запустите удаление снова."
LangString unNotApp ${LANG_ENGLISH} "There is no ${PRODUCT} in this folder."
LangString unNotApp ${LANG_RUSSIAN} "В этой папке нет ${PRODUCT}."
LangString unPathLeft ${LANG_ENGLISH} "The gremlin command could not be taken out of PATH: remove the entry $INSTDIR\bin by hand."
LangString unPathLeft ${LANG_RUSSIAN} "Не удалось убрать команду gremlin из PATH: удалите запись $INSTDIR\bin вручную."
LangString unLeft ${LANG_ENGLISH} "Some files in $INSTDIR were left: they are in use or did not come with ${PRODUCT}. Look through the folder before you delete it."
LangString unLeft ${LANG_RUSSIAN} "Некоторые файлы в $INSTDIR остались: они заняты или не относятся к ${PRODUCT}. Посмотрите, что в папке, прежде чем удалять её."
LangString unDataLeft ${LANG_ENGLISH} "The folder with chats and settings was left: other files are in it, or it is in use."
LangString unDataLeft ${LANG_RUSSIAN} "Папка с чатами и настройками осталась: в ней есть другие файлы, или она занята."
LangString unProgram ${LANG_ENGLISH} "The program and the gremlin command"
LangString unProgram ${LANG_RUSSIAN} "Программа и команда gremlin"
LangString unData ${LANG_ENGLISH} "Chats, settings and keys (forever)"
LangString unData ${LANG_RUSSIAN} "Чаты, настройки и ключи (навсегда)"
LangString unDataText ${LANG_ENGLISH} "Deletes your chats, settings, saved keys and the files agents made in the app's own folder. They cannot be restored."
LangString unDataText ${LANG_RUSSIAN} "Удаляет чаты, настройки, сохранённые ключи и файлы, которые агенты создали в папке приложения. Вернуть их нельзя."

Var Mode
Var Stage

; Shows a message unless silent, sets the exit code and ends the installation.
!macro Stop CODE TEXT DETAIL
  RMDir /r "$Stage"
  SetErrorLevel ${CODE}
  ${If} "${DETAIL}" == ""
    MessageBox MB_OK|MB_ICONSTOP "${TEXT}" /SD IDOK
  ${Else}
    MessageBox MB_OK|MB_ICONSTOP "${TEXT}$\r$\n$\r$\n$(Details)$\r$\n${DETAIL}" /SD IDOK
  ${EndIf}
  ; Quit, not Abort: in a silent run Abort sets a code of its own.
  Quit
!macroend

; OUT: 1 when <app>.update has the app's mark, a file; else 0.
!macro OwnsUpdateFolder OUT
  StrCpy ${OUT} 0
  ${If} ${FileExists} "$INSTDIR.update\${UPDATE_MARK}"
  ${AndIfNot} ${FileExists} "$INSTDIR.update\${UPDATE_MARK}\*.*"
    StrCpy ${OUT} 1
  ${EndIf}
!macroend

; One installation or removal at a time, until this process ends.
!macro OnlyOne
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "${APP_ID}.setup") p .r1 ?e'
  Pop $0
  ${If} $0 = 183
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(Twice)" /SD IDOK
    SetErrorLevel ${BUSY}
    Quit
  ${EndIf}
!macroend

Function .onInit
  StrCpy $Mode "install"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "--unpack" $1
  ${IfNot} ${Errors}
    StrCpy $Mode "unpack"
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "--register" $1
  ${IfNot} ${Errors}
    StrCpy $Mode "register"
  ${EndIf}
  ${If} $Mode != "install"
    ReadEnvStr $1 CODE_GREMLIN_APP_DIR
    ${If} $1 == ""
      SetErrorLevel 2
      Quit
    ${EndIf}
    StrCpy $INSTDIR $1
  ${Else}
    ; Never from /D= or a shortcut's leftovers: the uninstaller and the updates expect this one.
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT}"
  ${EndIf}
  ; A folder of its own: an in-app update may wait in the other with the version it has checked.
  ${If} $Mode == "unpack"
    StrCpy $Stage "$INSTDIR.update\new"
  ${Else}
    StrCpy $Stage "$INSTDIR.update\install"
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
  ${OrIf} ${IsNativeIA32}
    MessageBox MB_OK|MB_ICONSTOP "$(System)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  !insertmacro OnlyOne
FunctionEnd

; The shortcut in the Start menu carries the app's id: Windows shows notifications only of an app it finds there by it.
!macro Shortcut
  SetOutPath "$INSTDIR"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("$SMPROGRAMS\${PRODUCT}.lnk",${STGM_READWRITE})'
      ${IUnknown::QueryInterface} $0 '("${IID_IPropertyStore}",.r2)'
      ${If} $2 P<> 0
        System::Call 'Oleaut32::SysAllocString(w "${APP_ID}") p .r3'
        System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID})p.r4'
        System::Call '*${SYSSTRUCT_PROPVARIANT}(${VT_BSTR},,&i4 $3)p.r5'
        ${IPropertyStore::SetValue} $2 '($4,$5)'
        System::Call 'Oleaut32::SysFreeString(p $3)'
        System::Free $4
        System::Free $5
        ${IPropertyStore::Commit} $2 ""
        ${IUnknown::Release} $2 ""
        ${IPersistFile::Save} $1 '("$SMPROGRAMS\${PRODUCT}.lnk",1)'
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}
  ; A shortcut without the id still opens the app.
  SetOutPath "$TEMP"
!macroend

Section "-install"
  ${If} $Mode == "register"
    Goto register
  ${EndIf}

  !insertmacro OwnsUpdateFolder $2
  ${If} $2 == 0
    ; Anything in it besides «.» and «..»?
    FindFirst $0 $1 "$INSTDIR.update\*.*"
    ${Do}
      ${If} $1 != "."
      ${AndIf} $1 != ".."
        ${ExitDo}
      ${EndIf}
      FindNext $0 $1
    ${Loop}
    FindClose $0
    ${If} $1 == ""
      CreateDirectory "$INSTDIR.update"
      ClearErrors
      FileOpen $0 "$INSTDIR.update\${UPDATE_MARK}" w
      FileWrite $0 "Code Gremlin keeps its updates in this folder and empties it.$\r$\n"
      FileClose $0
    ${EndIf}
    ; Nothing is unpacked into a folder without the mark.
    !insertmacro OwnsUpdateFolder $2
    ${If} $2 == 0
      MessageBox MB_OK|MB_ICONSTOP "$(ForeignUpdate)" /SD IDOK
      SetErrorLevel ${FOREIGN}
      Quit
    ${EndIf}
  ${EndIf}

  DetailPrint "$(Unpacking)"
  RMDir /r "$Stage"
  ClearErrors
  CreateDirectory "$Stage"
  ${If} ${Errors}
    !insertmacro Stop ${UNPACK_FAILED} "$(NotUnpacked)" ""
  ${EndIf}
  ; Free megabytes of that drive for this user.
  System::Call 'kernel32::GetDiskFreeSpaceEx(t "$Stage", *l .r0, *l, *l) i .r1'
  System::Int64Op $0 / 1048576
  Pop $0
  ${If} $1 <> 0
  ${AndIf} $0 < ${NEED_MB}
    !insertmacro Stop ${NO_SPACE} "$(NoSpace)" ""
  ${EndIf}
  ; A file that cannot be written fails the whole run (in a silent one the answer is «ignore», which sets the error).
  SetOverwrite on
  ClearErrors
  SetOutPath "$Stage"
  File /r "${SOURCE}/*"
  ${If} ${Errors}
    SetOutPath "$TEMP"
    !insertmacro Stop ${UNPACK_FAILED} "$(NotUnpacked)" ""
  ${EndIf}
  WriteUninstaller "$Stage\Uninstall.exe"
  ; A folder that is the current one of a program cannot be renamed.
  SetOutPath "$TEMP"
  ${If} ${Errors}
    !insertmacro Stop ${UNPACK_FAILED} "$(NotUnpacked)" ""
  ${EndIf}
  ${If} $Mode == "unpack"
    SetErrorLevel 0
    Return
  ${EndIf}

  DetailPrint "$(Checking)"
  nsExec::ExecToStack '"$Stage\${DAEMON}" setup install "$INSTDIR" "${EXE}" "${VERSION}"'
  Pop $0
  Pop $1
  ${If} $0 == "error"
    StrCpy $0 ${BLOCKED}
    StrCpy $1 ""
  ${EndIf}
  ${If} $0 != 0
    ${Switch} $0
      ${Case} ${BLOCKED}
        !insertmacro Stop ${BLOCKED} "$(Blocked)" "$1"
      ${Case} ${IN_USE}
        !insertmacro Stop ${IN_USE} "$(InUse)" "$1"
      ${Case} ${FOREIGN}
        !insertmacro Stop ${FOREIGN} "$(Foreign)" "$1"
      ${Case} ${BUSY}
        !insertmacro Stop ${BUSY} "$(Busy)" ""
      ${Case} ${DATA_INSIDE}
        !insertmacro Stop ${DATA_INSIDE} "$(DataInside)" "$1"
      ${Default}
        !insertmacro Stop 1 "$(Failed)" "$1"
    ${EndSwitch}
  ${EndIf}

  register:
  ${IfNot} ${FileExists} "$INSTDIR\${EXE}"
    SetErrorLevel 2
    Quit
  ${EndIf}
  ; An unpacked copy somewhere else updates itself too: the entry and the shortcut are the installed app's.
  ${If} $Mode == "register"
    ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
    ${If} $0 != $INSTDIR
      SetErrorLevel 0
      Return
    ${EndIf}
  ${EndIf}
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${EXE},0"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Ingebyd"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" ${SIZE_KB}
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  !insertmacro Shortcut
  SetErrorLevel 0
SectionEnd

; Stops the removal when the program ${FILE} runs: Windows lets nobody write to its file then.
!macro StopIfRuns FILE
  ${If} ${FileExists} "${FILE}"
    ClearErrors
    FileOpen $2 "${FILE}" a
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "$(unInUse)" /SD IDOK
      SetErrorLevel ${IN_USE}
      Quit
    ${EndIf}
    FileClose $2
  ${EndIf}
!macroend

Function un.onInit
  !insertmacro OnlyOne
  ; Only a folder of the app is ever removed.
  ${IfNot} ${FileExists} "$INSTDIR\${EXE}"
  ${AndIfNot} ${FileExists} "$INSTDIR\${DAEMON}"
    MessageBox MB_OK|MB_ICONSTOP "$(unNotApp)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
FunctionEnd

Section "un.$(unProgram)" unSecProgram
  SectionIn RO
  SetOutPath "$TEMP"
  DetailPrint "$(Closing)"
  nsExec::ExecToStack '"$INSTDIR\${DAEMON}" setup close "$INSTDIR" "${EXE}"'
  Pop $0
  Pop $1
  ${If} $0 == ${IN_USE}
    MessageBox MB_OK|MB_ICONSTOP "$(unInUse)$\r$\n$\r$\n$1" /SD IDOK
    SetErrorLevel ${IN_USE}
    Quit
  ${EndIf}
  ${If} $0 == ${BUSY}
    MessageBox MB_OK|MB_ICONSTOP "$(Busy)" /SD IDOK
    SetErrorLevel ${BUSY}
    Quit
  ${EndIf}
  ${If} $0 == ${DATA_INSIDE}
    MessageBox MB_OK|MB_ICONSTOP "$(DataInside)$\r$\n$\r$\n$1" /SD IDOK
    SetErrorLevel ${DATA_INSIDE}
    Quit
  ${EndIf}
  ${If} $0 != 0
    ; The daemon could not tell (a broken or blocked app can be removed too): the files do.
    !insertmacro StopIfRuns "$INSTDIR\${EXE}"
    !insertmacro StopIfRuns "$INSTDIR\${DAEMON}"
  ${EndIf}
  nsExec::ExecToStack '"$INSTDIR\${DAEMON}" setup path remove "$INSTDIR\bin"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(unPathLeft)" /SD IDOK
  ${EndIf}
SectionEnd

Section /o "un.$(unData)" unSecData
  !ifdef TEST_BUILD
    ; Without a data folder of its own a test build works in the one of the released app.
    ReadEnvStr $2 GREMLIN_HOME
    ${If} $2 == ""
      StrCpy $0 1
      StrCpy $1 "GREMLIN_HOME"
    ${Else}
  !endif
  nsExec::ExecToStack '"$INSTDIR\${DAEMON}" setup purge "$APPDATA\${PRODUCT}"'
  Pop $0
  Pop $1
  !ifdef TEST_BUILD
    ${EndIf}
  !endif
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(unDataLeft)$\r$\n$\r$\n$1" /SD IDOK
  ${EndIf}
SectionEnd

Section "-un.files"
  !insertmacro OwnsUpdateFolder $2
  ${If} $2 == 1
    RMDir /r "$INSTDIR.update"
  ${EndIf}
  ; Only the files of the build, by name: chats (GREMLIN_HOME) or anything else in the folder stay, also when the daemon
  ; could not tell about them.
  !insertmacro RemoveAppFiles
  ; An unpacked copy that updated itself has an uninstaller too: the entry and the shortcut are the installed app's.
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $0 == $INSTDIR
    Delete "$SMPROGRAMS\${PRODUCT}.lnk"
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\*.*"
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(unLeft)" /SD IDOK
  ${EndIf}
SectionEnd

!insertmacro MUI_UNFUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${unSecData} "$(unDataText)"
!insertmacro MUI_UNFUNCTION_DESCRIPTION_END
