LucaMusic for iPhone - Build & Sideload Guide
=============================================

What is inside D:\Creations\LucaMusicIphone:
- www/               : iPhone-optimized frosted glass frontend + on-device YouTube & LRCLIB engine (zero server needed)
- ios/               : Ready-to-compile Xcode project with background audio, Lock Screen controls, and LucaMusic icon
- .github/workflows/ : Free GitHub Actions macOS workflow that compiles LucaMusic.ipa

Step 1: Build LucaMusic.ipa for Free (No Mac Required)
1. Create a free GitHub account / new repository on https://github.com/new (Private or Public).
2. Upload the contents of D:\Creations\LucaMusicIphone (excluding node_modules and lucamusic_library.json - git push or GitHub upload).
3. On GitHub, open the "Actions" tab -> "Build LucaMusic iOS IPA" -> click "Run workflow" (or let push trigger it).
4. Wait ~3 minutes, then download "LucaMusic-iOS-IPA" at the bottom of the finished workflow run and unzip it to get LucaMusic.ipa.

Step 2: Install onto Your iPhone (Plug In Once)
Option A - SideStore (recommended; auto-refreshes over Wi-Fi on your phone without PC):
- Follow https://sidestore.io once with your iPhone plugged into Windows (you already have iTunes installed).
- Send LucaMusic.ipa to your iPhone (iCloud Drive / AirDrop / Files), open it in SideStore, and tap Install.

Option B - Sideloadly on Windows:
- Download Sideloadly on Windows, plug in your iPhone, drag LucaMusic.ipa into Sideloadly, enter your Apple ID + 2FA, and click Start.
- Note: Free Apple IDs require re-signing every 7 days.

Step 3: Bring Over Your Desktop Liked Songs
- Copy D:\Creations\LucaMusicIphone\lucamusic_library.json to your iPhone (Files / iCloud Drive / email to self).
- Open LucaMusic on your iPhone -> tap "Import" under Liked Songs -> select lucamusic_library.json.
