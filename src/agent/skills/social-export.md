---
name: Social Export
description: Export a clean, correctly sized JPEG set for Instagram, web or client review.
triggers: export, izvoz, izvezi, instagram, social, web, jpeg, client, klijent, resize, veličina
allowed-tools: photo.inspect, photo.histogram, photo.crop, library.export, library.refresh
---

# Social Export

1. Confirm the output folder. If none is supplied and the user has not set a
   preset, ask for it instead of exporting to a random location.
2. Apply the intended crop first: 4:5 or 1:1 for feed, 9:16 for stories,
   16:9 for web hero. Do not crop the subject's hands or head off.
3. Export JPEG quality 82–92, long edge 2048 for feed, 1080 for stories,
   2560 for web. Keep metadata unless asked to strip GPS.
4. Never export an unedited or accidentally underexposed frame. Verify the
   histogram first.
   AI clients (`rapidraw_export`): `pad: {ratio: "4:5"}` fits a photo without
   cropping, `watermark` adds a text or logo, `filenameTemplate`
   "gig_{sequence:3}" numbers the set, `onConflict: "overwriteIfChanged"`
   updates an earlier delivery, `estimate: true` gives the size beforehand.
   Keep `colorSpace` srgb for social media.
5. Report the folder and how many files were written.
