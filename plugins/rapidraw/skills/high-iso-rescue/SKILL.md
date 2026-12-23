---
name: high-iso-rescue
description: "Recover a noisy high-ISO frame without destroying detail, then keep the colour believable. Edits the photo in RapidRAW through the rapidraw MCP server."
metadata:
  title: "High ISO Rescue"
  triggers: "denoise, odšumi, noise, šum, high iso, iso 6400, grain, zrno, clean up, očisti"
  rapidraw-commands: "photo.inspect, photo.denoise, photo.auto-tone, photo.histogram, photo.ai-mask, settings.patch"
---

<!-- mcp -->
> RapidRAW Web recipe. Use the `rapidraw` MCP server: `rapidraw_status`, then `rapidraw_get_edit` and
> `rapidraw_preview` of the photo, then run the steps below with `rapidraw_run` (command ids such as
> `photo.ai-mask`; parameters in `rapidraw_commands`) or slider changes with `rapidraw_apply_adjustments`.
> Check with `rapidraw_preview` and refine. `rapidraw_undo` reverts a run. Ask before exporting.
> Commands this recipe uses: `photo.inspect`, `photo.denoise`, `photo.auto-tone`, `photo.histogram`, `photo.ai-mask`, `settings.patch`.
<!-- /mcp -->

# High ISO Rescue

1. Inspect EXIF ISO and the histogram. Do not denoise ISO 100–400 unless the
   user explicitly asks; it removes detail for no reason.
   If the frame is part of a burst, merge the burst first (AI clients:
   `rapidraw_merge`, `kind: "burstDenoise"`, 4 to 12 frames, `copyEditFrom` the
   edited frame): four frames halve the noise without softening detail. Then
   little or no denoise is needed. What moved comes from one frame only and
   stays noisy: for a performer in full motion denoise a single frame instead.
2. For ISO 1600–12800 use AI denoise 30–55. For extreme noise use 55–70 and
   accept a softer file rather than a plastic one.
3. After denoising, open the saved file. Add sharpness 8–20 and clarity 0–8
   sparingly. Raise luma noise reduction only if colour speckle remains.
4. Rebalance tone after denoise: shadows +5 to +20, highlights -10 to -25.
   Keep the median 0.30–0.60.
5. If colour noise remains, colorNoiseReduction 15–35. Do not desaturate the
   whole image to hide it.
6. Finish with a restrained grade. Grain is optional and should be low because
   the source already has grain.
7. Report that a new file was created; do not claim the original was changed.
