# SpectrumStep

**SpectrumStep** is a multi-space gradient, color mixer, and palette generator with real-time WCAG 2.1 contrast evaluation. It allows you to create discrete color palettes and continuous CSS gradients across cylindrical (**HSL, HSV, Oklch**), additive (**sRGB**), and perceptual Cartesian (**Oklab**) color spaces.

Key features include interactive multi-position swatch sliders, 2D color plane pickers for any channel component, overdrive extrapolation with automatic duplicate pruning, chroma-reduction gamut mapping for out-of-gamut Oklab/Oklch colors, real-time WCAG AA/AAA contrast auditing, and ready-to-use CSS Color 4 `linear-gradient` export.

![Screenshot of SpectrumStep](Screenshot.png)

## Development

Available scripts:

- `npm run dev` — start the Vite dev server with live reload (serves sources from memory, writes no files).
- `npm run build` — production build into `dist/` for inspection.
- `npm run build:watch` — like `build`, but rebuilds `dist/` on every change.
- `npm run preview` — serve `dist/` locally.
- `npm run deploy` — build into the website's `content/spectrumstep/` folder (emptied first).
- `npm run deployweb` — build into `dist/`, then run `../deploy.sh` from the project root, which syncs `./SpectrumStep-app/dist` to the web server via SSH/rsync (`--delete`: the server mirrors `dist/`). Needs `sshpass` and `rsync`.

## requirements
- Browser support: the tokens use CSS light-dark(), which needs Chrome 123, Firefox 120 or Safari 17.5 and newer.

## features
- besides HSL, use RGB, HSV, Oklab, and Oklch mixing and input spaces
- gamut mapping via chroma reduction when converting out-of-gamut Oklab/Oklch colors to sRGB HEX
- native CSS Color 4 linear-gradient interpolation (`in oklab`, `in oklch shorter|longer hue`, `in hsl shorter|longer hue`)
- interactive multi-pos gradient slider: thin colored bar with draggable circle knobs (same size and color as range slider thumbs) for each swatch, slidable across the full extent (0%–100%) with overtaking, real-time percentage tooltip, and live swatch color interpolation
- overdrive extrapolation with automatic pruning of duplicate saturated/clamped points
- dedicated indicator line under the gradient swatches with small monochromatic Color 1 & Color 2 markers, indicating the gradient belonging to the corner colors for instant recognition and easy HEX export
- C2 to C1 copy color and vice versa
- store in details to hide if unused
- header back-color controls for pure black, pure white, or a custom color; the UI automatically chooses a contrasting light or dark theme
- custom back color can be selected with the color picker or taken from Color 1 / Color 2, and is retained in the current session, shareable URL, named localStorage presets, and JSON export/import
- random color button
- RGB text input
  - expands 3-digit hex colors
  - **onkey event:** At each key, it check for valid color, then update color and gradient. If  value is invalid then don't display color (keep the last), warn with tooltip, "invalid entry". also when user leaves input with a invalid color, f.e.  5 digits instead of 6
- component value formats for designers and developers: click the border of a component input to cycle its format
  - HSL / HSV: `360° / 100% / 100%`, `360° / 0–1 / 0–1`, `0–1 / 0–1 / 0–1`; RGB: `0–255`, 2-digit hex `00–ff`, `0–1`; Oklab / Oklch: `l` in `%` or `0–1`
  - a ring segment on the 3 inputs shows the active format (same design as the switch buttons); it is remembered per color and per color space
  - cycling formats never changes the color: the exact value is kept, also behind a rounded hex or 0–255 display
  - hex input accepts upper- and lowercase, a single digit means a leading zero (`8` → `08`)
  - all values always show all decimals with trailing zeros and are right-aligned, so the decimal points line up
  - spin buttons and arrow keys step on the last displayed digit of the active format
  - erroneous entries (invalid hex digits, not a number, too high / too low) stay as typed, get a red border and a tooltip naming the problem; the color keeps its last valid value
  - stored compactly in the URL search param `im`, in named presets and in JSON export/import
- gradientDirection in all 4 direction
- enhanced accuracy for HSV, HSL, Oklab, and Oklch modes, no loss of RGB value
- each color in gradient holds contrast info including WCAG AA / AAA badges (Pass/Fail)
  - contrast info and the gradient rating always be visible
  - contrast info can be disabled
- copy function with visual feedback at gradient swatches & CSS linear gradient
- gradient options popup (gear button): gap, border-radius, font size / weight / style / family, text decoration, horizontal and vertical text alignment and custom swatch text, all with live update; stored in share links (`so`, `sx`), presets and JSON
- swatch popup (click a swatch): copy as HEX, HEX+alpha, RGB, RGBA, HSL, HSLA, HSV, HWB, OKLCH, OKLab, Lab, LCH or CSS variable `--spectrum-N`; export as HTML (inline CSS or `<style>`), CSS, SVG or PNG
- gradient popup (click the continuous gradient): copy `linear-gradient(...)`, SVG, PNG
- export button: PNG / SVG of exactly what is on screen (swatches or continuous gradient), HTML / CSS of all swatches (`.spectrumstep-container`, `.spectrumstep-swatch-N`; no contrast info)
- dragged swatch positions are used by all exports and kept in share links (`sp`), presets and JSON
- hue allows 2 gradients, longer and shorter way (HSL, HSV, Oklch)
- use tooltips to clarify exactly what utility does
- URL search params with color and gradientsetting to make share of colors easy
- use storage to retain information, when switching to docu and back
  - the links from the docs back to the app carry the search params of the last app state, so the colors are not reset (a plain `./` link starts from the defaults)
- documentation in header as link with same header with app and theme switch
- 2D color plane popup for each fixed color component (H/S/L, R/G/B, H/S/V, l/a/b, l/c/h) to pick the remaining 2 components (X/Y) with real-time gradient updates (opened via channel button or double-clicking the range slider)
- image color picker (eye dropper button in the header): drop, paste (Ctrl+V) or choose a picture, then click a pixel to set Color 1, Color 2, the text color, the back color (contrast check) or the page color
  - drop an image anywhere on the app page (a JSON file loads a palette instead); a new image replaces the loaded one
  - sample size `1 px`, `3×3` or `5×5` (average, transparent pixels skipped); loupe with the magnified pixels and the hex a click would pick
  - wheel / pinch zoom up to 32×, drag to pan, keys `+` `-` `0`; EXIF rotation is applied; touch: loupe aims above the finger, two fingers pan and zoom
  - rings with `1` `2` `T` `B` `P` mark the last pick of each target and disappear when the color is changed otherwise
  - while the popup (or the gradient options popup) is open, the header and the gradient are docked at the top and the bottom / right edge, so every pick is visible live
  - the Gradient block, Steps and Overdrive move into the popup header while it is open (they wrap on narrow screens); the popup takes the page color, also a custom back color; a click on a free spot of the header closes it
  - compact popup header: target and color chips as squares `1` `2` `T` `B` `P` (the marker letters), image size in the title tooltip, narrow Steps / Overdrive sliders; the gradient view leaves out the adopted controls that do not change the picture (direction, contrast info, options, load, export)
  - image library: the file name in the popup header opens a dropdown with the images loaded last (preview, name, size), the same list in both views; up to 20 images, the oldest used ones are removed automatically; the same image (SHA-256 of the file) is stored only once; remove one image or all, `Add image…` opens the file dialog
  - an open image popup and its view (pick or gradient) come back after a reload of the tab and on the way back from Docs (sessionStorage `spectrumstep-image-popup`, per tab; a new tab starts with the popup closed); the tool settings of both views come back too: target, sample size, loupe, mode, `Start` / `End` selection, `Lightness` / `Grey` per mode and `Gradient` / `Original` (sessionStorage `spectrumstep-image-settings`); zoom and pan start fitted
  - stored per image: the file as loaded, a WebP preview, markers and the picked Start / End; IndexedDB `spectrumstep-image` (version 2) with the stores `library` (records with preview) and `blobs` (files); the image shown last comes back after a reload and the way to Docs and back; the library is never part of JSON export, presets, session state or URL
- image gradient (image button next to the eye dropper): the loaded picture recolored with the current gradient (gradient map); a second view of the image popup, the two header buttons switch between the views and keep image, zoom and pan
  - modes (one cycling button) `Brightness` (OKLab L), `Hue` (hue arc from Start to End) and `Colors` (projection onto the line Start → End in the a/b plane)
  - Start / End per mode: automatic from the image (Auto detection, see below) or picked with a click; markers `S` `E` (dashed for automatic ends, at a representative pixel), swap, `Auto`; the `Start` / `End` buttons show the picked color itself, an automatic end the image color of that end; a strip between them shows the image colors from Start to End (OKLab line, in Hue the hue arc)
  - `Lightness` = keep lightness (pixel keeps its L, takes a/b of the gradient color) and `Grey` = keep grey (almost colorless pixels stay), defaults per mode
  - Steps give bands in exactly the swatch colors, ∞ a smooth result; overdrive included, direction ignored; the Color 1 / Color 2 chips in the popup open the color chooser
  - preview with at most 2 megapixels drawn via a color table (gradient position × lightness), PNG download in the full decoded size, transparency kept; switch `Gradient` / `Original` left of Start to see the real colors while picking
  - button `Image colors` (⟲ after the chips `1` `2`): sets Color 1 / Color 2 to the colors the picture has at Start / End Overdrive to 0 and `Detail` on, so the picture is the original; the value of the mode comes from Start / End, the rest is the OKLab average of the pixels at that end (t ≤ 0.1 / t ≥ 0.9, weighted with Keep grey); without `Detail` it is only near (nearest with Steps ∞ and Gradient `Oklab`, `Oklch` in Hue)
  - `Detail` = keep detail: the pixel is not replaced but shifted in OKLab by the difference between the gradient color at its position and the color the gradient would have there with the image colors as Color 1 / Color 2 (same Gradient, hue path, Steps, Overdrive); with the image colors the shift is 0 and preview and download are the original pixel for pixel; `Lightness` on keeps L, `Grey` weights the shift; kept per tab with the other toggles, default off
  - the picked Start / End are stored per image of the library (field `range`); view, mode and toggles are kept per tab and survive a reload (sessionStorage)
- Auto detection (`Auto` in the pick view and in the gradient view, one shared set of settings): the popup in the upper left corner of the picture has the detection mode, its parameters (sliders with help, a dot at values off their default), Reset (this mode only), Cancel and OK; live preview, dimming of the pixels the mode leaves out; pick view → Color 1 / Color 2 with markers `1` `2`, gradient view → automatic Start / End of the current mode
  - analysis: the picture scaled down to the analysis size (default 512 px, canvas smoothing averages neighbours), optional box blur, alpha threshold, OKLab / OKLCH cached per image, size and smoothing
  - `Vivid` (default): greys, near-black and near-white ignored, pixels weighted with C^weight in hue bins, the strongest bin and the strongest one at least the min. hue distance away; falls back to `Dominant` below a share of colorful pixels
  - `Dominant`: the earlier automatic values (percentiles 2 / 98 of L; hue seam in the widest empty part of the hue circle and weighted hue percentiles; main axis of the a/b color cloud) plus a min. OKLab distance of the two colors
  - `Contrast`: the colors at a dark and a bright percentile of L, optionally colored pixels only
  - stored in localStorage state, presets and JSON (`autoDetect`); URL param `ad` only with the mode and the values that differ from the defaults (f.e. `ad=d.e20`)
- color chooser of Color 1 / Color 2 in the image popup: the chips `1` / `2` of the gradient view and the Color 1 / Color 2 ends of the docked gradient (both views) open the box `Color 1` / `Color 2` of the app page beside the picture (above it on narrow popups); the same chooser with color model, value formats, 2D color plane and the native dialog at the color bar; docked gradient and picture follow live, the picture is never covered; `Esc` closes the color plane, then the chooser, then the image popup

## UI
- icon: make icons light in dark theme
- icon: every button has icon
- split Color1 and Color2 to 2 equal inputs, flex-wrap horizontally
- Steps & Overdrive without text input next to each other, for mobile with flex-wrap 
- text/back-color eliminate radio buttons and use colored-empty-buttons just as color
- HSL/RGB/HSV/Oklab/Oklch-gradient eliminate radio buttons and use single-selection-buttons
- input for numbers with monospace font
- channel identifier buttons in first column (`H/S/L`, `R/G/B`, `H/S/V`, `l/a/b`, `l/c/h`) and double-clicking channel range sliders open a floating 2D color plane aligned to the range slider width without overlapping gradient swatches

## infrastructure
- no runtime dependencies; local dev server is Python's `http.server` (serves `docu/` as `docu/index.html`, so links stay clean without `index.html`)
- production: Apache on ardoid.eu, uploaded with `npm run deployweb` (see Development); `.htaccess` (copied into `dist/` by the build) handles the https trailing-slash redirect, compression and caching
