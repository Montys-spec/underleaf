# Third-party software

Underleaf's own code is MIT licensed (see `LICENSE`). The app is built with, and ships, the
following third-party software under their own licenses.

## Bundled programs

| Program | Version | License | Source |
| --- | --- | --- | --- |
| texlab (LaTeX language server) | 5.26.0 | GPL-3.0 | https://github.com/latex-lsp/texlab/tree/v5.26.0 |

texlab is included unmodified as a separate program (`Contents/Resources/bin/texlab`) that
Underleaf starts and talks to over standard input/output. Its source code is available at the
link above, and the full license text is in `licenses/texlab-GPL-3.0.txt`. The binary is the
official release from https://github.com/latex-lsp/texlab/releases/tag/v5.26.0.

## Libraries in the app

| Library | License | Full text |
| --- | --- | --- |
| Electron, including Chromium and Node.js | MIT and others | `LICENSE.electron.txt`, `LICENSES.chromium.html` in the app's `Contents/Resources` |
| React, React DOM, scheduler | MIT | `licenses/libraries.txt` |
| CodeMirror 6 (`@codemirror/*`), Lezer and their helpers (`crelt`, `style-mod`, `w3c-keyname`, `@marijn/find-cluster-break`) | MIT | `licenses/libraries.txt` |
| Marked (formats texlab's hover text) | MIT, with parts under a BSD-style license | `licenses/libraries.txt` |
| KaTeX and its fonts (math in the Visual Editor) | MIT | `licenses/libraries.txt` |
| PDF.js (`pdfjs-dist`) | Apache-2.0 | `licenses/pdfjs-Apache-2.0.txt` |

The `licenses` folder is also inside the app, at `Contents/Resources/licenses`.

Underleaf does not include a TeX distribution. Compiling uses the MacTeX installation on the
user's computer.
