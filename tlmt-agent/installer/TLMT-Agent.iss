; Script Inno Setup pour créer un installateur Windows simple de TLMT Windows Agent
; Prérequis : compiler d'abord dist\TLMT-Agent.exe via build_windows.bat

[Setup]
AppId={{8F54A3E2-7B9E-4B61-A531-91F38A0E2C11}
AppName=TLMT Windows Agent
AppVersion=1.0.0
AppPublisher=TLMail Tracking
DefaultDirName={localappdata}\Programs\TLMT-Agent
DefaultGroupName=TLMT Windows Agent
PrivilegesRequired=lowest
OutputDir=..\dist\installer
OutputBaseFilename=TLMT-Agent-Setup-1.0.0
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
DisableProgramGroupPage=yes

[Languages]
Name: "french"; MessagesFile: "compiler:Languages\French.isl"

[Files]
Source: "..\dist\TLMT-Agent.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\config.example.json"; DestDir: "{localappdata}\TLMT-Agent"; DestName: "config.json"; Flags: onlyifdoesntexist uninsneveruninstall

[Icons]
Name: "{autoprograms}\TLMT Windows Agent"; Filename: "{app}\TLMT-Agent.exe"
Name: "{autodesktop}\TLMT Windows Agent"; Filename: "{app}\TLMT-Agent.exe"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Créer un raccourci sur le Bureau"; Flags: unchecked

[Run]
Filename: "{app}\TLMT-Agent.exe"; Description: "Lancer TLMT Windows Agent"; Flags: nowait postinstall skipifsilent

[Registry]
; L'application gère son démarrage automatique au premier lancement.
; Cette entrée est supprimée proprement à la désinstallation.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "TLMT Windows Agent"; ValueData: """{app}\TLMT-Agent.exe"" --config ""{localappdata}\TLMT-Agent\config.json"""; Flags: uninsdeletevalue
