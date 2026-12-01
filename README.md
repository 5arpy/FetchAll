# FetchAll

A free browser extension that saves the video, audio, images and files on the page you are on.
It works on your computer: no accounts, no ads, no tracking, no paid tiers.

## Install

1. Press **Code**, then **Download ZIP** on this page, and unzip it into a folder you will keep.
2. **Chrome, Edge, Brave:** open `chrome://extensions`, switch on **Developer mode**, press **Load unpacked** and pick that folder.
3. **Firefox 128 or newer (not tested yet):** open `about:debugging#/runtime/this-firefox`, press **Load Temporary Add-on** and pick `manifest.json`. It is removed when Firefox closes. If Firefox asks you to allow access to all websites, FetchAll needs it to see the media a page loads.

To update, replace the folder's files with a new download and press reload on the extensions page.

## Where files go

Files go to your Downloads folder, inside `FetchAll`.

**If your browser asks where to save every file** (Brave does by default), no extension can switch that off, but you can:

- **Simplest:** switch off **Ask where to save each file before downloading** in the browser's download settings. In Brave, the FetchAll panel has a button that opens them. This applies to all your downloads.
- **Chrome and Edge, to keep it asking for other downloads:** press **Choose folder** in the panel. FetchAll then writes straight into that folder.
- **Brave, to keep it asking for other downloads:** open `brave://flags/#file-system-access-api`, set it to **Enabled**, relaunch, then choose a folder in FetchAll's Settings.
- **Firefox:** only the first way, in its own download settings.

About a chosen folder: the browser does not accept Downloads itself, so pick or make a folder inside it, and choose **Allow on every visit** if asked.
For files saved this way, History has no **Open** or **Show in folder**, and the page has to stay open until the download finishes.
Program files still go through the browser.

## Use

Click the toolbar icon, or press Alt+Shift+F. Help is in the panel.

- **Videos:** videos and audio the page plays, including HLS and plain on-demand DASH: choose quality and sound, save subtitles or a part, record a live HLS stream.
- **Files:** images, documents, archives and links; find look-alike pictures, pack as ZIP.
- **Queue:** download later or in batches; rename items or number a whole batch under one name; pause, reorder, start later.
- **History:** what you saved: search, tag, check a file's SHA-256, export and import.
- **More:** save the page itself (HTML, Markdown, EPUB, PDF, MHTML, WARC, WACZ), text and tables, notes and citations, followed feeds, self-test, privacy.

Alt+Shift+S saves the main video. In the address bar, type `fa`, a space, then paste a link to queue it. Some tools are not available in every browser.

## Limits

DRM and encrypted streams are never downloaded. Download only what you have the right to keep.
FetchAll does not copy or store your cookies or sign-in headers, so some streams that need them will not download.

## Privacy

Requests go to the sites that host a page's media: stream lists and the size of a few stream pieces, or the pieces themselves when the server will not give a size (to show qualities and sizes, can be switched off), what you choose to save, and feeds you follow.
A check for a new version is off unless you switch it on or press the button; it asks `api.github.com`.

## Licence

FetchAll is released under the GNU General Public License, version 3 (see `LICENSE`).
The bundled libraries in `vendor/` keep their own Apache 2.0 licence (see `vendor/THIRD-PARTY-NOTICES.txt`).
