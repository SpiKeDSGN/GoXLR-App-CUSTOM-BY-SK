Unicode True


; Before we start, lets define some variables..
!define /ifndef PRODUCT_VERSION "0.0.0"
!define PRODUCT_NAME "GoXLR App - CUSTOM BY SK"
!define PRODUCT_PUBLISHER "SK Design"
!define PRODUCT_WEBSITE "https://github.com/SpiKeDSGN/GoXLR-App-CUSTOM-BY-SK"
!define PRODUCT_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCT_NAME}"
!define PRODUCT_REGKEY "Software\GoXLR App - CUSTOM BY SK"
; Keys and names used by older versions (GoXLR Utility), removed on install
!define OLD_REGKEY "Software\GoXLR Utility"
!define OLD_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GoXLR Utility"
!define OLD_WINDOW "GoXLR Utility"

; Basic Modern User Interface 2 Setup..
!include "MUI2.nsh"
!include "InstallOptions.nsh"
!include "WinMessages.nsh"
!include "x64.nsh"

!define MUI_ABORTWARNING
BrandingText "SK Design"

; Testi in italiano
!define MUI_WELCOMEPAGE_TITLE "Benvenuto in ${PRODUCT_NAME}"
!define MUI_WELCOMEPAGE_TEXT "Questa procedura installerà ${PRODUCT_NAME} ${PRODUCT_VERSION} sul tuo computer.$\r$\n$\r$\nL'app per controllare GoXLR e GoXLR Mini: mixer, microfono, routing, profili, luci e Stream Deck.$\r$\n$\r$\nServe il driver TC-Helicon del GoXLR già installato.$\r$\n$\r$\nApp creata da SK Design."
!define MUI_FINISHPAGE_TITLE "${PRODUCT_NAME} è installata"
!define MUI_FINISHPAGE_TEXT "L'installazione è terminata.$\r$\n$\r$\nGrazie per aver scelto un'app di SK Design."
!define MUI_FINISHPAGE_RUN_TEXT "Avvia ${PRODUCT_NAME}"
!define MUI_ICON "../../daemon/resources/goxlr-utility.ico"
!define MUI_UNICON "../../daemon/resources/goxlr-utility.ico"

; Perform the Initial Stuff..
!define MUI_CUSTOMFUNCTION_GUIINIT DoInit

; Ok, time to start with pages and stuff, firstly, welcome!
!insertmacro MUI_PAGE_WELCOME

; Display both the available licenses..
!define MUI_LICENSEPAGE_RADIOBUTTONS
!insertmacro MUI_PAGE_LICENSE "../../LICENSE"

; Ask where the installer is going to go..
!define MUI_PAGE_CUSTOMFUNCTION_PRE CheckDirectory
!insertmacro MUI_PAGE_DIRECTORY

;
Var StartMenuFolder ;Start menu folder
!define MUI_PAGE_CUSTOMFUNCTION_PRE CheckStartMenu
!define MUI_STARTMENUPAGE_NODISABLE
!define MUI_STARTMENUPAGE_DEFAULTFOLDER "${PRODUCT_NAME}"
!insertmacro MUI_PAGE_STARTMENU 0 $StartMenuFolder

; Ask for any 'Extras' after we're finished..
Page custom PerformActions PerformActionsLeave

; The next step is handling if the app is already running..
Page custom IsUtilRunning

; Run the Install!
!insertmacro MUI_PAGE_INSTFILES

!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION runUtility
!insertmacro MUI_PAGE_FINISH

Function runUtility
    ; We use explorer.exe here as a surrogate to de-elevate the util
    ExecShell "" explorer.exe "$INSTDIR\goxlr-launcher.exe"
FunctionEnd

; Uninstaller pages
!insertmacro MUI_UNPAGE_INSTFILES

!system 'mkdir "../Output/"'

; -- UI End
Name "${PRODUCT_NAME}"
Caption "${PRODUCT_NAME} ${PRODUCT_VERSION} - Installazione"
UninstallCaption "${PRODUCT_NAME} - Disinstallazione"
OutFile "../Output/GoXLR-App-CUSTOM-BY-SK-Setup-${PRODUCT_VERSION}.exe"
InstallDir "$PROGRAMFILES64\${PRODUCT_NAME}"
RequestExecutionLevel admin
ShowInstDetails show
ShowUnInstDetails show

!insertmacro MUI_LANGUAGE "Italian"


Function DoInit
${If} ${RunningX64}
${Else}
    MessageBox MB_OK|MB_ICONSTOP  "${PRODUCT_NAME} funziona solo su Windows a 64 bit."
    Abort
${EndIf}


Call GetRegKeys

ClearErrors
; Firstly, see if we can find the path in the registry..
ReadRegStr $0 HKCR64 "CLSID\{024D0372-641F-4B7B-8140-F4DFE458C982}\InprocServer32\" ""
${If} ${Errors}
    Goto DEFAULT_REG
${EndIf}

; Check whether the registry path exists, otherwise try default.
IfFileExists $0 END DEFAULT_NOT_FOUND

; Look for the file in the Default path..
DEFAULT_REG:
    StrCpy $0 "C:\Program Files\TC-HELICON\GoXLR_Audio_Driver\W10_x64\goxlr_audioapi_x64.dll"
    IfFileExists $0 END ERROR_REG

DEFAULT_NOT_FOUND:
    StrCpy $0 "C:\Program Files\TC-HELICON\GoXLR_Audio_Driver\W10_x64\goxlr_audioapi_x64.dll"
    IfFileExists $0 END ERROR_DEFAULT

ERROR_REG:
    # Registry Entry was missing and file not in default location, driver not installed.
    MessageBox MB_OK|MB_ICONSTOP  "Driver del GoXLR non trovato. Installa prima il driver TC-Helicon del GoXLR."
    Goto END

ERROR_DEFAULT:
    # Registry Entry found, file not present at registry location nor at default location
    MessageBox MB_OK|MB_ICONSTOP  "Impossibile trovare il driver del GoXLR: l'installazione del driver potrebbe essere danneggiata. Reinstalla il driver TC-Helicon e riprova."
    Abort

END:
ClearErrors

FunctionEnd

var KeyTest
var StartMenuPath
var StartMenuPathSet

var InstallDir
var InstallDirSet

var AutoStartRegSet
var AutoStartReg

var UseAppRegSet
var UseAppReg

var WebViewInstalled

!macro GetRegKeys un
    Function ${un}GetRegKeys
        ClearErrors
        ReadRegStr $KeyTest HKLM64 "${PRODUCT_REGKEY}" "InstallPath"
        ${If} ${Errors}
            StrCpy $InstallDirSet 0
        ${Else}
            StrCpy $InstallDirSet 1
            StrCpy $InstallDir $KeyTest
        ${EndIf}

        ClearErrors
        ReadRegStr $KeyTest HKLM64 "${PRODUCT_REGKEY}" "StartMenu"
        ${If} ${Errors}
            StrCpy $StartMenuPathSet 0
        ${Else}
            StrCpy $StartMenuPathSet 1
            StrCpy $StartMenuPath $KeyTest
        ${EndIf}

        ClearErrors
        ReadRegStr $KeyTest HKLM64 "${PRODUCT_REGKEY}" "AutoStart"
        ${If} ${Errors}
            StrCpy $AutoStartRegSet 0
        ${Else}
            StrCpy $AutoStartRegSet 1
            StrCpy $AutoStartReg $KeyTest
        ${EndIf}

        ClearErrors
        ReadRegStr $KeyTest HKLM64 "${PRODUCT_REGKEY}" "UseApp"
        ${If} ${Errors}
            StrCpy $UseAppRegSet 0
        ${Else}
            StrCpy $UseAppRegSet 1
            StrCpy $UseAppReg $KeyTest
        ${EndIf}

        ClearErrors
		; The registry key indicating that Edge WebView is installed (Check global, and user)
		ReadRegStr $4 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
		ReadRegStr $5 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
		StrCmp $4 "" 0 WEBVIEW_PRESENT
		StrCmp $5 "" 0 WEBVIEW_PRESENT
		StrCpy $WebViewInstalled 0
		Goto WEBVIEW_END

		WEBVIEW_PRESENT:
			StrCpy $WebViewInstalled 1

		WEBVIEW_END:
        ClearErrors
    FunctionEnd
!macroend
!insertmacro GetRegKeys ""
!insertmacro GetRegKeys "un."

Function CheckDirectory
    StrCmp $InstallDirSet 1 0 END
        StrCpy $INSTDIR $InstallDir
        Abort
    END:
FunctionEnd

Function CheckStartMenu
    StrCmp $StartMenuPathSet 1 0 END
        StrCpy $StartMenuFolder $StartMenuPath
        Abort
    END:
FunctionEnd

Function PerformActions
    ReserveFile "post-install.ini"
    !insertmacro MUI_HEADER_TEXT "Opzioni" "Scegli come usare ${PRODUCT_NAME}."

    !insertmacro INSTALLOPTIONS_EXTRACT "post-install.ini"

    ; Set any cached values..
    StrCmp $AutoStartRegSet 1 0 USE_APP
    !insertmacro INSTALLOPTIONS_WRITE "post-install.ini" "Field 2" "State" $AutoStartReg

    USE_APP:
        ; Studio edition: the app window is always pre-selected

    END:
    !insertmacro INSTALLOPTIONS_DISPLAY "post-install.ini"
FunctionEnd

Function PerformActionsLeave
    var /GLOBAL AUTO_START
    var /GLOBAL USE_APP
    !insertmacro INSTALLOPTIONS_READ $AUTO_START "post-install.ini" "Field 2" "State"
    !insertmacro INSTALLOPTIONS_READ $USE_APP "post-install.ini" "Field 3" "State"
FunctionEnd

Function IsUtilRunning
; The app spawns a window we can look for (old versions used another name)..
FindWindow $0 "${PRODUCT_NAME}"
StrCmp $0 0 0 RUNNING
FindWindow $0 "${OLD_WINDOW}"
StrCmp $0 0 STOP
RUNNING:
    ReserveFile "running-warn.ini"
    !insertmacro MUI_HEADER_TEXT "Preparazione" "L'app è aperta: verrà chiusa per poterla aggiornare."

    !insertmacro INSTALLOPTIONS_EXTRACT "running-warn.ini"
    !insertmacro INSTALLOPTIONS_DISPLAY "running-warn.ini"
    Goto END

STOP:
    Abort
END:
FunctionEnd

Var count
!macro StopUtility un
Function ${un}StopWindow
; $1 = window name. Ask the app to close, wait up to 5 seconds, then force it.
FindWindow $0 "$1"
StrCmp $0 0 END
DetailPrint "Chiusura di $1.."
SendMessage $0 ${WM_CLOSE} 0 0
StrCpy $count 0
LOOP:
FindWindow $0 "$1"
StrCmp $0 0 ENDSLEEP
Sleep 100
IntOp $count $count + 1
StrCmp $count 50 0 LOOP
DetailPrint "Chiusura forzata.."
nsExec::Exec "TaskKill /F /IM goxlr-daemon.exe"
ENDSLEEP:
Sleep 500
END:
FunctionEnd

Function ${un}StopUtility
StrCpy $1 "${PRODUCT_NAME}"
Call ${un}StopWindow
StrCpy $1 "${OLD_WINDOW}"
Call ${un}StopWindow
FunctionEnd
!macroend

!insertmacro StopUtility ""
!insertmacro StopUtility "un."

Function CleanOldInstaller
    ; Basically, if the util has previously been installed by the InnoSetup binary, call a silent
    ; uninstall on it to remove the various traces of it.
    ReadRegStr $0 HKLM64 "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\GoXLR Utility_is1\" "QuietUninstallString"
    ${If} ${Errors}
        Goto END
    ${EndIf}
    DetailPrint "Rimozione di una vecchia installazione.."
    Exec $0

    ; Wait for the uninstall key to go away..
    Loop:
    ReadRegStr $0 HKLM64 "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\GoXLR Utility_is1\" "QuietUninstallString"
    ${If} ${Errors}
        Goto ENDSLEEP
    ${EndIf}
    Sleep 100
    Goto Loop

    ENDSLEEP:
    ; Just in case..
    Sleep 2000
    END:
FunctionEnd

Function CleanOldUtility
    ; Older versions of this app were installed as "GoXLR Utility": remove that install
    ; (files, shortcuts, uninstall entry), so only one app is left on the PC.
    ClearErrors
    ReadRegStr $0 HKLM64 "${OLD_REGKEY}" "InstallPath"
    ${If} ${Errors}
        Goto END
    ${EndIf}
    StrCmp $0 "$INSTDIR" KEYS
    IfFileExists "$0\goxlr-daemon.exe" 0 KEYS
        DetailPrint "Rimozione della versione precedente ($0).."
        RMDir /r "$0"
    KEYS:
    ReadRegStr $1 HKLM64 "${OLD_REGKEY}" "StartMenu"
    SetShellVarContext all
    StrCmp $1 "" +2
        RMDir /r "$SMPROGRAMS\$1"
    SetShellVarContext current
    Delete "$SMPROGRAMS\Startup\GoXLR Utility.lnk"
    DeleteRegKey HKLM64 "${OLD_UNINST_KEY}"
    DeleteRegKey HKLM64 "${OLD_REGKEY}"
    END:
    ClearErrors
FunctionEnd

Function InstallWebView
    DetailPrint "Installazione di Microsoft Edge WebView2.."
    SetOutPath "$TEMP"

	Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
	File "MicrosoftEdgeWebview2Setup.exe"

	ExecWait "$TEMP\MicrosoftEdgeWebview2Setup.exe /silent /install" $1
	${IfNot} $1 == 0
		DetailPrint "WebView2 non installato, si continua senza."
	${EndIf}

	Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
	ClearErrors
FunctionEnd

Function InstallVCRuntime
    DetailPrint "Installazione di Microsoft Visual C++ Runtime.."
    SetOutPath "$TEMP"

	Delete "$TEMP\vc_redist.exe"
	File "vc_redist.exe"

	ExecWait "$TEMP\vc_redist.exe /silent /install /norestart" $1
	${IfNot} $1 == 0
		DetailPrint "Visual C++ Runtime non installato, si continua senza."
	${EndIf}

	Delete "$TEMP\vc_redist.exe"
	ClearErrors
FunctionEnd

Section "MainSection" SEC01
    Call StopUtility
    Call CleanOldInstaller
    Call CleanOldUtility

    ; Make sure the Visual C++ Runtime is installed (TODO: Only on first install)
    Call InstallVCRuntime

	; Make sure WebView2 is installed..
	${If} $USE_APP == 1
		${If} $WebViewInstalled == 0
			Call InstallWebView
		${EndIf}
	${EndIf}

    ; This is the main installer section..
    SetOutPath "$INSTDIR"

    ; Ok, here come the files..
    File "..\..\target\release\goxlr-daemon.exe"
    File "..\..\target\release\goxlr-client.exe"
    File "..\..\target\release\goxlr-client-quiet.exe"
    File "..\..\target\release\goxlr-defaults.exe"
    File "..\..\target\release\goxlr-launcher.exe"
    File "..\..\target\release\goxlr-utility-ui.exe"
    File "..\..\target\release\SAAPI64.dll"
    File "..\..\target\release\nvdaControllerClient64.dll"
    File "..\..\LICENSE"
    File "..\..\LICENSE-3RD-PARTY"

    SetShellVarContext all
    CreateDirectory "$SMPROGRAMS\$StartMenuFolder"
    Delete "$SMPROGRAMS\$StartMenuFolder\GoXLR Utility.lnk"
    CreateShortCut "$SMPROGRAMS\$StartMenuFolder\${PRODUCT_NAME}.lnk" "$INSTDIR\goxlr-launcher.exe"
    CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\goxlr-launcher.exe"

    StrCmp $AUTO_START 0 AUTO_START_OFF
        ; Switch to Current User..
        SetShellVarContext current
        Delete "$SMPROGRAMS\Startup\GoXLR Utility.lnk"
        CreateShortCut "$SMPROGRAMS\Startup\${PRODUCT_NAME}.lnk" "$INSTDIR\goxlr-daemon.exe"
        Goto POST_AUTO_START

    AUTO_START_OFF:
        ; Switch to Current User..
        SetShellVarContext current
        Delete "$SMPROGRAMS\Startup\GoXLR Utility.lnk"
        Delete "$SMPROGRAMS\Startup\${PRODUCT_NAME}.lnk"

    POST_AUTO_START:
        StrCmp $USE_APP 0 REMOVE_APP
        nsExec::Exec "$INSTDIR\goxlr-utility-ui.exe --install"
        Goto POST_OPTION

    REMOVE_APP:
        nsExec::Exec "$INSTDIR\goxlr-utility-ui.exe --remove"

    POST_OPTION:
SectionEnd

Section -Post
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKLM64 "${PRODUCT_UNINST_KEY}" "DisplayName" "$(^Name)"
  WriteRegStr HKLM64 "${PRODUCT_UNINST_KEY}" "UninstallString" "$INSTDIR\uninstall.exe"
  WriteRegStr HKLM64 "${PRODUCT_UNINST_KEY}" "DisplayIcon" "$INSTDIR\goxlr-daemon.exe"
  WriteRegStr HKLM64 "${PRODUCT_UNINST_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKLM64 "${PRODUCT_UNINST_KEY}" "URLInfoAbout" "${PRODUCT_WEBSITE}"
  WriteRegStr HKLM64 "${PRODUCT_UNINST_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"

  WriteRegStr HKLM64 "${PRODUCT_REGKEY}" "InstallPath" "$INSTDIR"
  WriteRegStr HKLM64 "${PRODUCT_REGKEY}" "StartMenu" "$StartMenuFolder"
  WriteRegStr HKLM64 "${PRODUCT_REGKEY}" "UseApp" "$USE_APP"
  WriteRegStr HKLM64 "${PRODUCT_REGKEY}" "AutoStart" "$AUTO_START"
SectionEnd

Function un.onUninstSuccess
  HideWindow
  MessageBox MB_ICONINFORMATION|MB_OK "$(^Name) è stata rimossa dal computer."
FunctionEnd

Function un.onInit
  MessageBox MB_ICONQUESTION|MB_YESNO|MB_DEFBUTTON2 "Vuoi davvero rimuovere $(^Name)?" IDYES +2
  Abort
FunctionEnd

Section Uninstall
  Call un.StopUtility
  Call un.GetRegKeys

  ; Nuke the directory, and everything in it.
  RMDir /r $InstallDir

  SetShellVarContext all
  RMDir /r "$SMPROGRAMS\$StartMenuPath"

  SetShellVarContext all
  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"

  SetShellVarContext current
  Delete "$SMPROGRAMS\Startup\GoXLR Utility.lnk"
  Delete "$SMPROGRAMS\Startup\${PRODUCT_NAME}.lnk"

  DeleteRegKey HKLM64 "${PRODUCT_UNINST_KEY}"
  DeleteRegKey HKLM64 "${PRODUCT_REGKEY}"
  SetAutoClose true
SectionEnd
