# Underleaf

A local, Overleaf-style LaTeX editor for macOS: file tree, editor and live PDF side by side, compiled
with your own TeX installation. No account, no subscription, your files stay where they are.

## Features

- **Visual Editor, like Overleaf's.** Switch between *Code Editor* and *Visual Editor*: headings,
  bold/italic, lists, math (KaTeX), figures (PNG, JPG, SVG and PDF), tables, citations and
  cross-references render in place, while the file stays plain LaTeX. Letters and CVs read like the
  page too: font groups such as `{\bfseries\large Name}` show bold and large, spacing commands
  (`\vspace`, `\\`, `\par`) disappear, `\hfill` right-aligns dates, simple commands of your own are
  drawn as they print, and comments become quiet notes.
  Click anything to edit its source. Enter continues a list, and deleting text never leaves half a
  command behind. A formatting toolbar inserts headings, lists, math, links, references, figures and
  tables.
- **Projects are folders.** Open any folder, or start from a template: article, paper with
  bibliography, thesis with chapters, Beamer slides, problem set, letter.
- **Compile like Overleaf.** `latexmk` with pdfLaTeX, XeLaTeX or LuaLaTeX; Underleaf picks the
  right one unless you choose it yourself, and BibTeX/Biber run automatically. Auto-compile after
  you stop typing, or press ⌘S / ⌘↵. "Recompile from scratch" clears the cache. For long documents,
  *Draft mode* (Settings → Advanced build options) gives a quick preview without the bibliography.
- **A folder of documents works.** If the open file is a complete document (a CV, a cover letter),
  Recompile builds that file; otherwise it builds the project's main file. `% !TEX program` and
  `% !TEX root` are followed, and files that load `fontspec` switch to XeLaTeX on their own.
- **Save PDF.** One click puts the finished PDF next to your .tex file, ready to send. To have that
  happen after every compile without errors, turn on *Save the PDF next to the .tex file
  automatically* under Settings → Advanced build options.
- **Your work is safe.** Edits save themselves, also when you switch projects, close the window or
  quit. If another program changed a file you are editing, Underleaf asks which version to keep
  instead of overwriting either one. Older text encodings and Windows line endings stay as they are.
- **Careful with downloaded projects.** A LaTeX project can contain scripts that run programs on
  your Mac. Underleaf asks before it runs a project's own build scripts; only say yes if you trust
  where the project came from.
- **Readable errors.** Each problem becomes a clickable card that explains in plain words what is
  wrong and how to fix it, and its line is underlined in the editor. F8 jumps to the next one. While
  something is broken, the last PDF that worked stays visible, marked *Outdated*.
- **PDF viewer.** Search in the PDF (⌥⌘F), zoom, fit to width or whole page, jump to a page, dark
  pages, selectable text, clickable links and cross-references (with a way back), export, open in
  Preview.
- **SyncTeX.** Double-click the PDF to jump to the source; ⌘J shows the cursor's spot in the PDF.
- **Smart editing with [texlab](https://github.com/latex-lsp/texlab)** (included in the app). Completion of commands,
  environments, `\ref` labels (with their numbers), `\cite` keys and file names; hover previews of
  citations and labels; go to definition (F12), find references (⇧F12), rename (F2), format
  (⇧⌥F); optional chktex style hints.
- **Spell checking** with macOS dictionaries, LaTeX-aware (skips commands, math, labels), in each
  document's language: the one it declares with babel or polyglossia, otherwise detected from its
  text. Right-click for suggestions.
- **Find your way around.** ⌘P opens any file or section by typing part of its name (start with `@`
  to see sections only). The outline can follow a thesis through all its chapter files, and search
  and replace works across the whole project.
- **Status bar.** Shows the word count of the file or your selection, the spelling language (click
  to change it) and what the compiler is doing. Click the word count for the whole project (texcount).
- **Versions.** Save a version of your work whenever you like, see what changed, undo the changes in
  a single file, and sync with GitHub. It is plain Git: commit, stage, push and pull.
- **Light and dark themes**, following macOS by default.

## Install (for friends)

Underleaf runs on any Mac with macOS 13 (Ventura) or newer, Intel or Apple chip.

1. **Install MacTeX**, the LaTeX system Underleaf uses to build PDFs. It's free and about 5 GB:
   download `MacTeX.pkg` from [tug.org/mactex](https://tug.org/mactex/) and install it.
2. **Download Underleaf**: open the [latest release](../../releases/latest) and download
   `Underleaf-<version>.dmg`.
3. **Install it**: open the DMG and drag **Underleaf** into **Applications**.
4. **Open it the first time.** Underleaf is free and not registered with Apple, so macOS blocks
   it at first with a message like *"Apple could not verify Underleaf"*. Click **Done**, then:
   - open **System Settings → Privacy & Security**, scroll down to *"Underleaf was blocked…"*,
     click **Open Anyway** and confirm with your password.

   On macOS 14 or older you can instead right-click the app in Applications and choose **Open**.
   After that it opens normally. (Alternatively, run
   `xattr -dr com.apple.quarantine /Applications/Underleaf.app` in Terminal once.)

That's it: click **New project** or open any folder with `.tex` files. Everything else
(texlab for smart completion, the spell checker) is built into the app.

## Build from source

Requirements: macOS 13+, [MacTeX](https://tug.org/mactex/), Node.js 22.18+ and Xcode Command Line
Tools (`xcode-select --install`, for `swiftc`).

```bash
npm install
npm run package          # quick build for this Mac: dist/mac*/Underleaf.app
npm run dist             # universal DMG for Intel + Apple Silicon: dist/Underleaf-<version>.dmg
```

`npm run native` (part of every build) compiles the spell-check helper and downloads texlab
5.26.0 for both chip types, verifying it against the release's published SHA-256 checksums.

For development with hot reload: `npm run dev`. To open a folder directly on launch, set
`UNDERLEAF_OPEN=/path/to/project`. Tests: `npm test`; type checks: `npm run typecheck`.

## Making a release

1. Set the new version with `npm version --no-git-tag-version <version>`, rewrite
   `.github/release-notes.md` and commit.
2. Tag and push, for example: `git tag v0.6.0 && git push origin main v0.6.0`.
3. The **Release** workflow builds the universal DMG on GitHub's Macs and publishes it as a
   GitHub Release with those notes.

You can also run the workflow by hand from the Actions tab. On a branch it only builds the DMG as a
download. On a version tag it publishes, and updates the release if it already exists. If a run
fails because GitHub has no free Mac, run it by hand on the tag and choose another runner.

The app is ad-hoc signed, which is free and lets it run on Apple chips, but macOS asks users to
approve it once (step 4 above). To remove that step, join the Apple Developer Program, sign with
a Developer ID and notarize: set `mac.identity` in `electron-builder.yml` and provide the
certificate to the workflow.

## How it works

- Underleaf adds a hidden `.underleaf/` folder to each project holding `settings.json` (main
  document, compiler, build options) and the build output, and git-ignores it automatically.
- Compiling runs `latexmk -f -interaction=nonstopmode -file-line-error -synctex=1` with the output
  in `.underleaf/build`, so your project folder stays clean.
- Edits autosave after a second of inactivity. Files changed by other programs reload automatically
  (if you have unsaved edits in that file, Underleaf asks which version to keep).
- Spell checking runs through `underleaf-spell`, a small Swift helper (`native/spell.swift`) built
  as a universal binary by `npm run native` and shipped inside the app, as is texlab. A texlab
  installed with Homebrew is used only when the bundled one is missing.

| Shortcut | Action |
| --- | --- |
| ⌘S / ⌘↵ / ⌘R | Save and recompile |
| ⌘J | Show cursor position in the PDF |
| Double-click PDF | Jump to the source line |
| ⌘P | Quick Open: go to a file or section |
| ⌥⌘1 / ⌥⌘2 / ⇧⌘V | Code Editor / Visual Editor / switch between them |
| F8 / ⇧F8 | Next / previous error |
| ⌥⌘F | Find in the PDF |
| ⌘L | Show or hide the build messages |
| ⌃⌘S / ⌘\ | Show or hide the sidebar |
| ⇧⌘F | Search the project |
| ⇧⌘G | Versions (Git) |
| ⇧⌘O | Show or hide the outline |
| ⇧⌘C | Word count |
| ⇧⌘E | Export PDF |
| ⌘B / ⌘I | Wrap selection in `\textbf{}` / `\textit{}` |
| ⌘/ | Toggle comment |
| ⌘F | Find and replace in the file |
| F12 / ⇧F12 / F2 | Go to definition / find references / rename (texlab) |
| ⇧⌥F | Format document with latexindent (texlab) |
| ⌘= / ⌘− / ⌘0 | Zoom PDF in / out / fit width |
| ⌘N / ⌘O / ⌘, | New file / open project / settings |

## Project layout

```
src/main/       Electron main process: window, menus, files, latexmk, SyncTeX, git, texlab bridge
src/preload/    The narrow API the UI is allowed to call (window.underleaf)
src/shared/     Types, TeX log parser and LaTeX scanners (unit tested)
src/renderer/   React UI: sidebar panels, CodeMirror editor, pdf.js viewer, dialogs
native/         The Swift spell-check helper
scripts/        Build helpers: compile the spell helper, fetch texlab
test/           node --test suites (npm test)
```

## License

Underleaf is MIT licensed (see [LICENSE](LICENSE)). It bundles texlab, which is GPL-3.0 licensed;
see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for it and the other libraries.
