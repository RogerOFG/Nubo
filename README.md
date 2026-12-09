# Nubo

A small **island at the top of your screen** for Windows: it shows your Claude
Code sessions (and other coding agents), lets you approve their permissions,
and holds music, lyrics, quick texts, tasks and notes.

> **Nubo is a fork of [Coucou](https://github.com/Louis-CFM/coucou) by Louis
> Raillé** (MIT License). Most of the code is his work. See
> [NOTICE.md](NOTICE.md) for the attribution and for what this repository does
> not include.

## What this fork adds

- **Spotify lyrics**, synced from [LRCLIB](https://lrclib.net), [LRC.RED](https://lrc.red) when configured,
  or [Unison](https://unison.betterlyrics.org): one line in the compact island and a lyrics view in the
  Spotify card. A speech-bubble button turns them on and off. With no lyrics,
  sound bars that follow Spotify's loudness.
- **Quick texts**: cards that copy a text to the clipboard with one click.
- **Tasks and notes**, with a time to be reminded at (once, or every day).
- **Task alarms** with an animated Nubo, a 15-second reading period, a persistent
  compact reminder and buttons to complete or snooze for 5 or 10 minutes.
- **Notification history**, grouped by agent with filters and read status.
- **Configuration backups**: export and import preferences, tasks, notes and quick
  texts from Settings without copying credentials or histories.
- **Terminal for new sessions**: Windows Terminal, PowerShell, CMD or Warp
  (Warp is best effort).
- **Swipe sideways** with two fingers to move between the tabs, round the ends.
- Claude Desktop can be the main tool; the slimmer compact island; the plan
  gauge in the middle; updates that look at **this** repository's releases.

## Install

Download the installer from [Releases](https://github.com/RogerOFG/Nubo/releases).
Windows releases may be unsigned. Windows can show an unknown publisher or
block the installer depending on the computer's security settings. See
[Windows release verification](SECURITY.md#windows-release-verification) to
check the installer's SHA-256.

## Build

You need Node.js, Rust (MSVC) and the Visual Studio *C++ build tools*.

```powershell
npm ci
npm run tauri -- dev
npm run tauri -- build --bundles nsis -- --locked
```

To enable LRC.RED, set `NUBO_LRC_RED_CONTACT` to a public project contact email
when building Nubo or in its environment at launch. LRC.RED receives this
address in the identifying HTTP header its API requires.

## Updates

The app asks `https://api.github.com/repos/RogerOFG/Nubo/releases` for tags
named `windows-vX.Y.Z` with the installer attached as
`Nubo-Windows-X.Y.Z-setup.exe`. It checks the downloaded installer's SHA-256
against GitHub's release digest before starting it.

### Microsoft Store package

The Windows SDK's MakeAppx tool can package the x64 release as an MSIX.
Run the following PowerShell command from the repository root to build and
verify a development package.

```powershell
.\scripts\pack-msix-windows.ps1
```

The script builds Nubo and the agent relay, then packs and verifies them in
`target\msix`. For a Store submission, use the reserved app name and copy
the three product identity values from Partner Center into this command.

```powershell
.\scripts\pack-msix-windows.ps1 -Store -DisplayName 'Nubo' `
  -IdentityName '<Package/Identity/Name>' `
  -Publisher '<Package/Identity/Publisher>' `
  -PublisherDisplayName '<Package/Properties/PublisherDisplayName>'
```

Pick **Free** in Partner Center. Microsoft Store signs and updates the
published MSIX. In the MSIX build, startup is opt-in from Windows Settings.
The MSIX version adds one to the app's major version and sets the fourth
component to zero, so Nubo 0.5.14 has the package version 1.5.14.0.

Before submission, test install and uninstall on a clean Windows VM with
WebView2, confirm that Claude Code can invoke the staged relay from outside
the package, and run Windows App Certification Kit. Check the startup
toggle, notifications, file drag and drop, and whether settings from the
GitHub build are picked up as intended. The Store listing also needs a
public privacy policy, screenshots and the age rating questionnaire.
See [Microsoft's MSIX readiness checklist](https://learn.microsoft.com/en-us/windows/apps/publish/store-readiness-checklist).

## Privacy

No telemetry and no account. Only when lyrics are enabled, Nubo asks LRCLIB
and, if needed, LRC.RED or Unison for the song's synced lyrics. See the
[privacy policy](https://rogerofg.github.io/Nubo/en/privacy.html) for the metadata sent.
Quick texts, tasks and meeting transcripts
are stored on your computer. Notetaker transcribes locally. If you request a
Claude summary or enable automatic Claude summaries, Nubo sends the transcript
text to the configured Anthropic endpoint using your key. The meeting audio is
not sent for summarization.

## License

MIT, as the original: see [LICENSE](LICENSE). The original's name, Mochi, icon
and sounds are **not** under it and are not included.
