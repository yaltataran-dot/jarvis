# Banner generation

Install the browser worker dependencies and configure Chromium. The Hub invokes `banner.mjs` for the branded image. Set `HUB_BRAND_DIR` to the directory containing the renderer, `BRAND_LOGO` to a locally supplied logo, and `BRAND_PHONE`, `BRAND_SITE` and `BRAND_TELEGRAM` to the contact labels to render.

`BRAND_CHROME` selects an explicit Chromium executable. `BRAND_PLAYWRIGHT_MANIFEST` can select an alternate absolute package manifest for Playwright resolution.

Generate the static branding layer and its HTML with `node agents/brand/render.mjs <logo.png> <output-directory>`. Supply a background image as a third argument to produce a preview.
