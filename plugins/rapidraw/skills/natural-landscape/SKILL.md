---
name: natural-landscape
description: "Landscape photo with depth and believable colour: held sky, open foreground, controlled greens and haze, level horizon and detail for a large print. Edits the photo in RapidRAW through the rapidraw MCP server."
metadata:
  title: "Natural Landscape"
  triggers: "landscapes, landscape photo, this landscape, nature photo, krajolik, pejzaž, pejzaz, mountain, planin, waterfall, slap, seascape, coast, obala, sunset, sunrise, zalazak, izlazak sunca, golden hour, zlatni sat, blue hour, plavi sat"
  rapidraw-commands: "library.cull, library.flag, photo.inspect, photo.histogram, photo.auto-tone, photo.auto-lens, photo.auto-straighten, photo.denoise, photo.ai-mask, photo.mask-adjust, photo.hdr, photo.panorama, photo.focus-stack, photo.copy-settings, photo.crop, settings.patch, library.refresh, library.export"
---

<!-- mcp -->
> RapidRAW Web recipe. Use the `rapidraw` MCP server: `rapidraw_status`, then `rapidraw_get_edit` and
> `rapidraw_preview` of the photo, then run the steps below with `rapidraw_run` (command ids such as
> `photo.ai-mask`; parameters in `rapidraw_commands`) or slider changes with `rapidraw_apply_adjustments`.
> Check with `rapidraw_preview` and refine. `rapidraw_undo` reverts a run. Ask before exporting.
> Commands this recipe uses: `library.cull`, `library.flag`, `photo.inspect`, `photo.histogram`, `photo.auto-tone`, `photo.auto-lens`, `photo.auto-straighten`, `photo.denoise`, `photo.ai-mask`, `photo.mask-adjust`, `photo.hdr`, `photo.panorama`, `photo.focus-stack`, `photo.copy-settings`, `photo.crop`, `settings.patch`, `library.refresh`, `library.export`.
<!-- /mcp -->

# Natural Landscape

The goal is what the place felt like: light with a direction, depth from front to back and colours that exist.

1. **Cull a landscape series for light, not for faces.** Of the frames from one tripod position keep the one
   with the best light on the land, the best cloud and wave shape and no moving branches. Check corners and foreground at
   full size: many near-duplicates differ only in focus. Notice sets that belong together before you drop
   "duplicates": exposure brackets, panorama frames and focus stacks (AI clients: `keepDuplicates: true`).
2. **Merge first, edit after:** bracket with `photo.hdr` (skill `hdr-bracket`), overlapping frames with
   `photo.panorama`, near-to-far focus series with `photo.focus-stack`. Do not merge when one RAW already holds
   the sky.
3. **Geometry:** `photo.auto-lens`, then `photo.auto-straighten`. Sea and lakes must be exactly level; in
   mountains there may be no true horizon, so check the result and set rotation by hand if it is wrong.
4. **Base, starting values:** auto-tone, then highlights -30..-60, shadows +15..35, whites 0..10, blacks -10..-3,
   contrast 5..15, exposure -0.3..+0.3. Keep `brightness` within ±0.5; +1 is already strong. Shadows above
   about +45 together with highlights below -70 give the flat HDR look with halos on the ridge.
5. **Colour:** vibrance 8..15 before saturation 0..5. Greens are usually too yellow and too loud: `hsl` greens
   {hue 5..15, saturation -10..-20}, yellows {saturation -5..-15}. Sky: `hsl` blues {saturation 0..8,
   luminance -5..-15}; more makes banding and noise. Golden hour: temperature +3..8 and `colorGrading`
   highlights {hue 40, saturation 8..15}, shadows {hue 220, saturation 5..10}. Do not turn a grey day into
   a sunset.
6. **Haze is depth.** dehaze 5..15 on the whole photo; above 25 it darkens the sky, adds noise and removes the
   distance. For fog and mist use dehaze -5..0 and clarity 0, and leave the contrast low.
7. **Masks:**
   - `photo.ai-mask` sky: exposure -0.2..-0.6, highlights -10..-25, contrast 5..12, dehaze 3..8;
   - `photo.ai-mask` foreground: exposure +0.1..0.35, shadows +8..18, clarity 5..10, structure 5..10.
   Look at the edge: trees, thin branches and rocks against the sky show a light line when the two masks
   differ by more than about 0.8 EV. Reduce both masks then. A reflection in water is normally a little
   darker than the sky it shows; when the sky gets darker, darken the water too.
8. **Detail:** clarity 5..12, structure 8..18, sharpness 15..30, sharpnessThreshold 10..20 so that sky and
   water stay smooth. Silky water: do not add clarity to it.
9. **Denoise only when needed:** ISO 64 to 800 none, also when the shadows were lifted a little; for strongly
   lifted shadows colorNoiseReduction 10..25 and lumaNoiseReduction 5..15. ISO 1600 and more (hand-held at dusk):
   BM3D 45..60. AI 30..50 only for heavy noise. Leaves and grass lose texture first, so check them at full size.
10. **Finish:** vignetteAmount -5..-12, no grain, no halation. Crop 3:2, 4:5, 16:9, or keep the frame; do not cut
    the top of the mountain or its reflection.
11. **A series from one place** gets one base through `photo.copy-settings` (without masks: they must be
    computed for every photo), and exposure and temperature per photo, because the light changes. Do not force
    noon and dusk to the same white balance.
12. **Verify:** highlight clipping under 1 % (only the sun and its reflections), shadow clipping under 2 %,
    median 0.30..0.55, at dusk 0.15..0.35. Look for halos on the ridge and banding in the sky.
13. **Export only when asked:** print: TIFF, or JPEG quality 95 at full size; web: JPEG quality 85..92,
    `longEdge` 2560. Smooth skies band at low quality, so do not go under 85.

For stars and the Milky Way use the `night-sky` skill.
