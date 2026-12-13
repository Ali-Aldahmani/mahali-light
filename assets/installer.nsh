; Bytecra POS — NSIS additions (electron-builder include).
; Data lives in C:\ProgramData\BytecraPOS (electron/lib/paths.js), never in
; the install folder, so updates and reinstalls keep the shop's data.

!macro customInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "Bytecra POS requires Windows 10 or later." /SD IDOK
    Abort
  ${EndIf}
!macroend

!macro customInstall
  SetShellVarContext all
  CreateDirectory "$APPDATA\BytecraPOS"
  ; The app runs as the signed-in Windows user; let any user on this PC run
  ; the server (BUILTIN\Users = S-1-5-32-545, modify, inherited).
  nsExec::ExecToLog 'icacls "$APPDATA\BytecraPOS" /grant *S-1-5-32-545:(OI)(CI)M /T /Q'
  ; Tills reach the server over the shop network (HTTPS 443 / fallback 8443,
  ; HTTP 80 redirect). Private/domain networks only, never public Wi-Fi.
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Bytecra POS"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="Bytecra POS" dir=in action=allow protocol=TCP localport=80,443,8443 profile=private,domain'
  ; Tills find the server by UDP broadcast (electron/lib/discovery.js).
  ; Same rule name, so the delete above/below removes both.
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="Bytecra POS" dir=in action=allow protocol=UDP localport=41730 profile=private,domain'
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Bytecra POS"'
  ; Updates also run the uninstaller: never touch data then.
  ${IfNot} ${isUpdated}
    SetShellVarContext all
    ; /SD IDNO: a silent uninstall (/S, IT scripts, CI) keeps the data and
    ; does not wait for a click nobody can make.
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "Also DELETE this shop's database, backups and license from this PC?$\r$\n$\r$\nChoose No to keep them (recommended). This cannot be undone." /SD IDNO IDYES removeData IDNO skipData
    removeData:
      RMDir /r "$APPDATA\BytecraPOS"
    skipData:
  ${EndIf}
!macroend
