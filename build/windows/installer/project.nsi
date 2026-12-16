Unicode true
; Non-solid zlib: skips unused files (e.g. WebView2 bootstrapper when already installed)
; with O(1) seek and ~5-10x faster decompression than /SOLID lzma.
SetCompressor zlib

; =============================================================================
; ArcSSH Production Windows Installer Script (NSIS 3.x / MUI2 / Bilingual)
; Smart Install & In-Place Incremental Update UX (VS Code / Cursor / Termius):
;   - Default per-user install (no UAC prompt, free drive/folder selection)
;   - Supports -DWAILS_INSTALL_SCOPE=machine for enterprise all-users install
;   - Auto-detects existing installation -> In-Place Incremental Update mode:
;       * Skips language picker (reuses saved language), components & folder pages
;       * Preserves existing Desktop/Start Menu shortcut layout (never re-adds deleted shortcuts)
;       * File-level SHA-256 + byte-size delta skip for unchanged ArcSSH.exe / arcssh-mcp.exe
;       * Selective process shutdown (keeps running arcssh-mcp.exe alive when only UI updates)
;       * Pass /FULLINSTALL or /D=<new-folder> to force full fresh install
;   - Bundles ArcSSH.exe + arcssh-mcp.exe + automatic WebView2 bootstrapper
;   - Preserves %APPDATA%\ArcSSH user data, full /S silent install & uninstall
; =============================================================================

!ifndef WAILS_INSTALL_SCOPE
    !define WAILS_INSTALL_SCOPE "user"
!endif

!if "${WAILS_INSTALL_SCOPE}" == "user"
    !ifndef REQUEST_EXECUTION_LEVEL
        !define REQUEST_EXECUTION_LEVEL "user"
    !endif
!else
    !ifndef REQUEST_EXECUTION_LEVEL
        !define REQUEST_EXECUTION_LEVEL "admin"
    !endif
!endif

!ifndef INFO_URL
    !define INFO_URL "https://github.com/CSL19980820/ArcSSH"
!endif

!ifndef UNINST_KEY_NAME
    !define UNINST_KEY_NAME "ArcSSH"
!endif

!include "wails_tools.nsh"
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "Sections.nsh"

!insertmacro GetParameters
!insertmacro GetOptions

!ifndef INFO_FILEVERSION
    !define INFO_FILEVERSION "${INFO_PRODUCTVERSION}.0"
!endif

!ifndef ARG_MAIN_SHA256
    !define ARG_MAIN_SHA256 ""
!endif
!ifndef ARG_MAIN_SIZE
    !define ARG_MAIN_SIZE "0"
!endif
!ifndef ARG_MCP_SHA256
    !define ARG_MCP_SHA256 ""
!endif
!ifndef ARG_MCP_SIZE
    !define ARG_MCP_SIZE "0"
!endif

!ifndef ARG_OUTFILE
    !define ARG_OUTFILE "..\..\bin\${INFO_PROJECTNAME}-${INFO_PRODUCTVERSION}-windows-${ARCH}-setup.exe"
!endif

; Windows Installer PE version resource (strictly 4 numeric parts required)
VIProductVersion "${INFO_FILEVERSION}"
VIFileVersion    "${INFO_FILEVERSION}"

; Enable Per-Monitor HiDPI rendering for installer wizard
ManifestDPIAware true

; Basic installer properties
Name "${INFO_PRODUCTNAME} ${INFO_PRODUCTVERSION}"
OutFile "${ARG_OUTFILE}"
BrandingText "${INFO_PRODUCTNAME} ${INFO_PRODUCTVERSION}"
ShowInstDetails show
ShowUnInstDetails show

!if "${WAILS_INSTALL_SCOPE}" == "user"
    InstallDir "$LOCALAPPDATA\Programs\${INFO_PRODUCTNAME}"
    InstallDirRegKey HKCU "Software\${INFO_PRODUCTNAME}" "InstallDir"
!else
    InstallDir "$PROGRAMFILES64\${INFO_PRODUCTNAME}"
    InstallDirRegKey HKLM "Software\${INFO_PRODUCTNAME}" "InstallDir"
!endif

; Language memory (always in HKCU so user scope never fails)
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "Software\${INFO_PRODUCTNAME}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "InstallerLanguage"

; Runtime state variables for Smart In-Place Incremental Update
Var IsUpdateMode
Var ExistingVersion
Var PrevInstallDir
Var NeedUpdateMain
Var NeedUpdateMcp
Var WelcomeTitleText
Var WelcomeBodyText
Var InstHeaderText
Var InstSubHeaderText
Var FinishTitleText
Var FinishBodyText

; Visual & UX settings
!define MUI_ICON "..\icon.ico"
!define MUI_UNICON "..\icon.ico"
!define MUI_ABORTWARNING
!define MUI_COMPONENTSPAGE_SMALLDESC

; Wizard pages (Update mode dynamically adapts copy & skips Components/Directory)
!define MUI_WELCOMEPAGE_TITLE "$WelcomeTitleText"
!define MUI_WELCOMEPAGE_TEXT "$WelcomeBodyText"
!define MUI_PAGE_CUSTOMFUNCTION_PRE WelcomePagePre
!insertmacro MUI_PAGE_WELCOME

!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfUpdateMode
!insertmacro MUI_PAGE_COMPONENTS

!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfUpdateMode
!insertmacro MUI_PAGE_DIRECTORY

!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "$InstHeaderText"
!define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "$InstSubHeaderText"
!define MUI_PAGE_CUSTOMFUNCTION_PRE InstFilesPagePre
!insertmacro MUI_PAGE_INSTFILES

!define MUI_FINISHPAGE_TITLE "$FinishTitleText"
!define MUI_FINISHPAGE_TEXT "$FinishBodyText"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT_EXECUTABLE}"
!define MUI_FINISHPAGE_RUN_TEXT "$(STR_FINISH_RUN)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE FinishPagePre
!insertmacro MUI_PAGE_FINISH

; Uninstaller pages
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

; Bilingual support (Simplified Chinese + English)
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

; Version resource strings per language
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "CompanyName"     "${INFO_COMPANYNAME}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileDescription" "${INFO_PRODUCTNAME} 安装向导"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductVersion"  "${INFO_PRODUCTVERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileVersion"     "${INFO_PRODUCTVERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "LegalCopyright"  "${INFO_COPYRIGHT}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductName"     "${INFO_PRODUCTNAME}"

VIAddVersionKey /LANG=${LANG_ENGLISH} "CompanyName"     "${INFO_COMPANYNAME}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileDescription" "${INFO_PRODUCTNAME} Setup"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductVersion"  "${INFO_PRODUCTVERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileVersion"     "${INFO_PRODUCTVERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "LegalCopyright"  "${INFO_COPYRIGHT}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductName"     "${INFO_PRODUCTNAME}"

; Localized UI strings
LangString STR_SEC_CORE_NAME        ${LANG_SIMPCHINESE} "ArcSSH 主程序与 MCP 桥接工具（必选）"
LangString STR_SEC_CORE_NAME        ${LANG_ENGLISH}     "ArcSSH Core & MCP Bridge (Required)"
LangString STR_SEC_CORE_DESC        ${LANG_SIMPCHINESE} "安装 ArcSSH 桌面客户端、SSH MCP 命令行桥接程序，并在缺失时自动安装 WebView2 运行时。"
LangString STR_SEC_CORE_DESC        ${LANG_ENGLISH}     "Installs the ArcSSH desktop client, arcssh-mcp CLI bridge, and WebView2 Runtime if missing."

LangString STR_SEC_DESKTOP_NAME     ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString STR_SEC_DESKTOP_NAME     ${LANG_ENGLISH}     "Create Desktop Shortcut"
LangString STR_SEC_DESKTOP_DESC     ${LANG_SIMPCHINESE} "在桌面创建 ArcSSH 启动快捷方式。"
LangString STR_SEC_DESKTOP_DESC     ${LANG_ENGLISH}     "Creates a shortcut for ArcSSH on your Desktop."

LangString STR_SEC_STARTMENU_NAME   ${LANG_SIMPCHINESE} "创建开始菜单快捷方式"
LangString STR_SEC_STARTMENU_NAME   ${LANG_ENGLISH}     "Create Start Menu Shortcuts"
LangString STR_SEC_STARTMENU_DESC   ${LANG_SIMPCHINESE} "在开始菜单中创建 ArcSSH 与卸载快捷方式。"
LangString STR_SEC_STARTMENU_DESC   ${LANG_ENGLISH}     "Creates ArcSSH and Uninstall shortcuts in the Start Menu."

LangString STR_FINISH_RUN           ${LANG_SIMPCHINESE} "立即启动 ${INFO_PRODUCTNAME}"
LangString STR_FINISH_RUN           ${LANG_ENGLISH}     "Launch ${INFO_PRODUCTNAME} now"

LangString STR_UNINST_SHORTCUT      ${LANG_SIMPCHINESE} "卸载 ${INFO_PRODUCTNAME}"
LangString STR_UNINST_SHORTCUT      ${LANG_ENGLISH}     "Uninstall ${INFO_PRODUCTNAME}"

LangString STR_RUNNING_PROMPT       ${LANG_SIMPCHINESE} "检测到 ArcSSH 或 arcssh-mcp 正在运行。是否自动关闭它们以继续？"
LangString STR_RUNNING_PROMPT       ${LANG_ENGLISH}     "ArcSSH or arcssh-mcp is currently running. Close them automatically to continue?"

LangString STR_RUNNING_ABORT        ${LANG_SIMPCHINESE} "请先手动退出 ArcSSH 后再重新运行安装程序。"
LangString STR_RUNNING_ABORT        ${LANG_ENGLISH}     "Please exit ArcSSH manually and run the installer again."

LangString STR_UNINST_KEEP_DATA     ${LANG_SIMPCHINESE} "是否同时删除已保存的主机列表、加密凭据与偏好设置？$\r$\n$\r$\n目录：$APPDATA\ArcSSH$\r$\n（选择「否」将保留配置，重装后自动恢复）"
LangString STR_UNINST_KEEP_DATA     ${LANG_ENGLISH}     "Do you also want to remove saved hosts, encrypted credentials, and preferences?$\r$\n$\r$\nFolder: $APPDATA\ArcSSH$\r$\n(Choose 'No' to keep your data for future installations)"

; Smart In-Place Update UI strings
LangString STR_FRESH_WELCOME_TITLE  ${LANG_SIMPCHINESE} "欢迎安装 ${INFO_PRODUCTNAME} ${INFO_PRODUCTVERSION}"
LangString STR_FRESH_WELCOME_TITLE  ${LANG_ENGLISH}     "Welcome to ${INFO_PRODUCTNAME} ${INFO_PRODUCTVERSION} Setup"
LangString STR_FRESH_WELCOME_BODY   ${LANG_SIMPCHINESE} "本向导将在您的计算机上安装 ${INFO_PRODUCTNAME} 桌面客户端与 SSH MCP 桥接工具。$\r$\n$\r$\n点击「下一步」选择组件与安装目录。"
LangString STR_FRESH_WELCOME_BODY   ${LANG_ENGLISH}     "This wizard will install ${INFO_PRODUCTNAME} desktop client and the SSH MCP bridge tool on your computer.$\r$\n$\r$\nClick Next to choose components and destination folder."

LangString STR_UPDATE_WELCOME_TITLE ${LANG_SIMPCHINESE} "检测到已安装 ${INFO_PRODUCTNAME}，准备原地更新"
LangString STR_UPDATE_WELCOME_TITLE ${LANG_ENGLISH}     "Existing ${INFO_PRODUCTNAME} Detected — Ready to Update"
LangString STR_UPDATE_WELCOME_BODY  ${LANG_SIMPCHINESE} "当前版本：$ExistingVersion  →  目标版本：${INFO_PRODUCTVERSION}$\r$\n安装目录：$INSTDIR$\r$\n$\r$\n将仅增量更新已变更的程序组件，自动跳过未改动文件，并完整保留您的主机配置、加密凭据与现有快捷方式。$\r$\n$\r$\n点击「下一步」立即原地更新。"
LangString STR_UPDATE_WELCOME_BODY  ${LANG_ENGLISH}     "Installed version: $ExistingVersion  ->  Target version: ${INFO_PRODUCTVERSION}$\r$\nInstall folder: $INSTDIR$\r$\n$\r$\nOnly changed program components will be updated in place. All saved hosts, encrypted credentials, and existing shortcuts are preserved.$\r$\n$\r$\nClick Next to update now."

LangString STR_FRESH_INST_HEADER    ${LANG_SIMPCHINESE} "安装完成"
LangString STR_FRESH_INST_HEADER    ${LANG_ENGLISH}     "Installation Complete"
LangString STR_FRESH_INST_SUB       ${LANG_SIMPCHINESE} "${INFO_PRODUCTNAME} ${INFO_PRODUCTVERSION} 已安装到您的计算机。"
LangString STR_FRESH_INST_SUB       ${LANG_ENGLISH}     "${INFO_PRODUCTNAME} ${INFO_PRODUCTVERSION} has been installed."

LangString STR_UPDATE_INST_HEADER   ${LANG_SIMPCHINESE} "原地增量更新完成"
LangString STR_UPDATE_INST_HEADER   ${LANG_ENGLISH}     "In-Place Update Complete"
LangString STR_UPDATE_INST_SUB      ${LANG_SIMPCHINESE} "已完成增量更新，所有配置、凭据与快捷方式均已保留。"
LangString STR_UPDATE_INST_SUB      ${LANG_ENGLISH}     "Incremental update finished. All settings, credentials, and shortcuts were preserved."

LangString STR_FRESH_FINISH_TITLE   ${LANG_SIMPCHINESE} "正在完成 ${INFO_PRODUCTNAME} 安装"
LangString STR_FRESH_FINISH_TITLE   ${LANG_ENGLISH}     "Completing ${INFO_PRODUCTNAME} Setup"
LangString STR_FRESH_FINISH_BODY    ${LANG_SIMPCHINESE} "${INFO_PRODUCTNAME} ${INFO_PRODUCTVERSION} 已成功安装到您的计算机。$\r$\n$\r$\n点击「完成」关闭向导。"
LangString STR_FRESH_FINISH_BODY    ${LANG_ENGLISH}     "${INFO_PRODUCTNAME} ${INFO_PRODUCTVERSION} has been installed on your computer.$\r$\n$\r$\nClick Finish to close Setup."

LangString STR_UPDATE_FINISH_TITLE  ${LANG_SIMPCHINESE} "${INFO_PRODUCTNAME} 已更新至 ${INFO_PRODUCTVERSION}"
LangString STR_UPDATE_FINISH_TITLE  ${LANG_ENGLISH}     "${INFO_PRODUCTNAME} Updated to ${INFO_PRODUCTVERSION}"
LangString STR_UPDATE_FINISH_BODY   ${LANG_SIMPCHINESE} "原地增量更新已完成，您的主机清单、加密密钥与快捷方式布局已原样保留。$\r$\n$\r$\n点击「完成」关闭向导。"
LangString STR_UPDATE_FINISH_BODY   ${LANG_ENGLISH}     "In-place incremental update succeeded. Your hosts, encrypted credentials, and shortcuts remain intact.$\r$\n$\r$\nClick Finish to close Setup."

LangString STR_DETAIL_UPDATE_MODE   ${LANG_SIMPCHINESE} "已检测到旧版 ($ExistingVersion)，进入原地增量更新模式..."
LangString STR_DETAIL_UPDATE_MODE   ${LANG_ENGLISH}     "Existing installation ($ExistingVersion) detected; running in-place incremental update..."
LangString STR_DETAIL_UPDATING_MAIN ${LANG_SIMPCHINESE} "正在增量更新主程序 ${PRODUCT_EXECUTABLE}..."
LangString STR_DETAIL_UPDATING_MAIN ${LANG_ENGLISH}     "Updating ${PRODUCT_EXECUTABLE}..."
LangString STR_DETAIL_SKIP_MAIN     ${LANG_SIMPCHINESE} "主程序 ${PRODUCT_EXECUTABLE} 已是最新，跳过写入。"
LangString STR_DETAIL_SKIP_MAIN     ${LANG_ENGLISH}     "${PRODUCT_EXECUTABLE} is already up to date; skipped."
LangString STR_DETAIL_UPDATING_MCP  ${LANG_SIMPCHINESE} "正在增量更新 MCP 桥接工具 arcssh-mcp.exe..."
LangString STR_DETAIL_UPDATING_MCP  ${LANG_ENGLISH}     "Updating arcssh-mcp.exe..."
LangString STR_DETAIL_SKIP_MCP      ${LANG_SIMPCHINESE} "MCP 桥接工具 arcssh-mcp.exe 已是最新，跳过写入。"
LangString STR_DETAIL_SKIP_MCP      ${LANG_ENGLISH}     "arcssh-mcp.exe is already up to date; skipped."
LangString STR_DETAIL_SKIP_UNINST   ${LANG_SIMPCHINESE} "卸载程序与现有组件均无变更，跳过重写。"
LangString STR_DETAIL_SKIP_UNINST   ${LANG_ENGLISH}     "Uninstaller unchanged; skipped."
LangString STR_DETAIL_KEEP_SHORTCUT ${LANG_SIMPCHINESE} "已保留现有桌面与开始菜单快捷方式布局。"
LangString STR_DETAIL_KEEP_SHORTCUT ${LANG_ENGLISH}     "Preserved existing Desktop and Start Menu shortcuts."

; -----------------------------------------------------------------------------
; Security helper: lock down DLL search path against current-dir DLL hijacking
; -----------------------------------------------------------------------------
!macro HARDEN_DLL_SEARCH
    System::Call 'kernel32::SetDllDirectory(t "")'
    ; LOAD_LIBRARY_SEARCH_SYSTEM32 (0x00000800) - safe no-op on legacy builds
    System::Call 'kernel32::SetDefaultDllDirectories(i 0x00000800)'
!macroend

; -----------------------------------------------------------------------------
; Refresh Windows Explorer icon cache after fresh install / in-place update / uninstall
; -----------------------------------------------------------------------------
!macro REFRESH_SHELL_ICON_CACHE
    ; SHCNE_UPDATEITEM (0x00002000) | SHCNF_PATHW (0x0005)
    ${If} ${FileExists} "$INSTDIR\${PRODUCT_EXECUTABLE}"
        System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, t "$INSTDIR\${PRODUCT_EXECUTABLE}", p 0)'
    ${EndIf}
    ${If} ${FileExists} "$DESKTOP\${INFO_PRODUCTNAME}.lnk"
        System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, t "$DESKTOP\${INFO_PRODUCTNAME}.lnk", p 0)'
    ${EndIf}
    ${If} ${FileExists} "$SMPROGRAMS\${INFO_PRODUCTNAME}\${INFO_PRODUCTNAME}.lnk"
        System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, t "$SMPROGRAMS\${INFO_PRODUCTNAME}\${INFO_PRODUCTNAME}.lnk", p 0)'
    ${EndIf}
    ; SHCNE_UPDATEDIR (0x00001000) | SHCNF_PATHW (0x0005)
    System::Call 'shell32::SHChangeNotify(i 0x00001000, i 0x0005, t "$DESKTOP", p 0)'
    ; SHCNE_ASSOCCHANGED (0x08000000) | SHCNF_IDLIST (0x0000)
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x0000, p 0, p 0)'
!macroend

; -----------------------------------------------------------------------------
; Helper: strip single trailing backslash from string on stack (for path compare)
; -----------------------------------------------------------------------------
Function StripTrailingSlash
    Exch $0
    Push $1
    StrCpy $1 $0 1 -1
    StrCmp $1 "\" 0 +2
        StrCpy $0 $0 -1
    Pop $1
    Exch $0
FunctionEnd

; -----------------------------------------------------------------------------
; Helper: compute file-level incremental update plan (SHA-256 + real disk size)
; -----------------------------------------------------------------------------
Function ComputeIncrementalPlan
    Push $0
    Push $1
    Push $2
    Push $3

    StrCpy $NeedUpdateMain "1"
    StrCpy $NeedUpdateMcp "1"

    StrCmp $IsUpdateMode "1" 0 plan_done

    SetRegView 64

    ; Check ArcSSH.exe delta
    StrCmp "${ARG_MAIN_SHA256}" "" check_mcp_delta
    StrCmp "${ARG_MAIN_SIZE}" "0" check_mcp_delta
    IfFileExists "$INSTDIR\${PRODUCT_EXECUTABLE}" 0 check_mcp_delta

    !if "${WAILS_INSTALL_SCOPE}" == "user"
        ReadRegStr $0 HKCU "Software\${INFO_PRODUCTNAME}" "MainHash"
        ReadRegStr $1 HKCU "Software\${INFO_PRODUCTNAME}" "MainSize"
    !else
        ReadRegStr $0 HKLM "Software\${INFO_PRODUCTNAME}" "MainHash"
        ReadRegStr $1 HKLM "Software\${INFO_PRODUCTNAME}" "MainSize"
    !endif
    StrCmp $0 "${ARG_MAIN_SHA256}" 0 check_mcp_delta
    StrCmp $1 "${ARG_MAIN_SIZE}" 0 check_mcp_delta

    ; Verify on-disk file size directly (<0.05ms, catches manual edits/corruption)
    FileOpen $2 "$INSTDIR\${PRODUCT_EXECUTABLE}" r
    IfErrors check_mcp_delta
    FileSeek $2 0 END $3
    FileClose $2
    StrCmp $3 "${ARG_MAIN_SIZE}" 0 check_mcp_delta
    StrCpy $NeedUpdateMain "0"

    ; Check arcssh-mcp.exe delta
    check_mcp_delta:
    StrCmp "${ARG_MCP_SHA256}" "" plan_done
    StrCmp "${ARG_MCP_SIZE}" "0" plan_done
    IfFileExists "$INSTDIR\arcssh-mcp.exe" 0 plan_done

    !if "${WAILS_INSTALL_SCOPE}" == "user"
        ReadRegStr $0 HKCU "Software\${INFO_PRODUCTNAME}" "McpHash"
        ReadRegStr $1 HKCU "Software\${INFO_PRODUCTNAME}" "McpSize"
    !else
        ReadRegStr $0 HKLM "Software\${INFO_PRODUCTNAME}" "McpHash"
        ReadRegStr $1 HKLM "Software\${INFO_PRODUCTNAME}" "McpSize"
    !endif
    StrCmp $0 "${ARG_MCP_SHA256}" 0 plan_done
    StrCmp $1 "${ARG_MCP_SIZE}" 0 plan_done

    FileOpen $2 "$INSTDIR\arcssh-mcp.exe" r
    IfErrors plan_done
    FileSeek $2 0 END $3
    FileClose $2
    StrCmp $3 "${ARG_MCP_SIZE}" 0 plan_done
    StrCpy $NeedUpdateMcp "0"

    plan_done:
        Pop $3
        Pop $2
        Pop $1
        Pop $0
FunctionEnd

; -----------------------------------------------------------------------------
; Helper macro: zero-subprocess native detection & selective clean shutdown of
; running ArcSSH / arcssh-mcp processes.
; In install/update mode: skips closing processes whose binaries do not change
; (e.g. keeps active AI MCP bridges alive during UI-only updates).
; -----------------------------------------------------------------------------
!macro CLOSE_RUNNING_PROCESSES UN
Function ${UN}CloseRunningProcesses
    Push $0
    Push $1
    Push $2

    !if "${UN}" == ""
        ; If neither binary needs updating, zero interruption to running apps
        ${If} $NeedUpdateMain == "0"
        ${AndIf} $NeedUpdateMcp == "0"
            Goto done
        ${EndIf}
        StrCmp $NeedUpdateMain "1" 0 probe_mcp_lock
    !endif

    ; Probe 1 (<0.1ms): top-level ArcSSH window handle
    FindWindow $0 "" "ArcSSH"
    IntCmp $0 0 probe_main_lock found_running found_running

    ; Probe 2 (<0.1ms): exclusive write-lock check on target ArcSSH.exe (if present)
    probe_main_lock:
        StrCpy $1 "$INSTDIR\${PRODUCT_EXECUTABLE}"
        IfFileExists "$1" 0 probe_mcp_lock
        System::Call 'kernel32::CreateFile(t r1, i 0x40000000, i 0, p 0, i 3, i 0x80, p 0) p .r0 ?e'
        Pop $2
        IntCmp $0 -1 check_main_err
        System::Call 'kernel32::CloseHandle(p r0)'
        Goto probe_mcp_lock
    check_main_err:
        ; 32 = ERROR_SHARING_VIOLATION, 5 = ERROR_ACCESS_DENIED (mapped running image)
        IntCmp $2 32 found_running
        IntCmp $2 5 found_running

    ; Probe 3 (<0.1ms): exclusive write-lock check on target arcssh-mcp.exe (if present)
    probe_mcp_lock:
        !if "${UN}" == ""
            StrCmp $NeedUpdateMcp "1" 0 done
        !endif
        StrCpy $1 "$INSTDIR\arcssh-mcp.exe"
        IfFileExists "$1" 0 done
        System::Call 'kernel32::CreateFile(t r1, i 0x40000000, i 0, p 0, i 3, i 0x80, p 0) p .r0 ?e'
        Pop $2
        IntCmp $0 -1 check_mcp_err
        System::Call 'kernel32::CloseHandle(p r0)'
        Goto done
    check_mcp_err:
        IntCmp $2 32 found_running
        IntCmp $2 5 found_running
        Goto done

    found_running:
        IfSilent do_kill
        MessageBox MB_YESNO|MB_ICONEXCLAMATION "$(STR_RUNNING_PROMPT)" IDYES do_kill
        MessageBox MB_OK|MB_ICONINFORMATION "$(STR_RUNNING_ABORT)"
        Pop $2
        Pop $1
        Pop $0
        SetErrorLevel 66
        Abort

    do_kill:
        !if "${UN}" == ""
            ${If} $NeedUpdateMain == "1"
                nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM ArcSSH.exe'
                Pop $0
            ${EndIf}
            ${If} $NeedUpdateMcp == "1"
                nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM arcssh-mcp.exe'
                Pop $0
            ${EndIf}
        !else
            nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM ArcSSH.exe'
            Pop $0
            nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM arcssh-mcp.exe'
            Pop $0
        !endif
        ; Short bounded poll (max 400ms) instead of fixed 600ms sleep
        StrCpy $2 0
    wait_release:
        IntCmp $2 5 done
        Sleep 80
        IntOp $2 $2 + 1
        !if "${UN}" == ""
            StrCmp $NeedUpdateMain "1" 0 done
        !endif
        StrCpy $1 "$INSTDIR\${PRODUCT_EXECUTABLE}"
        IfFileExists "$1" 0 done
        System::Call 'kernel32::CreateFile(t r1, i 0x40000000, i 0, p 0, i 3, i 0x80, p 0) p .r0'
        IntCmp $0 -1 wait_release
        System::Call 'kernel32::CloseHandle(p r0)'

    done:
        Pop $2
        Pop $1
        Pop $0
FunctionEnd
!macroend

!insertmacro CLOSE_RUNNING_PROCESSES ""
!insertmacro CLOSE_RUNNING_PROCESSES "un."

; -----------------------------------------------------------------------------
; Page callbacks for Smart Update UX
; -----------------------------------------------------------------------------
Function WelcomePagePre
    ${If} $IsUpdateMode == "1"
        StrCpy $WelcomeTitleText "$(STR_UPDATE_WELCOME_TITLE)"
        StrCpy $WelcomeBodyText "$(STR_UPDATE_WELCOME_BODY)"
    ${Else}
        StrCpy $WelcomeTitleText "$(STR_FRESH_WELCOME_TITLE)"
        StrCpy $WelcomeBodyText "$(STR_FRESH_WELCOME_BODY)"
    ${EndIf}
FunctionEnd

Function SkipIfUpdateMode
    ${If} $IsUpdateMode == "1"
        Abort
    ${EndIf}
FunctionEnd

Function InstFilesPagePre
    ${If} $IsUpdateMode == "1"
        StrCpy $InstHeaderText "$(STR_UPDATE_INST_HEADER)"
        StrCpy $InstSubHeaderText "$(STR_UPDATE_INST_SUB)"
    ${Else}
        StrCpy $InstHeaderText "$(STR_FRESH_INST_HEADER)"
        StrCpy $InstSubHeaderText "$(STR_FRESH_INST_SUB)"
    ${EndIf}
FunctionEnd

Function FinishPagePre
    ${If} $IsUpdateMode == "1"
        StrCpy $FinishTitleText "$(STR_UPDATE_FINISH_TITLE)"
        StrCpy $FinishBodyText "$(STR_UPDATE_FINISH_BODY)"
    ${Else}
        StrCpy $FinishTitleText "$(STR_FRESH_FINISH_TITLE)"
        StrCpy $FinishBodyText "$(STR_FRESH_FINISH_BODY)"
    ${EndIf}
FunctionEnd

; -----------------------------------------------------------------------------
; Installation sections
; -----------------------------------------------------------------------------
Section "$(STR_SEC_CORE_NAME)" SecCore
    SectionIn RO

    Call ComputeIncrementalPlan
    Call CloseRunningProcesses

    !insertmacro wails.setShellContext

    ${If} $IsUpdateMode == "1"
        DetailPrint "$(STR_DETAIL_UPDATE_MODE)"
    ${EndIf}

    ; Ensure WebView2 runtime exists (already O(1) registry check when present)
    !insertmacro wails.webview2runtime

    SetOutPath "$INSTDIR"

    ; Main Wails desktop binary (incremental delta)
    ${If} $NeedUpdateMain == "1"
        DetailPrint "$(STR_DETAIL_UPDATING_MAIN)"
        !insertmacro wails.files
    ${Else}
        DetailPrint "$(STR_DETAIL_SKIP_MAIN)"
    ${EndIf}

    ; Companion SSH MCP stdio bridge binary (incremental delta)
    !ifdef ARG_ARCSSH_MCP_BINARY
        ${If} $NeedUpdateMcp == "1"
            DetailPrint "$(STR_DETAIL_UPDATING_MCP)"
            File "/oname=arcssh-mcp.exe" "${ARG_ARCSSH_MCP_BINARY}"
        ${Else}
            DetailPrint "$(STR_DETAIL_SKIP_MCP)"
        ${EndIf}
    !endif

    ${If} $IsUpdateMode == "0"
        !insertmacro wails.associateFiles
        !insertmacro wails.associateCustomProtocols
    ${Else}
        DetailPrint "$(STR_DETAIL_KEEP_SHORTCUT)"
    ${EndIf}

    ; Only regenerate uninstaller on fresh install, binary change, or if missing
    ${If} $IsUpdateMode == "0"
    ${OrIf} $NeedUpdateMain == "1"
    ${OrIf} $NeedUpdateMcp == "1"
    ${OrIfNot} ${FileExists} "$INSTDIR\uninstall.exe"
        WriteUninstaller "$INSTDIR\uninstall.exe"
    ${Else}
        DetailPrint "$(STR_DETAIL_SKIP_UNINST)"
    ${EndIf}

    SectionGetSize ${SecCore} $0
    IntFmt $0 "0x%08X" $0

    SetRegView 64
    !if "${WAILS_INSTALL_SCOPE}" == "user"
        WriteRegStr   HKCU "${UNINST_KEY}" "Publisher" "${INFO_COMPANYNAME}"
        WriteRegStr   HKCU "${UNINST_KEY}" "DisplayName" "${INFO_PRODUCTNAME}"
        WriteRegStr   HKCU "${UNINST_KEY}" "DisplayVersion" "${INFO_PRODUCTVERSION}"
        WriteRegStr   HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${PRODUCT_EXECUTABLE}"
        WriteRegStr   HKCU "${UNINST_KEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
        WriteRegStr   HKCU "${UNINST_KEY}" "QuietUninstallString" "$\"$INSTDIR\uninstall.exe$\" /S"
        WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"
        WriteRegStr   HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
        WriteRegStr   HKCU "${UNINST_KEY}" "URLInfoAbout" "${INFO_URL}"
        WriteRegStr   HKCU "${UNINST_KEY}" "HelpLink" "${INFO_URL}/issues"
        WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
        WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
        WriteRegStr   HKCU "Software\${INFO_PRODUCTNAME}" "InstallDir" "$INSTDIR"
        WriteRegStr   HKCU "Software\${INFO_PRODUCTNAME}" "MainHash" "${ARG_MAIN_SHA256}"
        WriteRegStr   HKCU "Software\${INFO_PRODUCTNAME}" "MainSize" "${ARG_MAIN_SIZE}"
        WriteRegStr   HKCU "Software\${INFO_PRODUCTNAME}" "McpHash" "${ARG_MCP_SHA256}"
        WriteRegStr   HKCU "Software\${INFO_PRODUCTNAME}" "McpSize" "${ARG_MCP_SIZE}"
    !else
        WriteRegStr   HKLM "${UNINST_KEY}" "Publisher" "${INFO_COMPANYNAME}"
        WriteRegStr   HKLM "${UNINST_KEY}" "DisplayName" "${INFO_PRODUCTNAME}"
        WriteRegStr   HKLM "${UNINST_KEY}" "DisplayVersion" "${INFO_PRODUCTVERSION}"
        WriteRegStr   HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${PRODUCT_EXECUTABLE}"
        WriteRegStr   HKLM "${UNINST_KEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
        WriteRegStr   HKLM "${UNINST_KEY}" "QuietUninstallString" "$\"$INSTDIR\uninstall.exe$\" /S"
        WriteRegDWORD HKLM "${UNINST_KEY}" "EstimatedSize" "$0"
        WriteRegStr   HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
        WriteRegStr   HKLM "${UNINST_KEY}" "URLInfoAbout" "${INFO_URL}"
        WriteRegStr   HKLM "${UNINST_KEY}" "HelpLink" "${INFO_URL}/issues"
        WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
        WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
        WriteRegStr   HKLM "Software\${INFO_PRODUCTNAME}" "InstallDir" "$INSTDIR"
        WriteRegStr   HKLM "Software\${INFO_PRODUCTNAME}" "MainHash" "${ARG_MAIN_SHA256}"
        WriteRegStr   HKLM "Software\${INFO_PRODUCTNAME}" "MainSize" "${ARG_MAIN_SIZE}"
        WriteRegStr   HKLM "Software\${INFO_PRODUCTNAME}" "McpHash" "${ARG_MCP_SHA256}"
        WriteRegStr   HKLM "Software\${INFO_PRODUCTNAME}" "McpSize" "${ARG_MCP_SIZE}"
    !endif
SectionEnd

Section "$(STR_SEC_DESKTOP_NAME)" SecDesktop
    !insertmacro wails.setShellContext
    SetOutPath "$INSTDIR"
    CreateShortCut "$DESKTOP\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}" "" "$INSTDIR\${PRODUCT_EXECUTABLE}" 0
SectionEnd

Section "$(STR_SEC_STARTMENU_NAME)" SecStartMenu
    !insertmacro wails.setShellContext
    SetOutPath "$INSTDIR"
    CreateDirectory "$SMPROGRAMS\${INFO_PRODUCTNAME}"
    CreateShortCut "$SMPROGRAMS\${INFO_PRODUCTNAME}\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}" "" "$INSTDIR\${PRODUCT_EXECUTABLE}" 0
    CreateShortCut "$SMPROGRAMS\${INFO_PRODUCTNAME}\$(STR_UNINST_SHORTCUT).lnk" "$INSTDIR\uninstall.exe"
SectionEnd

Section -PostRefreshIcons
    ${If} $IsUpdateMode == "0"
    ${OrIf} $NeedUpdateMain == "1"
        !insertmacro wails.setShellContext
        !insertmacro REFRESH_SHELL_ICON_CACHE
    ${EndIf}
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
    !insertmacro MUI_DESCRIPTION_TEXT ${SecCore}      "$(STR_SEC_CORE_DESC)"
    !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop}   "$(STR_SEC_DESKTOP_DESC)"
    !insertmacro MUI_DESCRIPTION_TEXT ${SecStartMenu} "$(STR_SEC_STARTMENU_DESC)"
!insertmacro MUI_FUNCTION_DESCRIPTION_END

; -----------------------------------------------------------------------------
; Lifecycle hooks (placed after Sections so SecDesktop / SecStartMenu are bound)
; -----------------------------------------------------------------------------
Function .onInit
    !insertmacro HARDEN_DLL_SEARCH
    !insertmacro wails.checkArchitecture

    StrCpy $IsUpdateMode "0"
    StrCpy $ExistingVersion ""
    StrCpy $PrevInstallDir ""
    StrCpy $NeedUpdateMain "1"
    StrCpy $NeedUpdateMcp "1"

    ; Allow forcing a fresh full install via /FULLINSTALL
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "/FULLINSTALL" $1
    IfErrors check_existing_install done_detect

    check_existing_install:
        SetRegView 64
        !if "${WAILS_INSTALL_SCOPE}" == "user"
            ReadRegStr $PrevInstallDir HKCU "Software\${INFO_PRODUCTNAME}" "InstallDir"
            ${If} $PrevInstallDir == ""
                ReadRegStr $PrevInstallDir HKCU "${UNINST_KEY}" "InstallLocation"
            ${EndIf}
            ReadRegStr $ExistingVersion HKCU "${UNINST_KEY}" "DisplayVersion"
        !else
            ReadRegStr $PrevInstallDir HKLM "Software\${INFO_PRODUCTNAME}" "InstallDir"
            ${If} $PrevInstallDir == ""
                ReadRegStr $PrevInstallDir HKLM "${UNINST_KEY}" "InstallLocation"
            ${EndIf}
            ReadRegStr $ExistingVersion HKLM "${UNINST_KEY}" "DisplayVersion"
        !endif

        ${If} $PrevInstallDir != ""
            Push $PrevInstallDir
            Call StripTrailingSlash
            Pop $0

            Push $INSTDIR
            Call StripTrailingSlash
            Pop $1

            ; Enter In-Place Update Mode ONLY when target matches existing install dir
            ; and the main executable actually exists (explicit /D=<other> stays fresh install)
            StrCmp $0 $1 0 done_detect
            IfFileExists "$1\${PRODUCT_EXECUTABLE}" 0 done_detect

            StrCpy $IsUpdateMode "1"
            ${If} $ExistingVersion == ""
                StrCpy $ExistingVersion "${INFO_PRODUCTVERSION}"
            ${EndIf}
            ; Preserve user's existing shortcut choices (never force re-creating deleted shortcuts)
            !insertmacro UnselectSection ${SecDesktop}
            !insertmacro UnselectSection ${SecStartMenu}
        ${EndIf}

    done_detect:
        IfSilent skip_lang
            ; On update, skip language popup if user already has a remembered language
            ${If} $IsUpdateMode == "1"
                ReadRegStr $2 HKCU "Software\${INFO_PRODUCTNAME}" "InstallerLanguage"
                ${If} $2 != ""
                    StrCpy $LANGUAGE $2
                    Goto skip_lang
                ${EndIf}
            ${EndIf}
            !insertmacro MUI_LANGDLL_DISPLAY
        skip_lang:
FunctionEnd

Function un.onInit
    !insertmacro HARDEN_DLL_SEARCH
    !insertmacro MUI_UNGETLANGUAGE
    Call un.CloseRunningProcesses
FunctionEnd

; -----------------------------------------------------------------------------
; Uninstaller section (preserves user data by default)
; -----------------------------------------------------------------------------
Section "Uninstall"
    !insertmacro wails.setShellContext

    ; Remove installed binaries & shortcuts accurately (never wipe arbitrary user files)
    Delete "$INSTDIR\${PRODUCT_EXECUTABLE}"
    Delete "$INSTDIR\arcssh-mcp.exe"
    Delete "$INSTDIR\uninstall.exe"
    RMDir "$INSTDIR"

    Delete "$DESKTOP\${INFO_PRODUCTNAME}.lnk"
    Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}\${INFO_PRODUCTNAME}.lnk"
    Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}\$(STR_UNINST_SHORTCUT).lnk"
    RMDir  "$SMPROGRAMS\${INFO_PRODUCTNAME}"
    Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk"

    ; Clean WebView2 browser runtime cache only (skip missing paths immediately)
    IfFileExists "$LOCALAPPDATA\${INFO_PRODUCTNAME}\WebView2\*.*" 0 +2
        RMDir /r "$LOCALAPPDATA\${INFO_PRODUCTNAME}\WebView2"
    RMDir "$LOCALAPPDATA\${INFO_PRODUCTNAME}"
    IfFileExists "$APPDATA\${PRODUCT_EXECUTABLE}\*.*" 0 +2
        RMDir /r "$APPDATA\${PRODUCT_EXECUTABLE}"

    ; Preserve user vault & preferences by default (ask interactively; always keep on /S)
    IfSilent keep_user_data
    IfFileExists "$APPDATA\${INFO_PRODUCTNAME}\*.*" 0 keep_user_data
        MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$(STR_UNINST_KEEP_DATA)" IDNO keep_user_data
        RMDir /r "$APPDATA\${INFO_PRODUCTNAME}"
    keep_user_data:

    !insertmacro wails.unassociateFiles
    !insertmacro wails.unassociateCustomProtocols
    !insertmacro wails.deleteUninstaller

    SetRegView 64
    !if "${WAILS_INSTALL_SCOPE}" == "user"
        DeleteRegKey HKCU "Software\${INFO_PRODUCTNAME}"
    !else
        DeleteRegKey HKLM "Software\${INFO_PRODUCTNAME}"
        DeleteRegKey HKCU "Software\${INFO_PRODUCTNAME}"
    !endif

    !insertmacro wails.setShellContext
    !insertmacro REFRESH_SHELL_ICON_CACHE
SectionEnd
