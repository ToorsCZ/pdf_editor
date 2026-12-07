# pdf-editor

A React PDF annotation/editor component (draw, highlight, text boxes, export). Frontend only — there is no server.
Two ways to consume it:

1. **As an npm package**, installed straight from this GitHub repo — import `PdfEditor` into any React app.
2. **As a single self-contained HTML file** — for consumers that just embed a static page/iframe (e.g. WebView apps).

Both builds are independent; changing one doesn't affect the other.

Used by **OrderDesk** and **Paperless mobile**; listed under *Knihovny* in the
app overview ([toors-it-tools](https://github.com/ToorsCZ/toors-it-tools), page `/aplikace`).

## 1. Use as a library

Install directly from GitHub (no npm registry publish needed):

```bash
npm install github:ToorsCZ/pdf_editor
```

`react` and `react-dom` (^18.3 or ^19) are peer dependencies — install them in the
consuming app if not already present. Everything else (`pdf-lib`,
`pdfjs-dist`, `lucide-react`) installs automatically.

```tsx
import { PdfEditor } from "pdf-editor";

function App() {
    return <PdfEditor />;
}
```

The component takes no props today. It loads its PDF from `?pdfUrl=<url>` or from
the inline globals below; there is no file picker. The bundle is a single ESM file
(~1.6 MB gzipped) with the PDF.js worker and a Unicode font (DejaVu Sans)
inlined, so there's no separate asset to configure or serve.

## Features

- **Pen and highlighter** with color and thickness. Hold **Shift** while drawing
  for a straight line; on touch devices use the **Přímka** toggle in the options bar.
- **Eraser** — drag across a stroke to remove it.
- **Text boxes** — click with the Text tool and type right away. The box widens
  as you type and wraps at the page's right edge. Move it with the bar above it,
  resize it with the handles, delete it with ×, finish with Esc or a click outside.
  Color and size can be changed at any time while the box is selected. Empty
  boxes are discarded when you finish.
- **Unicode text** (e.g. Czech diacritics) is embedded in the saved PDF; the
  on-screen text box uses the same font, so line breaks match the export.
- **Undo / redo** steps through all edits in the order they were made.

### Updating the published library build

The importable build (`frontend/dist-lib/`) is **committed to git**, not
built on install — a git dependency's `prepare` script isn't reliably run by
npm, so relying on it silently breaks the install. This means:

Whenever you change anything under `frontend/src/`, rebuild and commit the
result before pushing:

```bash
npm run build:lib   # from the repo root — rebuilds frontend/dist-lib
git add frontend/dist-lib
git commit -m "..."
```

Or use the **"build: lib"** task in `.vscode/tasks.json`.

## 2. Use as a single HTML file

- **"build: html"** task (or `npm run build` in `frontend/`) → produces
  `frontend/dist/index.html`, a single file with everything inlined.
- **"deploy: to consumers"** task copies that file into the sibling
  `paperless_mobile` (assets/editor) and `orderdesk` (static/editor.html) projects (**"build + deploy"** does both).

### Inline mode (how hosts pass the PDF in and get it back)

Inject a script before `</head>`:

```js
window.__INLINE_MODE__ = true;
window.__INLINE_PDF_DATA__ = "<base64 PDF>"; // may also be set later, after load
window.__INLINE_FILE_NAME__ = "document.pdf";
```

The toolbar then shows **Uložit a vrátit**, which posts
`{ type: "SAVED", pdfBase64, fileName }` (as a JSON string) to
`window.ReactNativeWebView.postMessage`. In a browser iframe, shim that object to
forward to `window.parent.postMessage`.

## Local development

- **"dev"** task (`npm run dev` in `frontend/`) runs Vite; open
  `http://localhost:5173/?pdfUrl=<url of a PDF>`.
- `node scripts/verify-unicode-font.mjs` (in `frontend/`) checks that Czech
  diacritics survive export.
