# Mercek

A photo editor that works with your own Higgsfield account. Select an object with a click and remove, replace or recolour it, split a photo into layers, change the background or the scene, extend the frame, change printed text and turn a photo into a video, with reference images and an end frame of your choice. Every paid button shows the real credit price before you press it. The interface is in Turkish.

*[Türkçe README](README.tr.md)*

<p align="center">
  <img src="docs/editor.webp" width="820" alt="Mercek with an object selected and the price on the remove button">
</p>

## Install

You need a [Higgsfield](https://higgsfield.ai) account with credits.

1. Download the file for your system from [Releases](https://github.com/yusufipk/mercek/releases/latest):

   | System | File |
   |---|---|
   | Windows | `mercek-…-windows-x64.exe` |
   | macOS, Apple silicon (M1 and later) | `mercek-…-macos-arm64.tar.gz` |
   | macOS, Intel | `mercek-…-macos-x64.tar.gz` |
   | Linux | `mercek-…-linux-x64.tar.gz` (or `linux-arm64`) |

2. Start it.
   - **Windows:** double-click the `.exe`. If SmartScreen stops it, click "More info", then "Run anyway".
   - **macOS:** double-click the `.tar.gz` to unpack it, then double-click `mercek` in the new folder. The first time macOS refuses because the program is not signed by Apple: open System Settings, Privacy & Security, and click "Open Anyway" next to the message about mercek.
   - **Linux:** unpack it and run the program (on an ARM machine `arm64` takes the place of `x64`):

     ```sh
     tar xzf mercek-*-linux-x64.tar.gz
     ./mercek-*-linux-x64/mercek
     ```

3. Your browser opens at http://127.0.0.1:5199. Click "Higgsfield'e bağlan" in the panel at the bottom left and sign in to Higgsfield. That is all.

Keep the window that opened with it while you work; closing it stops Mercek. Your sign-in stays on your computer only (in `%LOCALAPPDATA%\Mercek`, `~/Library/Application Support/Mercek` or `~/.local/state/mercek`, `$XDG_STATE_HOME/mercek` when that is set), and every credit spent comes from your own account.

## Run from source

With [Bun](https://bun.sh) installed:

```sh
bun install
bun run build
bun run start
```

## Development

The dev setup runs everything in Podman:

```sh
podman build -t localhost/mercek-dev -f dev/Containerfile dev
dev/rebuild.sh     # typecheck and build dist/mercek.html
dev/start.sh       # run it as a user service on 127.0.0.1:5199
tests/run.sh direct   # also: csp, content, cancel, harness, local
dev/release.sh     # build the release downloads into release/
```

The tests run against an instance of their own with a mock backend, made-up prices and stamped test images, so they never touch a real account.

## How it works

The editor is one page, `dist/mercek.html`. A small local server (`dev/server.ts`) serves it, holds your Higgsfield sign-in and passes the page's calls to Higgsfield's MCP server. The image and video model can be chosen; `src/app/models.ts` lists the ones on offer, each written from its schema in Higgsfield's catalogue. Only parameters a model declares are sent, and an edit a model cannot do (a masked edit, a transparent cutout, extending a clip) is refused with the reason before a price is asked. When the page cannot reach Higgsfield's files directly (`?csp=1`), pixels travel through `sandbox_exec` and `src/hf/helper.py` in your Higgsfield sandbox, which also runs OpenCV GrabCut for object selection.

Mercek started as a Claude artifact; that route is no longer maintained, though its code is still there and still tested.

## Not yet verified

- The macOS, Windows and Linux arm64 programs were built on Linux and have not been started on those systems. The Linux x64 one has.
- Every model except Nano Banana 3 and Happy Wan. Their request shapes come from the catalogue and their price quotes were accepted, but a quote does not prove a request generates. Ideogram's mask is sent inverted because its catalogue entry says black is the area to edit.
- On Nano Banana 3 the transparent cutout, masked edits, removal and frame expansion have run at 1K and 2K (the expand frame has to be opaque). The one masked edit sent at 4K failed with valid inputs and no reason given. Still open there: the text settle prompt, naming the objects to separate, references on an expansion, `aspect_ratio: auto`, SVG output and Turkish text.
- Happy Wan's generate (with an end frame), edit and extend modes, and on every video model a clip with reference images or with an uploaded end frame. Where a model takes either frames or references (Happy Wan, Wan 3.0, MAGI-2 and, as sent here, Kling), the photo goes as the first reference, so the clip may not open on it exactly.

A regional edit blends over a narrow band around the selection; pixels beyond that band stay identical. Four options at 4K can exhaust canvas memory on a phone.

## License

GPL-3.0-or-later, see [LICENSE](LICENSE).
