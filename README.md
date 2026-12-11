# LucidLayout

Tools for importing PDFs, documents, image folders, and image files into custom layouts and spreads inside **Lucidchart** and **Lucidspark**.

## Included Tools

1. **Full Web Editor ([`index.html`](./index.html))**
   - Interactive zoom/pan grid canvas, image holding tray, history navigator, PNG preview download, clipboard export, and direct Lucid Standard Import API upload.
2. **In-Board Bookmarklet Widget ([`js/lucid-bookmarklet.js`](./js/lucid-bookmarklet.js) & [`bookmarklet.html`](./bookmarklet.html))**
   - Slim, self-contained floating widget that loads directly on top of an open Lucidchart or Lucidspark board via a browser bookmarklet.
   - Accepts **PDF, DOCX, PPTX, XLSX, image folders, and image files** (drag-and-drop or file picker) with page/range filtering.
   - Includes grid rows/columns, 1st-row start offset, horizontal/vertical gaps, auto-sizing to imported image aspect ratios, **2-column spread linking & merging**, Lucid scale/resolution controls, outlines, and optional page labels.
   - Interacts directly with the Lucid board to paste the grid **in chunks** (by image count or by rows), **one by one** (with automated timed auto-feed, pause/resume, or manual step-by-step controls), or **all at once** while preserving full-grid alignment across chunks.

## Using the Bookmarklet via GitHub Pages

1. Publish this repository with GitHub Pages (for example, `https://philm013.github.io/LucidLayout/`).
2. Visit `https://<your-username>.github.io/LucidLayout/bookmarklet.html` and drag **LucidLayout Grid** to your Bookmarks Bar, or create a bookmark manually with:

```javascript
javascript:(()=>{if(window.__lucidLayoutWidget){window.__lucidLayoutWidget.toggle();return;}const s=document.createElement('script');s.src='https://philm013.github.io/LucidLayout/js/lucid-bookmarklet.js?v='+Math.floor(Date.now()/36e5);s.onerror=()=>alert('Could not load LucidLayout widget script.');document.head.appendChild(s);})();
```

3. Open any Lucidchart or Lucidspark board, click once on the canvas so it is active, and click the bookmarklet.
