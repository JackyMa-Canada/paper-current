# Paper Current

Paper Current is an offline drawing studio for iPad and Apple Pencil. New drawings default to a 1600 × 1200 raster canvas. Use **Gallery → Custom canvas** for dimensions up to 4096 px per side and nine megapixels total. The layer limit depends on canvas area, with 12 layers on the default canvas and 10 at 3000 × 3000. IndexedDB stores drawings locally. Session undo retains up to 60 actions within a 96 MiB history budget. Version 2 backups store dimensions and layer settings. Version 1 backups can still be imported.

## Editing tools

- Use **Lasso** or **Rectangle** on an active layer, then drag to move the selection. Use the on-screen controls to scale, rotate, flip, apply, cancel, or copy it to a new layer.
- Use **Eyedropper** to sample the visible artwork. In **Fill**, adjust tolerance or turn off **Reference visible layers** to use only the active layer as the boundary.
- Open **Layer options** for Alpha Lock, clipping, blending, duplication, merging, or grouping. A clipped layer uses the nearest unclipped layer below it as its base. Merge Down is available for visible Normal layers where it can preserve the composite.
- Adjust **Stabilization** and **Pressure curve** in brush settings, then use **Save preset**. **Smudge** samples the active layer. Use **Save current color** to add a custom swatch.
- Tap with two fingers to undo. Move both fingers to pan or pinch. **Rotate view** rotates the display by 90 degrees and **Fit view** resets it.

## Run locally

Use Node 20.19+ or Node 22.12+.

```sh
npm ci
npm start
```

Run the production build to test the service worker. Open the URL printed by Vite on the same device as the server.

```sh
npm run build
npm run preview
```

## Host and install on iPad

1. Build the app and upload the contents of `dist/` to a static HTTPS host. For example, use Cloudflare Pages Direct Upload on its free plan. Create a Pages project via Direct Upload, then upload the `dist/` folder or a ZIP with `index.html` at its root. This hosting option requires a Cloudflare account for the publisher. The app runs without accounts.
2. Open the resulting HTTPS URL in Safari on the iPad. Tap **Share → Add to Home Screen**, enable **Open as Web App** if offered, then tap **Add**.
3. Launch from the Home Screen while online and wait for **Offline ready**. Use the Home Screen app for your drawing sessions.

A standard Pages URL is public. It serves only the app files. Paper Current has no backend, analytics, or drawing uploads. Site data lives in the browser or installed app's storage. Save editable backups before clearing site data or changing the hosting address. In the Files app, choose **On My iPad** to keep a backup local. A folder such as iCloud Drive can sync the file according to system settings.

## On-device check

- Try light and heavy Pencil strokes with Ink. The heavier stroke should be wider.
- Turn on **Pencil only**, rest your palm on the display before and during a stroke, and confirm that only the Pencil leaves marks.
- Pan with two fingers and pinch to zoom in portrait and landscape. Tap **Fit view** to reset.
- Create a 3000 × 3000 drawing. Sketch, use Lasso to adjust a section, ink it, then use Reference Fill and a clipped Multiply layer to add color and shadows. Try ten layers and check how the iPad responds while drawing and autosaving. Wait for **Saved on this device**. Turn on Airplane Mode with Wi-Fi off, close the app, reopen it from the Home Screen, and check the layers. Add a stroke, wait for the save confirmation, close and reopen the app again.
- Download an editable backup, save it in Files, then use **Gallery → Import editable backup**. Confirm that the copy has independently editable layers.
