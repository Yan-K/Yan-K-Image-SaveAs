<p align="center"><img src="extension/icons/128.png" width="96" alt=""></p>

<h1 align="center">Yan-K Image SaveAs</h1>

<p align="center">Alt + click any image to save it at original quality.<br>Works on Edge, Chrome and Firefox, including the sites where other image savers do nothing.</p>

<p align="center"><img src="docs/hotkey.png" width="820" alt="Alt + click on an image hidden under an overlay: the image is outlined in green and saved"></p>

## Features

- **One-click saving.** Hold the hotkey and click an image. A green outline means it was saved, a red one means it failed.
- **It finds hidden images.** Images behind transparent overlays (X/Twitter, Instagram), CSS backgrounds, `<canvas>`, `blob:` images, shadow DOM and iframes all work.
- **Original quality on social sites.** X/Twitter (`name=orig`), Pinterest (`/originals/`), Reddit (`i.redd.it`), Bluesky (full size), Plurk (full-size photos and avatars), Wikimedia (no thumbnails), and Mastodon and Misskey on any server (the file behind the preview). An image that links straight to an image file saves the linked one. Instagram and Facebook use signed URLs, so the largest size the page offers is saved.
- **Two hotkeys.**
  - Quick save (default `Alt + Left click`) saves straight to your download folder.
  - Choose where to save (default `Ctrl + Alt + Left click`) opens the Save As dialog first.
  - Either one can be any left, middle or right click with modifiers, and each can be turned off.
- **Convert while saving.** From the right-click menu, save as the original, JPG, PNG, WebP or PDF. You can also set the format the quick-save hotkey uses.
- **Save every image as a ZIP.** Pick images from a grid, filter by size, choose a format and download one ZIP.
- **Organise your downloads.**
  - Choose the browser's default folder or a custom subfolder.
  - Add a prefix and a suffix to file names, using date, time, site and page-title tokens.
  - A live preview shows the final name.
- **Hotlink-protected images.** When a server refuses the download, the extension fetches the image again with the page as referrer.
- **20 languages.** The browser's language is used by default, and you can pick another from the settings. English, 繁體中文, 简体中文, 日本語, 한국어, Español, Français, Deutsch, Italiano, Português (Brasil), Русский, Українська, Polski, Nederlands, Türkçe, Tiếng Việt, ไทย, Bahasa Indonesia, العربية and हिन्दी.

<p align="center">
  <img src="docs/zip.png" width="600" alt="Save all images as ZIP picker">
  &nbsp;
  <img src="docs/settings.png" width="220" alt="Settings popup">
</p>

## Install

### Edge and Chrome

- [Chrome Web Store](https://chromewebstore.google.com/detail/yan-k-image-saveas/bnliimbbbgffenenegbcnfmlohhflcin)
- [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/yank-image-saveas/bbdcbhndjaoindgeidnmploeghjkcpce)

To install from the zip instead:

1. Download `Yan-K-Image-SaveAs-v….zip` from the [latest release](https://github.com/Yan-K/Yan-K-Image-SaveAs/releases/latest) and unzip it.
2. Open `edge://extensions` (or `chrome://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the unzipped folder.
5. Optional: pin the extension to open its settings with one click.

You can also clone this repository and load the `extension` folder directly.

### Firefox

Firefox 140 or later. Firefox only keeps unsigned extensions until it restarts, so this is for trying it out:

1. Download `Yan-K-Image-SaveAs-v…-firefox.zip` from the [latest release](https://github.com/Yan-K/Yan-K-Image-SaveAs/releases/latest).
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select the zip.

## Building

`python build.py` writes both packages to `dist/`. The `extension` folder is the Edge and Chrome version. The Firefox package uses the same files with a different manifest, because Firefox runs the background as a page instead of a service worker.

## Usage

| Action | How |
| --- | --- |
| Save an image | `Alt + Left click` on it |
| Save and choose where | `Ctrl + Alt + Left click` on it |
| Save as JPG / PNG / WebP / PDF | Right-click the image and pick a format from the extension's menu |
| Save every image on the page | Right-click → **Save all images as ZIP…**, or use the button in the toolbar popup |
| Change hotkeys, format, folder or file names | Click the toolbar icon |

To record a new hotkey, click its box, then hold your modifier keys and click inside the box. A plain left or right click needs at least one modifier. A middle click works on its own.

### File name tokens

Click the prefix or suffix field to see the tokens. Click a token to insert it, or type your own text around it.

| Token | Example |
| --- | --- |
| `{date}` | `2026-12-04` |
| `{time}` | `15-30-05` |
| `{YYYY}` `{YY}` `{MM}` `{DD}` | `2026` `26` `12` `04` |
| `{hh}` `{mm}` `{ss}` | `15` `30` `05` |
| `{site}` | `x.com` |
| `{title}` | the page title, shortened to 60 characters |

For example, a prefix of `{site}_` and a suffix of `_{date}` turn `photo.jpg` into `x.com_photo_2026-12-04.jpg`.

## Notes

- **Custom folders.** Browsers only let extensions save inside the download folder, so a custom folder is a subfolder there. To save anywhere else, use the "choose where to save" hotkey.
- **Pages where extensions can't run.** Browser pages (`edge://`, `chrome://`, `about:`) and the extension stores block all extensions.
- **Privacy.** No analytics and no remote servers. The only requests the extension makes are for the images you save. Settings are kept in your browser's synced storage.

## License

[MIT](LICENSE)
