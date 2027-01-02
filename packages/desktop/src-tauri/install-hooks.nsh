; Node 及完整许可证随安装包分发；进程检查交给 Tauri 的标准安装器。
; 不按名称强杀进程、不删除其它服务的锁、不覆盖已有配置。
; currentUser 安装器不提权。静默/被动模式不能等待 UAC，缺少权限时由启动自检处理。
!macro OFM_FIREWALL ACTION
  Push $0
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" ${ACTION} --quiet' $0
  ${Else}
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" ${ACTION}' $0
  ${EndIf}
  ClearErrors
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  CreateDirectory "$PROFILE\.our-free-model"
  !insertmacro OFM_FIREWALL --ofm-firewall-install
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro OFM_FIREWALL --ofm-firewall-remove
  ${EndIf}
!macroend
