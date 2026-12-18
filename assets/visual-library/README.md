# Visual Artifact Library

Amaryl's visual artifact library is governed by [docs/VISUAL_ARTIFACT_GUIDE.md](docs/VISUAL_ARTIFACT_GUIDE.md) and validated hermetically by the vendored `val` engine.

```bash
npm install --prefix /tmp/val-deps --no-save sharp@0.35.6
NODE_PATH=/tmp/val-deps/node_modules node tools/val/val.bundle.mjs check
```

- Tier-1 mark masters: `assets/visual-library/master.svg` and optical variants under `assets/visual-library/masters/`.
- Tier-3 calibrated seed assets: `assets/visual-library/masters/` -> `web/public/brand/`.
- Preview contact sheet: `assets/visual-library/qa/contact-sheet.png`.
