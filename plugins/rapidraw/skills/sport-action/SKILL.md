---
name: sport-action
description: "Cull long bursts to the peak moment and edit a match, race or indoor game fast and consistently: sharp athlete, true team colours, clean high-ISO files and tight crops. Edits the photo in RapidRAW through the rapidraw MCP server."
metadata:
  title: "Sport Action"
  triggers: "sport, football, soccer, nogomet, basketball, košark, handball, rukomet, tennis, tenis, volleyball, odbojk, athletics, atletik, marathon, maraton, motorsport, utakmic, regatta, igrač"
  rapidraw-commands: "library.cull, library.flag, library.tag, photo.inspect, photo.histogram, photo.auto-tone, photo.auto-lens, photo.auto-straighten, photo.denoise, photo.ai-mask, photo.copy-settings, photo.crop, settings.patch, library.export"
---

<!-- mcp -->
> RapidRAW Web recipe. Use the `rapidraw` MCP server: `rapidraw_status`, then `rapidraw_get_edit` and
> `rapidraw_preview` of the photo, then run the steps below with `rapidraw_run` (command ids such as
> `photo.ai-mask`; parameters in `rapidraw_commands`) or slider changes with `rapidraw_apply_adjustments`.
> Check with `rapidraw_preview` and refine. `rapidraw_undo` reverts a run. Ask before exporting.
> Commands this recipe uses: `library.cull`, `library.flag`, `library.tag`, `photo.inspect`, `photo.histogram`, `photo.auto-tone`, `photo.auto-lens`, `photo.auto-straighten`, `photo.denoise`, `photo.ai-mask`, `photo.copy-settings`, `photo.crop`, `settings.patch`, `library.export`.
<!-- /mcp -->

# Sport Action

Sport is a speed job: most of the value is in the selection and the crop, the edit is short and the same for
all photos of one venue.

1. **Cull each burst for the peak:** ball in the frame and near the player, full stretch or contact, face
   and eyes visible, both feet off the ground, clean gap between players. Rank with `library.cull` (AI clients:
   `rapidraw_rank`). For bursts use `similarity: "high"` first, which leaves one frame per action; the
   automatic winner is the technically best frame, so compare it with its neighbours for the ball and the
   expression. `keepDuplicates: true` shows the whole burst again.
2. **Sharp means the athlete, not the background.** Drop frames focused on the crowd or the net. Panning
   shots have a blurred background and moving legs on purpose: keep them when the face, helmet or number is
   sharp (AI clients: `keepSoft: true` or `blur: "low"` for panning and motorsport).
3. **Keep the story as well:** goals, celebrations, disappointment, the bench, the referee, the result.
4. **One base per venue and light, starting values:** exposure +0.1..0.5, contrast 12..22,
   highlights -15..-30, shadows +10..25, whites 0..8, blacks -8..-3, clarity 8..15, structure 5..12,
   vibrance 5..10, saturation 0. Keep `brightness` within ±0.5; +1 is already strong. White shirts in sun: take
   highlights to -40 and leave whites at 0.
5. **White balance first indoors.** Hall and floodlight casts: use temperature and tint in steps of 3 to 5 until
   white lines and shirts are neutral. Lamps that flicker give frames of one burst a different colour
   and brightness, so check frame by frame and correct exposure and temperature with `settings.patch`.
   Team colours must stay true: no `hsl` shifts and no strong colour grade on shirts. Grass that is too loud:
   `hsl` greens {saturation -8..-15}, yellows {saturation -5}, unless a team plays in green or yellow.
6. **Denoise before sharpening:** daylight up to ISO 1600 none; ISO 1600 to 6400 BM3D 50..65; indoor and night
   games above that AI 40..60. BM3D is much faster, so offer it first for a deadline. AI clients: ask for the
   speed after `rapidraw_analyze` and use one `rapidraw_process` job for the set.
7. **Sharpen carefully:** sharpness 15..30, on noisy files 8..15 with sharpnessThreshold 15..30. Sharpening
   does not repair missed focus or motion blur; choose another frame.
8. **Mask only the photos that need it:** `photo.ai-mask` subject with exposure +0.15..0.3, shadows +10..18,
   clarity +5 for a face under a cap or helmet or against the light. To calm a busy crowd, darken the whole
   photo by 0.1..0.2 EV and lift the subject by the same amount. With several players the mask can take the wrong
   one: look at the preview.
9. **Crop:** straighten first (pitch line, horizon, net post), then `photo.crop` to 3:2, 4:5 or 16:9. It
   crops around the current centre; for an athlete at the edge set `crop` in pixels with `settings.patch`. Leave
   space in the direction of movement, do not cut off the ball, hands or feet. After a tight crop
   check the noise and sharpness again and keep at least the pixels the export needs.
10. **Copy the base** with `photo.copy-settings` to photos of the same venue and light, without masks and
    crop. A match that starts in sun and ends under floodlights needs two bases.
11. **Verify** the brightest shirt, the darkest face and the highest ISO: highlight clipping under 1 %, median
    0.35..0.60, no waxy skin, no tile grid in the smooth background.
12. **Export only when asked:** press and web JPEG quality 85..90, `longEdge` 2048..3000; prints quality 92..95
    at full size. Tags with factual names (teams, event) only as the user gives them; do not guess a
    player from the shirt number.

For press and competition use do not add, remove or replace anything in the photo; crop, tone, colour and noise only.
