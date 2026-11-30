# FetchAll

A free browser extension that saves the video, audio, images and files on the page you are on.
Everything runs on your computer: no accounts, no ads, no tracking.

## Install

1. Press **Code**, then **Download ZIP** on this page, and unzip it into a folder you will keep.
2. **Chrome, Edge, Brave:** open `chrome://extensions`, switch on **Developer mode**, press **Load unpacked** and pick that folder.
3. **Firefox 128 or newer (not tested yet):** open `about:debugging#/runtime/this-firefox`, press **Load Temporary Add-on** and pick `manifest.json`. It is removed when Firefox closes.

To update, replace the folder's files with a new download and press reload on the extensions page.

If your browser asks where to save every file, switch off that option in the browser's download settings.

## Use

Click the toolbar icon, or press Alt+Shift+F.

- **Media:** videos and audio the page plays, including HLS and plain DASH streams, with a choice of quality.
- **Files:** images, documents, archives and links; save the whole page (Chrome only).
- **Queue:** download later or in batches.
- **History:** what you saved, searchable.

## Limits

DRM and encrypted streams are never downloaded. Download only what you have the right to keep.
The only network requests are for the media and files you choose.

## Licence

FetchAll is released under the GNU General Public License, version 3 (see `LICENSE`).
The bundled libraries in `vendor/` keep their own Apache 2.0 licence (see `vendor/THIRD-PARTY-NOTICES.txt`).
