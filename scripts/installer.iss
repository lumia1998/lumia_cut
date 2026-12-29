; LumiaCut Windows x64 Installer Script (Inno Setup 6)

#ifndef MyAppVersion
  #define MyAppVersion "0.0.1"
#endif
#ifndef MyNumericVersion
  #define MyNumericVersion "0.0.1.0"
#endif
#ifndef MyRepoRoot
  #define MyRepoRoot ".."
#endif
#ifndef MySourceDir
  #define MySourceDir "..\release\LumiaCut"
#endif
#ifndef MyOutputDir
  #define MyOutputDir "..\release\installer"
#endif

[Setup]
AppId={{D6C8A530-9E2E-4E91-9A2E-8C2F4E3F1A7B}
AppName=LumiaCut
AppVersion={#MyAppVersion}
AppVerName=LumiaCut {#MyAppVersion}
AppPublisher=LumiaCut
AppPublisherURL=https://github.com/lumia1998/lumia_cut
AppSupportURL=https://github.com/lumia1998/lumia_cut/issues
AppUpdatesURL=https://github.com/lumia1998/lumia_cut/releases
DefaultDirName={autopf}\LumiaCut
DefaultGroupName=LumiaCut
AllowNoIcons=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
#if VER >= 0x06030000
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#else
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
#endif
OutputDir={#MyOutputDir}
OutputBaseFilename=LumiaCut-{#MyAppVersion}-win-x64-Setup
SetupIconFile={#MyRepoRoot}\apps\desktop\assets\lumiacut.ico
UninstallDisplayIcon={app}\LumiaCut.exe
UninstallDisplayName=LumiaCut
VersionInfoVersion={#MyNumericVersion}
VersionInfoProductName=LumiaCut
VersionInfoProductVersion={#MyAppVersion}
VersionInfoCompany=LumiaCut
VersionInfoDescription=LumiaCut Windows Installer
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
DiskSpanning=no
Compression=lzma2/fast
SolidCompression=yes
LZMAUseSeparateProcess=yes
LZMADictionarySize=32768
LZMANumBlockThreads=4

[Languages]
#ifdef HasChineseIsl
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
#endif
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#MySourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\LumiaCut"; Filename: "{app}\LumiaCut.exe"
Name: "{autodesktop}\LumiaCut"; Filename: "{app}\LumiaCut.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\LumiaCut.exe"; Description: "{cm:LaunchProgram,LumiaCut}"; Flags: nowait postinstall runasoriginaluser skipifsilent
Filename: "{app}\LumiaCut.exe"; Flags: nowait runasoriginaluser; Check: ShouldRelaunchAfterSilent

[Code]
function ShouldRelaunchAfterSilent(): Boolean;
begin
  Result := WizardSilent and (ExpandConstant('{param:LUMIARELAUNCH|0}') = '1');
end;
