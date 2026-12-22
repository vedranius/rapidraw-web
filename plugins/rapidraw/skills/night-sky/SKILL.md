---
name: night-sky
description: "Milky Way, stars, aurora or star trails from single RAW frames: dark but not black sky, natural star colour, controlled light pollution and noise without erased stars. Edits the photo in RapidRAW through the rapidraw MCP server."
metadata:
  title: "Night Sky"
  triggers: "night sky, noćno nebo, astro, milky way, mliječn, starry, star trail, zvjezdan, zvjezdano nebo, nebula, aurora, polarna svjetlost, northern lights, light pollution"
  rapidraw-commands: "library.cull, library.flag, photo.inspect, photo.histogram, photo.auto-lens, photo.denoise, photo.ai-mask, photo.mask-adjust, photo.panorama, photo.copy-settings, photo.crop, settings.patch, library.refresh, library.export"
---

<!-- mcp -->
> RapidRAW Web recipe. Use the `rapidraw` MCP server: `rapidraw_status`, then `rapidraw_get_edit` and
> `rapidraw_preview` of the photo, then run the steps below with `rapidraw_run` (command ids such as
> `photo.ai-mask`; parameters in `rapidraw_commands`) or slider changes with `rapidraw_apply_adjustments`.
> Check with `rapidraw_preview` and refine. `rapidraw_undo` reverts a run. Ask before exporting.
> Commands this recipe uses: `library.cull`, `library.flag`, `photo.inspect`, `photo.histogram`, `photo.auto-lens`, `photo.denoise`, `photo.ai-mask`, `photo.mask-adjust`, `photo.panorama`, `photo.copy-settings`, `photo.crop`, `settings.patch`, `library.refresh`, `library.export`.
<!-- /mcp -->

# Night Sky

RapidRAW edits single frames. It cannot stack star exposures, align the sky, subtract dark frames, follow the
stars, remove star trails or combine frames into star trails; say so when the user asks for it and suggest a
stacking program first. A stacked 16-bit TIFF can then be finished here. `photo.focus-stack` and `photo.hdr`
are not a replacement for star stacking: do not use them on star frames.

1. **Cull at full size.** Stars must be small round points in the centre; reject missed focus, shake and
   unwanted trails. Then compare clouds, planes, satellites and the position of the Milky Way over the
   foreground. The automatic ranking (`library.cull`, `rapidraw_rank`) is made for normal photos: it can
   call dark star frames soft or duplicates. Use it only as a first sort, with `keepSoft: true` and
   `keepDuplicates: true`. Keep all frames that the user wants to stack.
2. **Lens first:** `photo.auto-lens`. Fast wide lenses have dark corners, and later contrast makes them worse.
   Correcting them also lifts corner noise. Stretched stars in the corners (coma) cannot be repaired; crop.
3. **No auto-tone.** It reads a night photo as underexposed. Set the base by hand: exposure +0.3..1.0,
   contrast 10..20, highlights -10..0, shadows +5..15, whites 10..20, blacks -8..0. Keep `brightness`
   within ±0.5: +1 is already strong and turns the sky grey. The histogram of a good night photo is on the left; a
   median of 0.06..0.18 is right, near 0.30 it looks like day.
4. **White balance:** the sky is near neutral to slightly blue, with warm dust in the Milky Way. Camera daylight
   is a good start; then temperature -5..-15 against yellow city light and tint +3..8 against green. Natural airglow
   and aurora are really green: do not remove them. A deep blue or purple sky is a style; ask first.
5. **Denoise once, gently, before the detail sliders.** Small stars look like noise. Single frames at ISO 1600 to
   6400: AI 25..40, or BM3D 35..50 when time matters; above that AI 35..50. Compare the same area with
   and without it: when faint stars disappear or turn into worms, go lower. A stacked file needs 0..20. Add
   colorNoiseReduction 15..30; more removes the star colour. Leave lumaNoiseReduction at 0..10.
   AI clients: the measured noise of `rapidraw_analyze` counts stars as noise, so set the denoise with
   `photo.denoise` and run `rapidraw_process` with mode `keep` instead of `mixed`.
6. **Milky Way:** dehaze 8..20, clarity 8..18, structure 5..12 on the sky, not on the ground. More gives dark
   rings around stars and visible noise. sharpness 5..15 with sharpnessThreshold 20..40.
   vibrance 5..12, saturation 0..3. City glow: `hsl` oranges {saturation -10..-25}, yellows {saturation -15..-30};
   the warm core of the Milky Way gets weaker too, so stop early.
7. **Masks:**
   - `photo.ai-mask` sky with the values of step 6 (then leave the global ones at 0). AI sky masks are trained
     mostly on day photos: check the edge at the horizon and trees before you go on;
   - `photo.ai-mask` foreground: exposure +0.2..0.6, shadows +10..20, temperature -5..0, colorNoiseReduction 20..35.
     The land must stay darker than the sky, and the noise there is the limit.
   When the mask is wrong, remove it and work globally with half the values.
8. **Aurora:** highlights -15..-30 so that the bright bands keep their shape, clarity 0..8, dehaze 0..8,
   saturation 0, `hsl` greens {saturation -5..-15} when they look like neon.
   **Star trails** in one long exposure: contrast 10..20, clarity 5..10, denoise as for normal photos.
9. **Panorama of the Milky Way:** give every frame the same white balance and base, no vignette, then
   `photo.panorama`. Dark frames with few details may not join; report that instead of forcing it.
10. **A series** (time-lapse, one location): one base through `photo.copy-settings` without masks. Keep
    exposure and white balance fixed so that the sequence does not flicker.
11. **Verify:** background sky dark but not at 0, shadow clipping under 5 %, stars with colour and not all pure
    white, no tile grid, no banding, no coloured corners. vignetteAmount only -5..-10, no grain, no glow, no halation.
12. **Export only when asked:** JPEG quality 92..95 or TIFF, because dark gradients show bands at low
    quality; for web `longEdge` 2048..2560. Resizing hides small stars, so check the exported file. AI clients:
    pass `autoFix: false` to `rapidraw_process`: the automatic check can take a very dark frame for a mistake
    and brighten it.
