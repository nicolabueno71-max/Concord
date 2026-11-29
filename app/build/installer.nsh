!macro customInstall
  ; atualiza o cache de ícones do Windows para o ícone do Klap aparecer na busca e no Menu Iniciar
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
  nsExec::Exec '"$SYSDIR\ie4uinit.exe" -show'
!macroend
