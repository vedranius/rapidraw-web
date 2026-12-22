---
name: stage-atmosphere
description: "Adds depth, light and motion to a real concert photo inside RapidRAW: haze behind the band, a coloured light from the side, a soft background, a zoom burst around a sharp performer, or a black and white that keeps coloured stage light readable. Edits the photo in RapidRAW through the rapidraw MCP server."
metadata:
  title: "Stage Atmosphere"
  triggers: "atmosphere, atmosfera, haze, fog, magla, dim, relight, stage light, svjetlo, bokeh, zoom burst, pokret, dreamy, black and white concert, crno-bijelo"
  rapidraw-commands: "photo.inspect, photo.histogram, photo.ai-mask, photo.ai-fog, photo.ai-relight, photo.ai-lens-blur, photo.motion-blur, photo.monochrome, photo.match-camera, settings.patch"
---

<!-- mcp -->
> RapidRAW Web recipe. Use the `rapidraw` MCP server: `rapidraw_status`, then `rapidraw_get_edit` and
> `rapidraw_preview` of the photo, then run the steps below with `rapidraw_run` (command ids such as
> `photo.ai-mask`; parameters in `rapidraw_commands`) or slider changes with `rapidraw_apply_adjustments`.
> Check with `rapidraw_preview` and refine. `rapidraw_undo` reverts a run. Ask before exporting.
> Commands this recipe uses: `photo.inspect`, `photo.histogram`, `photo.ai-mask`, `photo.ai-fog`, `photo.ai-relight`, `photo.ai-lens-blur`, `photo.motion-blur`, `photo.monochrome`, `photo.match-camera`, `settings.patch`.
<!-- /mcp -->

# Stage Atmosphere

These effects know how far away things are, so they fall behind the performer instead of over them. They change
what was on stage: use one, seldom two, and tell the user that the photo is no longer plain reportage. For beams,
sparks and lettering use Studio, not this.

First finish the normal edit: exposure, white balance, denoise. A flat or noisy photo gets worse with haze.

## Recipes

1. **Haze behind the band.** fogEnabled true, fogAmount 35..50, fogDensity 40..60, fogStart 20..40 so it begins
   behind the front person, fogVariation 40, fogGlow 30..50 when lights are in the frame. Tint it towards the
   dominant light with fogTemperature. Add contrast +10 afterwards, haze lifts the blacks.
2. **Two stage lights.** relightEnabled true, relightAmbient -30..-50, and two relightLights left and right above
   head height: x 0.15 and 0.85, y 0.15..0.25, intensity 50..70 on a dark stage, 15..30 in a bright room (more burns out), radius 40..60, in colours that are already in the
   photo. Never put a light where the real light comes from the other side of the face.
3. **Soft background.** lensBlurEnabled true, lensBlurAmount 25..45. Look at hair, cymbals and microphone stands
   in the preview; if their edges smear, halve the amount. Not on group photos in several rows.
4. **Zoom burst, sharp performer.** AI mask of type foreground with invert true and the patch
   {motionBlurType "zoom", motionBlurAmount 25..45, motionBlurLayer "panning", motionBlurHighlights 50}. The centre
   is the centre of the frame, so the performer should be near it.
5. **Black and white.** monochromeEnabled true, film "orthochromatic" for gritty faces, "extendedRed" for light skin.
   Under red or blue light set monochromeMix for that colour (reds +20..40, blues -20..+30) until the face reads,
   before touching exposure. Toning only faint: shadowSaturation and highlightSaturation up to 15.
6. **The camera's own colours.** When the photographer likes the JPEG on the camera better than the RAW: cameraMatch
   true first, then only small corrections.

## Check

- Render the preview after each effect. The first time takes longer, because RapidRAW measures the photo's depth.
- Faces must stay as sharp and as bright as before, unless the light was the point.
- Median brightness should not rise by more than about 0.05 from haze.
- If the result needs explaining, it is too strong: halve it.
