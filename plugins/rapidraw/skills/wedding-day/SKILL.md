---
name: wedding-day
description: "Cull and edit a whole wedding as one consistent set: protected white dress, natural skin, readable dark suits and matching colour from the ceremony to the dance floor. Edits the photo in RapidRAW through the rapidraw MCP server."
metadata:
  title: "Wedding Day"
  triggers: "wedding, the wedding, vjenčanj, vjenčanja, vjenčanje, svadb, svatov, mladenk, mladenac, mladenci, bride and groom, ceremony, first dance, prvi ples"
  rapidraw-commands: "library.cull, library.flag, library.tag, photo.inspect, photo.histogram, photo.auto-tone, photo.auto-lens, photo.auto-straighten, photo.denoise, photo.ai-mask, photo.mask-adjust, photo.copy-settings, photo.crop, settings.patch, library.export"
---

<!-- mcp -->
> RapidRAW Web recipe. Use the `rapidraw` MCP server: `rapidraw_status`, then `rapidraw_get_edit` and
> `rapidraw_preview` of the photo, then run the steps below with `rapidraw_run` (command ids such as
> `photo.ai-mask`; parameters in `rapidraw_commands`) or slider changes with `rapidraw_apply_adjustments`.
> Check with `rapidraw_preview` and refine. `rapidraw_undo` reverts a run. Ask before exporting.
> Commands this recipe uses: `library.cull`, `library.flag`, `library.tag`, `photo.inspect`, `photo.histogram`, `photo.auto-tone`, `photo.auto-lens`, `photo.auto-straighten`, `photo.denoise`, `photo.ai-mask`, `photo.mask-adjust`, `photo.copy-settings`, `photo.crop`, `settings.patch`, `library.export`.
<!-- /mcp -->

# Wedding Day

A wedding is many small shoots in different light. Edit it scene by scene (getting ready, ceremony, group
photos, couple, reception, dance floor), then match the scenes to each other. For one retouched portrait use
the `clean-portrait` skill.

1. **Cull for moments, then for technique.** Rank with `library.cull` (AI clients: `rapidraw_rank`). Keep the
   one-off moments even when they are a little soft or grainy: rings, vows, kiss, parents' reactions, speeches,
   first dance. Check that every part of the day and all close family are still in the selection; a ranking
   does not know who the parents are. Group photos: compare every frame yourself, the best one has all eyes open and
   nobody hidden. AI clients: `keepClosedEyes: true` for prayers, kisses and tears, where closed eyes are right.
   Suggest rejects, never delete, and flag only when asked.
2. **Choose one anchor per scene:** a photo with the dress, skin and a dark suit in it. Edit the anchors first.
3. **Anchor, starting values:** auto-tone, then highlights -20..-40, whites -5..-20, shadows +10..25,
   blacks -5..0, contrast 5..12, clarity 0..5, vibrance 3..8, saturation -3..0. Set brightness with exposure
   (+0.2..0.5 for a light, airy set); leave the `brightness` slider within ±0.5, because +1 is already strong.
   The dress must keep its lace and folds: lower the exposure before you accept white fabric without texture.
4. **Colour:** correct the cast with temperature and tint in steps of 3 to 5 until the shadow side of the
   dress is close to neutral, then look at the skin. Warm evening and candle light stays warm; remove about half
   of it, not all. Grass that reflects green onto the dress and chins: `hsl` greens {saturation -10..-20}, yellows
   {saturation -5..-10} and tint +2..5. Skin too red after champagne: `hsl` reds {saturation -5..-10}.
5. **Masks, few and light:**
   - `photo.ai-mask` subject on the couple when they stand against a window or the sky: exposure +0.15..0.35,
     shadows +8..15, clarity 0;
   - sky mask on outdoor portraits: exposure -0.2..-0.4, highlights -10..-20;
   - AI clients: a `face` mask with exposure +0.1..0.25 for faces under hats and veils.
   A subject mask also contains the dress: if the dress clips, give that mask highlights -15..-25.
6. **Denoise by scene, not for the whole day.** Daylight up to ISO 1600: none. Church and reception
   (ISO 1600 to 6400): BM3D 50..65. Dark dance floor: AI 35..55, so that hair and lace keep detail. AI clients:
   `rapidraw_process` with mode `mixed`, after the user chose the speed from `rapidraw_analyze`.
7. **Match the set.** Copy the anchor to its own scene only (`photo.copy-settings`, without masks and crop),
   then correct single frames with exposure and temperature. Use the same contrast, vibrance and grade in all
   scenes; only exposure, white balance and denoise may differ. Compare the anchors side by side: the dress must have
   the same white everywhere and one person the same skin colour.
8. **Dance floor:** keep the coloured light, it is the atmosphere. Do not neutralise it; lower
   `hsl` blues or magentas saturation by 10..20 where it covers a face.
9. **Black and white** only as an extra version for harsh mixed light, not for the only photo of a moment.
10. **Verify:** `photo.histogram` on every anchor: highlight clipping under 1 % (lamps and candles may
    clip, the dress may not), median 0.40..0.65 by day and 0.20..0.45 at the party. Straighten buildings and
    altars with `photo.auto-straighten`, but look at the result: it can follow a leaning person.
11. **Export only when asked,** with a confirmed folder: for print and archive JPEG quality 92..95 at full size
    (no `longEdge`), for the online gallery quality 85..90 with `longEdge` 2048..3000. Two sizes are two exports
    into two folders.

Pitfalls: skin smoothing by negative clarity on the whole photo, orange skin from a warm look on top of warm
light, one preset over sun and tungsten, heavy vignette or halation around a white dress, trendy looks that
the couple did not ask for.
