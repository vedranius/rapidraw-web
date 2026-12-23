# rapidraw-web changelog

Versions of the web layer ([`rrweb/VERSION`](VERSION)). Every release also names the RapidRAW base it contains: `rapidraw-v<RapidRAW>-web-v<web>`. What's new in the upstream editor is in [RapidRAW's releases](https://github.com/CyberTimon/RapidRAW/releases).

## 1.22.3

- **Burst denoise under changing stage light.** A spotlight that goes on or off within a burst left dark shapes with ragged edges and coloured blotches: small changes of the light were averaged in, large ones were not, and the border between both showed. Every frame now gets the local brightness and colour of the sharpest frame before it is merged. The result has the light of that one moment, and lit areas use more frames, so they are cleaner.
- `rapidraw_merge` names the frame that everything is matched to (`reference`), and measures the noise before and after against it.

## 1.22.2

Burst denoise, after a first try on a real concert burst (ISO 12800):

- **Fewer ghosts behind a moving performer.** An arm of nearly the same brightness as what is behind it used to disappear in the noise when the frames were compared, and left blotches and dark shapes. Frames are now also compared over wider areas, where such movement shows. What moves comes from the sharpest frame and keeps its noise; the still parts of the photo are as clean as before.
- **The merged photo starts with the camera's colours**, like the single RAWs, instead of darker and bluer: the DNG now carries the camera's JPEG of its sharpest frame, which *Match camera* needs.

## 1.22.1

Studio, after a second try on four concert RAWs (ISO 6400 to 12800):

- **Noise is now removed on dark RAWs too.** They measured clean, because their noise shows only when the look brightens the photo; the ISO counts now as well. `denoise: "bm3d"` or `"ai"` always runs when asked for.
- **The head is found by RapidRAW's face mask**, and without a visible face by the outline of the body. In a group the big face near the middle counts. A raised arm is no longer taken for the head, which moved the effects and the band name.
- **Glitch** keeps the whole head clean, also in profile, and in a group every face.
- **Many photos in one go no longer run out of memory:** the AI models are freed after every step. On a graphics card with 6 GB the fourth photo hung before. On Linux the memory they used goes back to the system too. `rapidraw_process` with AI masks and AI denoise does the same.
- **A job that is killed leaves nothing in the edit of a photo:** Studio works on a temporary copy.
- **Light in one colour** gets a neighbouring colour (red with amber, blue with cyan) instead of the opposite one.

## 1.22.0

The new features of RapidRAW 1.7.4, for AI clients through the MCP server and without an open browser tab.

- **`rapidraw_merge`: HDR, panorama, focus stack, burst denoise and long exposure.** It also finds the sets in a folder by itself (brackets, bursts, panoramas), and shows a preview before anything is saved.
- **`rapidraw_video`: a video from photos, clips and music.** Cuts on the beat, slow zooms and a 3D camera move on stills, transitions, titles, captions from speech, vertical or wide. It writes an MP4 and a RapidRAW video project, which opens in the desktop app; the browser version of RapidRAW has no video editor.
- **The library:** `rapidraw_library` searches with RapidRAW's query language and finds duplicates, `rapidraw_albums` makes albums and smart albums, `rapidraw_metadata` writes captions, credits and places for a whole set, `rapidraw_keywords` tidies and suggests keywords, and `rapidraw_snapshots` keeps versions of an edit, compares and restores them. Everything can be undone; photos are never deleted.
- **More export options:** WebP, JPEG XL and AVIF, HDR JPEG with a gain map, Display P3 and other colour spaces, watermark, border, removing the location, numbered names, and skipping what did not change.
- **Fog, relight, background blur, RapidRes, shake reduction, matching the camera's JPEG and black and white** now work for AI clients and in the AI Editor. AI masks can be inverted (blur everything except the performer) or chosen by distance. New skill *Stage Atmosphere*.
- **Fixed:** effects set by an AI client did not show until the photo was opened in the editor, `{sequence}` in file names was always 1, a negative relight ambience was refused, and exporting into a new folder failed.
- CI now compares every call of the web layer with RapidRAW's commands, so a changed command is found before a release.

## 1.21.0

- **Upstream RapidRAW v1.7.4 and everything after it is included** (39 commits): AI object removal that takes shadows and reflections along, a *Match camera* switch that starts RAWs with the look of the camera's own JPEG, HEIC on Linux, one brush with normal, flow and smart modes, offline drives in the library, much less graphics memory for the foreground mask, better focus stacks shot handheld, a 3D camera move for stills in video projects, and more. Details are in RapidRAW's README.
- **Quick Erase for AI clients, without an open tab:** `rapidraw_erase` takes a photographer's hand, a mic stand or a sign out of a photo. The client marks the place on the preview, RapidRAW finds the object and fills the gap. Works on RAWs and on rotated or cropped photos, can be undone, and earlier erasures can be taken away again.
- **Culling can also judge the picture, not only its sharpness.** `rapidraw_rank` has a new `aesthetic` option (concert, portrait, sport, landscape, general): a local CLIP model prefers clean, well lit frames over ones blocked by hands and heads, seen from behind or empty. Soft frames and closed eyes still lose. Off by default; the first use downloads about 600 MB. It cannot compare two expressions, `rapidraw_ai_review` does that.
- **Four new skills:** *Wedding Day*, *Sport Action*, *Natural Landscape* and *Night Sky*, in the AI Editor and for AI clients.
- **Beta versions for those who want them early:** *Files → Updates… → Also offer beta versions* (or `RR_UPDATE_CHANNEL=beta`). Off by default, and a newer stable version always wins. The dialog now also says when GitHub can't be reached.
- **Fixed: after a server restart every preview of the open photo failed** until it was opened again. The tab now notices the restart and opens the photo by itself.
- **Fixed: deleting in *Files*** works with the new RapidRAW, and it now says so when a file could not be moved to the trash. The AI Editor's lens blur, relight and fog make their depth map again, and converting negatives uses RapidRAW's new non-destructive setting.
- **AI masks and erasures take about a quarter of the space** in the `.rrdata` files, without any loss. Files stay readable by desktop RapidRAW.

## 1.20.1

Studio, after a first try on real concert photos:

- **Noisy photos are denoised by themselves**, by the noise measured in the photo, for the Studio picture only. The edit of the photo is never changed, and a photo whose edit already denoises keeps its setting.
- **Neon Outline** draws a thin, smooth glowing line instead of a thick, shaky one.
- **Headliner:** the band name is always readable. With room above the head it stands behind it, otherwise in front at the bottom. The letters look like chrome, not white.
- **Glitch** keeps the face clean, **Prism** shows streaks of light instead of pieces of faces, the echoes of **Ghost Echo** are clear.
- **Stadium Beams** and **Inferno:** added light falls on lit parts only, black clothes stay black.
- Own recipes: new `line` layer and `mask: "face"`.

## 1.20.0

- **New: Studio. From a RAW to a finished, spectacular concert picture in one step.** Right-click a photo → *Productivity → Studio*, pick a look, done. RapidRAW develops the photo and finds the performer, [Blender](https://www.blender.org) renders beams in haze, sparks and 3D letters, [GIMP](https://www.gimp.org) adds prism, glitch and halftone effects, and [PhotoCraft](https://github.com/storytold/photocraft) builds the layers. All are free and work without a window. Nine looks: Stadium Beams, Inferno, Prism, Ghost Echo, Headliner (the band name in 3D behind the performer), Glitch, Neon Outline, Gig Poster and Zoom Burst. Added light takes its colours from the stage lights in the photo.
- Every picture is a new JPEG (with the camera data of the photo) and a layered PSD in a `Studio` folder next to the photo. The original and its edit stay as they are.
- **AI clients get the same through the MCP server:** `rapidraw_studio` makes the pictures, also with recipes of their own; `rapidraw_apps` shows which programs are installed and talks to them. Any other MCP server (ComfyUI, Krita…) can be connected in `mcp-apps.json` on the server and used through RapidRAW's. New skill *concert-studio*.
- `rrweb/studio/setup.sh` installs PhotoCraft, GIMP and Blender on Linux. Programs that are missing are named in the Studio, and looks that don't need them still work. Details: [`AI_MCP.md`](../AI_MCP.md), section 6.

## 1.19.1

- **Fixed: the web UI of 1.19.0 stayed blank in the browser** (#71, thanks to `stefan-buildSCI` for the report and the cause). A Tauri module that upstream started to use was not replaced by its web version. The build check now fails when such a replacement is missing, and CI opens the page in a real browser before a release.

## 1.19.0

- **Upstream RapidRAW v1.7.3 and everything after it is included** (112 more commits on upstream `main`, 219 in total since 28 November): face- and eye-aware culling with a review view, hierarchical keywords and keyword suggestions, undoable library actions, a faster parallel JPEG encoder for thumbnails, capture sharpening, object tracking and more for video. Where upstream rewrote something rapidraw-web had its own version of (culling, metadata undo, thumbnail encoding), upstream's version is now used and our layer sits on top of it.
- **It stays 1:1 with RapidRAW.** The daily sync now checks every upstream merge (TypeScript, MCP tests, Rust build) before it reaches `main`. A conflict or a merge that does not build goes to the `upstream-sync` branch, where Claude Code resolves it with the rules in [`rrweb/UPSTREAM_SYNC.md`](UPSTREAM_SYNC.md) through your Claude subscription (repository secret `CLAUDE_CODE_OAUTH_TOKEN`) and opens a pull request; without the secret an issue is opened as before. The sync had stopped at the first conflict until now.
- **The MCP server learns how you edit.** Every edit an AI client makes through `rapidraw_apply_adjustments` or `rapidraw_process` is remembered with its scene (concert, portrait, wedding…), ISO and request, together with the automatic check's result. The server also notices what you change by hand afterwards. New tools: `rapidraw_feedback` stores your verdict (a rating, a note, or a standing preference such as "never orange skin"), and `rapidraw_learned` returns the lessons for the photos at hand: your preferences, the corrections you usually make, the values you keep, and recipes you liked or disliked. `rapidraw_ai_plan` uses them automatically, and the Claude Code skills and the *edit-planner* agent start from them. Everything stays in `mcp-learning.json` on your server.
- **MCP ranking uses the new culling:** `rapidraw_rank` drops near-duplicates, soft frames and frames with closed eyes (`keepClosedEyes` keeps them), with `similarity` and `blur` as low/medium/high. Tags are written as RapidRAW keywords (`Concert > Rock` makes a nested keyword).
- **Fixed: one-click update of an extracted AppImage** (`--appimage-extract`, used where FUSE is missing): the new version is extracted next to the running one and swapped in, then the service restarts.
- The relay compares the RR_AUTH password in constant time. The web layer now passes upstream's ESLint, Prettier and rustfmt checks.

## 1.18.4

- **Saved AI Style profiles can now be edited directly.** User profiles get an edit button with the usual look sliders (contrast, brightness, saturation, temperature, highlights, shadows, grain and vignette); the selected profile preview updates while editing, and changes can be saved or discarded. Built-in looks stay immutable and can be saved as a copy.
- The large profile preview is now clickable and opens the same full-viewport inspection used by the AI Style suggestions.

## 1.18.3

- **Upstream RapidRAW v1.7.1 is included** (the next daily mainline build after v1.7.0): the new video workspace, WebGPU AI runtime on Linux, native panorama/merge refactors, export records and HIF decoding. The AI Style, AI Editor, culling and AI export preparation layers are preserved.
- **Web layer adapted to the new video and desktop APIs:** shims for webview drag/drop, `Window`, `documentDir`/`videoDir` and dialog filter types, plus updated thumbnail/slider compatibility checks.
- The generated MCP catalog and skills are refreshed for the new release so the MCP server and CI stay in sync.

## 1.18.2

- **RapidRAW Web and PhotoCraft work together.** The Claude Code plugin gets the *photo-studio* skill: the AI decides per request which engine does the work. RAW development, global and masked edits, denoise, culling and batch export stay in RapidRAW; double exposures, combining several photos, effects limited by a mask, text, covers and posters go to [PhotoCraft](https://github.com/storytold/photocraft), an open-source layered editor with its own MCP server. RapidRAW always goes first and hands over a full-size 16-bit TIFF with its metadata; PhotoCraft saves a layered `.pcraft` master and the JPEG. `rrweb/photocraft/setup.sh` connects PhotoCraft to Claude Code next to RapidRAW (it installs it into your home folder if it is missing, and lets it read and write only the folders you give it).
- **New look: Stage Fire & Ice.** A loud rock and metal concert grade measured on about a hundred published concert photos: stage light reduced to two colours (fire orange-red and ice cyan), low key with a soft black floor, warm highlights with glow, gritty faces, a deep vignette and a zoom-burst edge around a sharp performer. It works in the AI Editor and for whole galleries through `rapidraw_process`. The *stage-looks* skill adds the PhotoCraft recipes on top: a precise zoom-burst or spin edge, glowing beams, face grit, double exposure, a gallery cover and social story frames.

## 1.18.1

- **AI on the server uses your subscription, never the API by accident.** Culling and the other AI calls of the MCP server now go through the Claude Code CLI on the server, signed in with your Claude plan, or the Gemini CLI signed in with your Google account. The CLI runs without any API key in its environment, and a run that would still use an API key is stopped. Per-token API billing happens only if you choose it (`RR_AI_PROVIDER=anthropic` or `gemini` with a key). `rapidraw_status` shows who pays.
- **Work is delegated to the model that fits it.** Culling goes to a fast, cheap model (Haiku), the edit plan of a set to a mid model (the new `rapidraw_ai_plan`, Sonnet), and photos that still fail the automatic check after the simple fix to the strongest model (`rapidraw_process {rescue: true}`, Opus). Plans and rescue patches are checked against the slider ranges before they are used. Models are configurable per kind of work.

## 1.18.0

Fixes for everything that went wrong while processing a real concert (144 photos at ISO 12800) through the MCP server, plus a way to process a whole shoot on the server without a browser.

- **Whole shoots are processed on the server, without a browser tab.** New MCP tools `rapidraw_process`, `rapidraw_export`, `rapidraw_ai_mask` and `rapidraw_analyze` run as background jobs: they return a job id at once, and `rapidraw_job` shows progress, waits (up to 50 s per call, below AI clients' timeouts), cancels, resumes after a restart and undoes a job's edits. One heavy job runs at a time; when the queue is full the server answers "busy" instead of freezing the computer. Previously almost every long call timed out in the AI client while the work went on, and parallel calls froze the laptop.
- **Four processing speeds.** Before processing, the AI asks which speed you want and shows how long each would take for these photos: *none* (very fast, no denoise), *BM3D* (fast), *mixed* (BM3D or AI per photo by its measured noise) and *AI* (very slow). The noise of every photo is measured, so clean frames never get the slow AI denoise. For a resized export, AI denoise now runs at twice the output size instead of on the full 26 MP photo.
- **Every exported photo is checked automatically.** White or black frames, a crushed subject, the grid of denoise tiles and a denoise that had no effect are detected, fixed once and exported again; anything left is reported.
- **Fixed: brightness +12 made photos white.** The adjustment reference told AI clients that brightness went from -100 to 100; it is -5 to 5, and +1 is already strong. Values outside the range of any slider are now refused, in the MCP server and in the AI Editor.
- **Fixed: a visible grid on AI-denoised photos.** Denoise tiles now overlap more, so their seams no longer show in smooth dark areas.
- **Fixed: BM3D and AI denoise were missing from AI previews, and exports could skip denoise.** Previews for AI clients now show the denoise, and an export waits for the denoise its edit asks for instead of writing the photo without it.
- **Fixed: high CPU for hours after a restart.** Background AI work now waits while an export runs, and AI uses every core but two, so the computer stays usable. The Linux service also runs at a lower CPU priority.
- **Fixed: commands from an AI ran minutes later.** A plan that the open tab cannot start within 45 s is now dropped instead of running later and overwriting newer edits. Slider changes are always saved directly on the server.
- **Cheap models for culling.** `rapidraw_ai_review` lets a cheap vision model on the server (Claude Haiku or Gemini Flash, with your API key) judge borderline frames, so the expensive model never looks at hundreds of photos. The Claude Code plugin adds the *concert-processing* skill and three subagents that pick the model by the kind of work: *photo-culler* (Haiku), *edit-planner* (Sonnet) and *photo-rescuer* (Opus, only for photos that still fail the check).
- `rapidraw_list_images` is paged and filtered (flag, colour, rating, extension). `rapidraw_set_library` can also mark the JPEG of a RAW+JPEG pair. `rapidraw_status` shows the server's load, running jobs and the configured models.
- AI denoise and masks can use an NVIDIA GPU on Linux: install `onnxruntime-gpu` and point `ORT_DYLIB_PATH` at it.
- The log is no longer flooded with warnings about Fujifilm JPEG files.

## 1.17.0

- **Library thumbnails are made faster.** Thumbnails are now encoded with a SIMD JPEG encoder, which takes half the time of the old one, and the small thumbnail is scaled from the medium one instead of again from the whole photo. Thumbnails of unedited RAW files, which come from the camera's embedded preview, take about 25 % less time in total: five Canon and Nikon RAWs went from 0.78 s to 0.56 s. The quality setting and chroma subsampling are the same, so the thumbnails look the same.
- **Folders you come back to load their thumbnails from the browser's cache.** The relay now marks every file with an ETag and answers *304 Not Modified* when the browser already has it, instead of sending the same thumbnail again. Thumbnails are kept in the browser for an hour. This helps most over Wi-Fi, a VPN or a tunnel. The web UI itself gets the same treatment after a reload.
- **Docker image.** `docker run -p 8780:8780 -v ~/Pictures:/photos ghcr.io/vedranius/rapidraw-web` runs RapidRAW Web on a server, for amd64 and arm64. Use the GPU with `--gpus all` (NVIDIA) or `--device /dev/dri` (Intel/AMD). A ready `compose.yml` with the GPU and password options is in [`rrweb/docker`](https://github.com/vedranius/rapidraw-web/tree/main/rrweb/docker). A new image is built and tested after every release.
- **Every release tests its own one-click update.** After each release, GitHub Actions installs the previous version on Windows, macOS and Linux (`.deb` and AppImage), updates it to the new one with the same code as the *Update now* button, and checks that the new version runs. If it fails, an issue is opened.
- **Performance benchmark in CI.** A weekly run, and every change to decoding, culling or thumbnails, times AI culling and library thumbnails on real Canon and Nikon RAW files in a release build and shows the times on the run's page. It fails if culling from the embedded previews stops being clearly faster than developing every RAW, or ranks the photos differently.

## 1.16.3

- **Fixed: a batch of MCP previews could freeze the whole computer.** When an AI app asked for many photo previews at once (for example while editing a concert set), each one developed the full RAW in parallel, used up all RAM and pushed the machine into swap until it stopped responding. Full-image previews now render two at a time and wait for room in the app's memory budget, and AI culling analyses at most four photos at a time instead of one per CPU core.
- The memory budget now follows a systemd `MemoryMax` or container limit, not only the machine's RAM.
- The Linux `rapidraw-web` user service now sets `MemoryHigh`/`MemoryMax`, so if memory ever runs away only RapidRAW Web restarts, not the whole desktop.

## 1.16.2

- **AI culling is about 3–4× faster on RAW files.** Sharpness and focus are now measured on the full-size JPEG preview that the camera embeds in every RAW, instead of developing the whole RAW first. Exposure, colour and the duplicate check use a 1024 px copy of that preview. In tests on Canon (5D Mark II, 40D sRAW, EOS M) and Nikon RAWs, five photos took 0.96 s instead of 3.5 s, the photos were ranked in exactly the same order, and the scores differed by at most 0.015. The numbers are scaled so the *blur threshold* keeps the same meaning.
  - When a RAW has no embedded preview, or one smaller than 1280 px, culling develops the RAW as before. JPEG, TIFF and other non-RAW files are unchanged.
  - *Full RAW decode (slower)* in the culling dialog brings back the old way of measuring.
  - The MCP ranking tool (`rapidraw_rank`) and the AI Editor's culling get the same speed-up.

## 1.16.1

- **AI picks the best photos of a whole shoot.** The new MCP tool `rapidraw_rank` scores a folder with content-aware culling. It keeps the best frame of each burst, drops soft frames and returns the top N with ISO. `rapidraw_set_library` flags picks and sets stars, colour labels and tags on many photos at once, also without an open tab. The new **Concert Best Of** skill chains it all: pick the best 50, edit them together, denoise only high-ISO frames, flag them as picks. Example prompt: "Go through the concert in folder X, pick the best 50, edit them consistently, denoise where the ISO is high and flag them as picked."
- **Install on Linux with one command.** `curl -fsSL https://raw.githubusercontent.com/vedranius/rapidraw-web/main/rrweb/install.sh | sh` picks the `.deb`, `.rpm` or AppImage for your distribution and CPU, checks its SHA-256 and installs it. Add `-s -- --server` to also start RapidRAW Web as a service on a machine without a screen (now and at boot), or `-s -- --appimage` to install into `~/.local/bin` without sudo.
- **Fixed: one-click update of a `.deb`/`.rpm` failed when RapidRAW Web runs as root** (for example in Docker), because it looked for `sudo`. Running as root, it now installs directly.

## 1.16.0

- **MCP server for AI apps.** RapidRAW Web now serves MCP at `http://<server>:8780/mcp`. Claude Code, Claude Desktop, Cursor, VS Code, Codex and other MCP clients can list photos, look at GPU previews, read and change any adjustment, and run every AI Editor command (AI masks, denoise, HDR, panorama, focus stack, crop, styles, LUTs, rating, culling, export) in the open RapidRAW Web tab. Every run is snapshotted and can be undone. Exports and resets need explicit confirmation. Local programs need no token; other computers, tunnels and proxies use the token shown in the app.
- **AI skills, installed in one click.** The editing recipes (concert, portrait, HDR, panorama, focus stack, high ISO, noir, editorial colour, social export, culling) are Agent Skills and MCP prompts. Install everything into Claude Code with `claude plugin marketplace add vedranius/rapidraw-web` and `claude plugin install rapidraw@rapidraw-web`. You can also install from any git repository or .md URL in *AI Editor → AI clients (MCP)*, where clicking again updates them, or download a .zip for Claude.ai.
- **New AI Editor tab "AI clients (MCP)"** with ready-to-copy configs for each AI client. Docs: [AI_MCP.md](https://github.com/vedranius/rapidraw-web/blob/main/AI_MCP.md).
- **One-click updates.** When a new rapidraw-web release is published, a green **Update** badge appears next to the version at the top of the page, and an *Update now* button in the RapidRAW Web window on the server. Clicking it shows what's new; *Update now* downloads the right installer for the server (Windows, macOS Intel/Apple Silicon, Linux x64/arm64), checks its SHA-256 against GitHub and installs it. RapidRAW Web then restarts by itself and the browser reconnects; your edits are kept.
  - Windows: the installer runs in passive mode and starts RapidRAW Web again. macOS: the app is replaced in place. Linux: an AppImage replaces itself; `.deb`/`.rpm` are installed through the system password prompt on a desktop, or with passwordless `sudo` on a server (otherwise the badge shows the one command to run).
  - The server checks GitHub at start and every 6 hours. Turn it off with `RR_NO_UPDATE=1`.
  - This is the first version that can update itself: to get it, install this release over the old one once.
- **Faster first load over Wi-Fi, VPN or a tunnel.** The relay now sends the web UI brotli-compressed: about 1.4 MB instead of 5.5 MB, so the editor opens several times faster on slower connections. Photos and previews are unchanged.
- **Automatic checks for every change.** A new GitHub Actions workflow (`rapidraw-web CI`) tests the relay, starts it and loads the UI, builds the web UI, the bridge page and the desktop UI, renders the release notes, and runs the Rust tests on every pull request, in a few minutes instead of the full platform builds.

## 1.15.6

- When the style-count slider asks for more looks than the detected scene has distinct built-in profiles, AI Style now creates **session-only variations of the best-fitting looks** (Soft, Bold, Cinematic, Pastel, Punchy, Airy) instead of returning fewer cards or filling a concert with landscape/food presets. Save any variation as a profile to keep it permanently.
- The same variation profiles are available to the per-photo assignment batch and the interactive Apply & next workflow.

## 1.15.5

- **AI Style is now a full-screen workspace.** The modal uses almost the whole app window, previews are much larger, and clicking any suggested look opens a full-viewport preview so the edit can be judged before applying.
- **No more stale previews when switching photos.** Selecting another photo from the dropdown or the style sidebar clears the old images immediately and shows a loading state until that photo's previews arrive.
- **Choose 1–16 suggested styles.** A slider sets how many directions AI Style generates for each photo; the backend recommendation limit follows it.
- **Interactive tab for batch work.** Photos are grouped in the sidebar by assigned style with small thumbnails under each style name. Pick a photo, choose a style, then use *Apply & next* to apply only that photo and move to the next one; or use *Apply assigned (N)* for the whole plan. Photos can be skipped or assigned different styles independently.
- Suggested looks can be saved as user profiles, and user profiles can now be renamed from the Profiles tab; built-in looks remain immutable but can be saved as a copy for reuse.

## 1.15.4

- **AI Style suggestions now work per photo.** With several photos selected, each one keeps its own recommended look. Assign a different look to each photo, assign one look to a group, or use the same look for the whole selection. A photo can also be skipped; it is not touched by **Apply assigned**.
- Candidate cards now **Assign** instead of immediately applying to the whole selection. Use *Apply to this photo* for a single photo or *Apply assigned (N)* to apply every assignment in one batch; the existing sidecar undo still works for each apply.
- Added the `apply_style_assignments` backend command, which builds per-photo adaptations and writes/regenerates thumbnails once for the whole assignment set.

## 1.15.3

- **AI Style now reads the scene and the people, then proposes several directions.** It recognises concert, festival, portrait, wedding, landscape, street, night, food, sports and wildlife from the content tags, and falls back to ISO, exposure and colourfulness when a folder has not been AI-tagged yet. Person and performer tags are surfaced as a separate subject signal.
- **Four different looks instead of one, with colour first.** Each photo gets a recommended colour/film treatment plus alternatives; monochrome stays available when the light or the tags make it credible, but it can no longer become the automatic default for every low-key stage photo. The auto pass now uses the same colour-first ranking.
- **New built-in looks that use the full editor:** *Concert — Clean Color* (skin-safe colour for high-ISO shows), *Portrait — Cinematic Color*, *Night — Neon Portrait* and *Documentary — Natural Color*. They combine HSL, three-way colour grading, curves, film LUTs, halation and RGB/luma noise reduction rather than a single preset slider.
- The Matches tab shows the scene, subject, confidence and the reasoning tags, then renders previews for the suggested looks so the choice can be made before applying.

## 1.15.2

- **Fixed AI Editor denoise failing with `Command batch_denoise_images not found`.** RapidRAW 1.6.9 removed the command that wrote denoised TIFF/PNG copies. The `photo.denoise` step now enables RapidRAW's non-destructive AI/BM3D denoise on the same photo and sets its amount, so it works with the new render pipeline and `Undo plan` restores the sidecar.
- The plan preview no longer treats denoise as a file-producing step; HDR, panorama, focus stack and negative conversion still redirect later steps to their saved result.

## 1.15.1

- **RapidRAW 1.6.9** is included (upstream v1.6.7 through v1.6.9: improved ORF white balance, the new render-source pipeline, Immich, storage management, viewer windows, edit-in-place and more). The AI layer remains on top of it: AI culling, AI Style and the 37-command AI Editor.
- **The web layer follows RapidRAW 1.6.9's Tauri Channels.** Live analytics (histogram and waveform) and community preset previews are streamed through the relay with a small binary framing, so they keep working in the browser instead of being silently dropped.
- The browser shim now provides `Channel`; `rrweb/check-shims.mjs` also follows the new `read_exif_for_paths` call shape. The RAF EXIF fast path is unchanged.

## 1.15.0

- **AI Editor: natural-language control of the whole editor.** Describe the result in plain language and RapidRAW builds an auditable tool plan for the current photo or selection. The catalog covers 37 commands: tone, curves, HSL, color grading, masks and AI masks, RAW denoise, HDR merge, panorama, focus stacking, crop, lens correction, LUTs, grain, halation, depth blur, relight, fog, metadata, culling and export.
  - The model only plans; RapidRAW executes locally and checks the result. Unknown command IDs are rejected, high-impact steps such as export or reset wait for a manual **Run**, and sidecars are snapshotted before a plan so **Undo plan** can restore them.
  - Works with **Ollama**, any **OpenAI-compatible** endpoint or **Anthropic Claude**. The deterministic local planner remains available, and every failure reports which planner produced the plan instead of silently swapping models.
  - Includes a live selection/EXIF/histogram context, ten built-in photographic skills, custom skill import, per-step progress and a complete command reference.
- **AI Style: rich looks with per-image adaptation.** 15 built-in profiles, film LUTs, tag/CLIP matching, learned profiles and calibration, plus eight generated variants: Balanced, Soft, Bold, Film, Airy, Noir, Vivid and Editorial. The histogram guard pulls back exposure, highlights and saturation when a look would clip; previews support intensity, Before/After, a Recommended badge and undo.
- **AI culling that judges the photograph.** Composition, lighting, scene, subject and technical quality are considered together, with a review dialog, reasons and a keepers hand-off to AI Style. Rejects are never applied automatically.
- **AI commands cover the practical workflow**, including noise reduction, HDR, panorama, focus stack, export verification and folder creation, sidecar-safe metadata edits and an export-only scope guard.
- **Fixed: remote/on-demand RAW files could crash the whole server with `SIGBUS`.** Files on remote, FUSE and network mounts are now read into memory with retries, so a transient connection failure becomes an ordinary I/O error. Local files remain memory-mapped.
- **Fixed: the web UI could stay gray for minutes while a remote folder was listed.** Folder scans now run off the IPC thread, so opening a large remote library no longer blocks settings, previews and every other command. AI connector health checks now time out after 3 seconds.
- **Docs:** see [`AI_EDITOR.md`](https://github.com/vedranius/rapidraw-web/blob/main/AI_EDITOR.md) for the command catalog, skills, providers and safety rules.
- This release is based on **RapidRAW v1.6.6**. Upstream v1.6.7 is not included yet.

## 1.14.1

- **Fixed: RapidRAW Cloud's sign-in failed with "Maximum call stack size exceeded"** (in the browser console) instead of a plain "unavailable". The sign-in replaces the page's `fetch` and sends its requests through the HTTP plugin's `fetch`, which in the browser called the replaced one again, endlessly. It now uses the browser's own. Cloud sign-in still can't work from a browser (see the limitations in the README); the self-hosted AI connector does.
- Docs: the AI settings are under *Settings → General → Generative AI*.

## 1.14.0

- **RapidRAW 1.6.5** (Kelvin white balance, guided filter, pick and reject flags, reorderable panels, RapidRAW Cloud and more: see [its release](https://github.com/CyberTimon/RapidRAW/releases/tag/v1.6.5)). The automatic build for 1.6.5 had failed, because 1.6.5's cloud sign-in uses two Tauri functions the browser didn't have yet (`emit`, and `fetch` from the HTTP plugin). The build check now also looks inside the Tauri plugin packages RapidRAW uses.
- **Fixed: thumbnails could stay "loading" and photos didn't open when the connection was busy**, for example while the browser was copying a folder to the server over a slow uplink. The server dropped connections that were slow to answer its pings (after 15–30 s), and every event that arrived meanwhile, such as finished thumbnails, was lost. The server now waits 90 s, the browser 25 s. After a reconnect, the server replays the events the tab missed in the last 2 minutes.
- **Thumbnails of unedited RAWs are "light"**: RapidRAW 1.6.5 makes them from the embedded preview (now also for Fuji RAF), so they are made freely between edits. Full renders, of edited photos and other formats, still wait for the pauses and the photos next to the open one. rapidraw-web no longer writes RAF thumbnails into RapidRAW's cache itself, because RapidRAW now does the same on its own.
- Code comments are in English now, the same as in the version proposed to RapidRAW.

## 1.13.1

- **Fixed: on a Windows server, an on-demand folder with more than about 500 files never finished listing** (fewer with long file names). RapidRAW, and anything else that opened the folder, hung on it, and the whole folder stayed stuck until RapidRAW Web was restarted. Windows fetches a big listing in parts, each continuing after the last name of the previous one. The helper (`rrweb-fuse`) stored every name with an invisible character at the end, so "after the last name" always returned the last name again, and WinFsp kept asking forever. Folders of any size now list at once: 600 files in 16 ms, 1330 in 28 ms, 2000 in 37 ms on the server, plus the browser's own listing. Linux servers were not affected.

## 1.13.0

- **The filmstrip fills up while you edit.** Before, no thumbnails were made at all while a photo was open in the editor. Now they are made in short pauses between your edits (no change and no photo opening for about 1.5 s):
  - quick thumbnails (from the cache or the embedded JPEG) for every photo;
  - full renders only for the photos next to the open one in the filmstrip: the next 20 first, then the previous 5. When you move on to the next photo, its thumbnail is usually ready. For an edited photo in a folder used from another computer, rendering its thumbnail also brings the photo to the server, so it then opens faster.
  
  The other photos continue in the library. The top bar shows *Thumbnails 30 · between edits, 12 in library*.
- **It adapts to the server.** It starts with one thumbnail at a time. rapidraw-web measures how long slider previews and opening a photo take while a thumbnail is being made, compared with the time without one. If editing gets noticeably slower, it makes fewer at once and waits longer before starting (up to 8 s). If editing stays fast, it makes more at once (up to a quarter of the CPU threads, at most 4) and starts sooner. The server log (`relay.log`) records every change.

## 1.12.1

- **Fixed: everything could stop for minutes (thumbnail labels, opening a photo kept loading) when the connection between the browser and the server died silently.** In the reported case one connection stopped carrying any data at all, while the other connections between the two computers kept working. Neither side noticed for about 3 minutes, and the photo being opened at that moment failed. Now the browser checks the server whenever it hears nothing for 5 s. If there is no answer, it opens a new connection after about 19 s in total. Requests that were waiting and are safe to repeat (opening a photo, previews, listings, reading data) are sent again on the new connection instead of failing. Meanwhile the badge shows *Reconnecting…*. The server also closes connections that stop answering its pings (within 30 s).
- When several tabs or computers use the same server, a photo counts as open while it is open in any of them. Before, a tab showing the library could restart heavy thumbnails while another tab was editing.

## 1.12.0

- **Fixed: sliders sometimes took seconds to update in folders used from another computer (on demand), even on a LAN.** After every change RapidRAW saves your edit next to the photo and reads the photo's details. It does this on its main thread, so all the rendering waits until it finishes. On an on-demand folder, each such check made the server ask your browser for the whole folder listing again: about 1 s for a folder with 1330 files, and up to 10 s while the browser was also sending other data. The rendering itself took 0.1–0.5 s. The server now answers these checks from the listing it already has and refreshes it in the background. Its own changes (saved edits, renames, deletions) go straight into that listing. Checking a photo went from 1–1.2 s to 1 ms on the server. The browser also lists big folders faster.
- **Every change now shows its progress next to the slider:** a small ring with a percentage while the server renders the change and sends the preview. RapidRAW renders the whole image on the GPU in one pass and does not report how far along it is. The ring therefore fills by measured time: how long the same slider took before on this server, then the preview's transfer once the server reports it is done. If a change takes much longer than usual, the ring turns orange and shows the elapsed seconds. RapidRAW always renders only the newest state, so changes made in a row finish together with the last preview. Changes that don't come from a slider (curves, masks, crop…) show their name and progress at the top.
- Labels on thumbnails that aren't ready (*Queued #3 · ~5 s*…) moved to the top-left corner, so they no longer cover the file name.
- The server log (`relay.log`) also records RapidRAW commands that take longer than 1 s.

## 1.11.0

- **While a photo is open in the editor, no heavy thumbnails are made at all** (edited photos, which RapidRAW renders from the whole RAW on the GPU and, for folders used from another computer, after fetching the whole file). Only thumbnails RapidRAW already has in its cache still appear. Everything continues as soon as you go back to the library. Before, one at a time started after 15 s without changes and slowed the next slider move. Test with 40 edited RAFs: 9 thumbnails rendered during 30 s of editing before, 0 now.
- **Visible first:** thumbnails of the tiles you see right now (library and filmstrip) jump to the front of the queue.
- **How many are left, at the top:** *Thumbnails 37 · ~2 min* or *Thumbnails 18 · paused while editing*, also for thumbnails that aren't on screen.
- The filmstrip in the editor also shows short labels on thumbnails that aren't ready (*Paused*, *#3 · 5 s*, *Rendering*).

## 1.10.0

- **See what's happening while a photo opens.** A small panel at the top shows the photo's name and progress: for folders used from the computer you browse from, *downloading 12 MB of 29 MB · 14 MB/s · ~1 s left*; then *decoding RAW… 0.6 s (usually ~1.5 s)*.
- **Thumbnails that aren't ready yet say why:** *Queued #3 · ~5 s*, *Rendering…*, *Downloading 45 %*, *Fetching preview…* or *Paused while you edit*. The labels disappear as thumbnails arrive.
- Going back from the editor to the library resumes thumbnails at once (before, they waited 15 s after the last edit).

## 1.9.1

- Fixed: the folder pickers (*Add Folder*) and the Files tab could hang and show nothing while a folder from another computer was shared on demand but not connected (for example from a closed browser tab). Such folders are now shown as *not connected* and are not touched, operations on them fail at once instead of waiting, and RapidRAW's own checks of them no longer block for two minutes.
- The Files tab also lists folders shared from other browsers or tabs, with *Stop* (also on plain-HTTP addresses, where adding folders isn't possible).
- The exact version (`rapidraw-v<RapidRAW>-web-v<web>`, as on GitHub) is shown at the top, linked to its release.

## 1.9.0

- **Editing comes first in every folder**, not only in on-demand ones: thumbnails are handed to RapidRAW by rapidraw-web, none while you edit (and for 15 s after your last change), one at a time while a photo is open, four at a time in the library. Thumbnails of edited photos are rendered from the whole RAW on the GPU and used to slow the sliders down. Test with 60 edited RAFs in a local folder: opening a photo 5.6 → 2.9 s, slider previews 30–50 % faster, no thumbnail work while editing.
- **Fuji RAF EXIF in every folder** comes from the embedded JPEG's header (~65 KB) instead of the whole file, unless the `.rrdata` already holds EXIF.
- **Choose the preview size and live quality yourself** in the connection panel (badge), besides the recommendation.
- The badge shows **download and upload** (↓ ↑).
- Fixed: RapidRAW could crash (*bridge disconnected*) when it read a photo from a folder whose computer had been disconnected for longer than 2 minutes. Such photos now give a clear message, and short read errors are retried.
- The server part keeps a log, `logs/relay.log` in RapidRAW Web's data folder (`RR_LOG`), so problems can be traced afterwards.

## 1.8.0

- **The photo you are editing comes first.** In on-demand folders, opening a photo fetches it whole, in parallel, ahead of thumbnails and the background copy. While you edit (and for a few seconds after each change), thumbnails and the background copy wait; thumbnails of edited photos (RapidRAW renders them from the whole file on the GPU) are made at most two at a time. On a LAN test with 24 RAFs: opening a photo 3.1 → 1.9 s, first slider preview 870 → 230 ms; over a slower connection the difference is much bigger.
- **Connection badge:** measures with several parallel connections without counting the ping, so fast connections are no longer underestimated, and also measures upload (folders from the computer you browse from travel at its upload speed). Background transfers pause during the test.
- Fixed: on Linux, the server part could keep running after the RapidRAW Web window/service had stopped; leftover mounts are cleaned up only once the server owns its port (a second instance no longer detaches the mounts of the first).
- Docs: through a tunnel such as Cloudflare, traffic also passes the server's internet upload; at home the LAN address is faster (and Chrome can treat it as secure for folders from this computer).

## 1.7.0

- **On-demand folders on Windows servers.** *Use a folder from this computer → On demand* now also works when RapidRAW Web runs on Windows: install the free [WinFsp](https://winfsp.dev) once. The folder is mounted as a directory (no drive letter needed) and behaves as on Linux: only what RapidRAW reads travels, edits and exports go straight back, deleted originals go to `.rrweb-trash`, Fuji RAF browsing uses the embedded JPEG. Without WinFsp the dialog says what is missing; copy mode works as before.
- `rrweb-fuse` is included in the Windows installer and in the server bundle (`fuse/x86_64/rrweb-fuse.exe`).
- `RR_VERBOSE=1` also logs the file operations of on-demand folders.

## 1.6.0

- **Fast Fuji RAF browsing in on-demand folders.** Opening a folder of RAF files no longer pulls every whole file (30–45 MB each) from the computer you browse from. The browser sends a finished thumbnail made from the camera's embedded JPEG (about 0.3 MB) and the EXIF header (about 65 KB); RapidRAW uses them as it does for NEF/ARW. In a test with 12 RAFs: 0 MB of RAW data instead of 378 MB until a photo is opened in the editor. Only for photos without edits; edited ones are rendered by RapidRAW as before.
- The build checks that RapidRAW still caches thumbnails and reads EXIF the same way, so a RapidRAW update can't silently break this.

## 1.5.1

- Servers without a screen: the bridge no longer tries to open a browser when it runs under `xvfb-run` (or with `RR_NO_BROWSER=1`); on KDE that started `kde-open`, which crashed.

## 1.5.0

- **Linux: one file.** The `.deb`, `.rpm` and `.AppImage` are now all-in-one like on Windows and macOS: RapidRAW, the web UI, Node.js and the on-demand folder helper in one package. On a desktop, start *RapidRAW Web Bridge* from the menu; it starts the server, opens the browser and asks for your photo library.
- **Linux servers without a screen:** the `.deb`/`.rpm` install a systemd user service: `systemctl --user enable --now rapidraw-web`. The photo folder is `~/Pictures`, or set `RR_PHOTOS` with `systemctl --user edit rapidraw-web`.
- The server bundle (`…_linux_server.tar.gz` with `run.sh`) is now optional, for Docker or starting the parts yourself.
- The bundled Node.js is called `rrweb-node` (on Linux it is installed in `/usr/bin` and must not clash with a system Node.js). On Windows the firewall still asks about *Node.js JavaScript Runtime*.

## 1.4.1

- **Folders from this computer, on demand: much more robust.**
  - The server no longer stops when a connection breaks in an unusual way (for example through a Cloudflare tunnel). If it ever stops anyway, `run.sh` and the Windows/macOS app start it again, and the browser registers its folders again by itself, at the same path, so RapidRAW keeps working.
  - When the connection to the browser drops, RapidRAW waits up to 2 minutes for it to come back instead of getting read errors, which could crash it.
  - Mounts left behind by a crash (*Transport endpoint is not connected*) are cleaned up automatically.
  - Data travels in pieces of at most 1 MB with a keepalive, so tunnels and proxies don't cut the connection.
  - New option **Meanwhile copy the rest to the server in the background** (on by default): while RapidRAW isn't reading, the rest of the folder is copied to the server, so browsing gets fast. It stops when less than 5 GB is left on the server's disk.
- Corrected: thumbnails of Fuji RAF and Canon CR3 files need the whole file in on-demand mode (RapidRAW can't read their embedded preview), not about 1 MB.
- Linux: run the server as your normal user, not with `sudo`; how to keep it running in the background with `systemd-run`.

## 1.4.0

- **Use a folder from this computer.** In the Files tab (*This computer*), share a folder from the computer you are browsing from. Your photos and edits stay there; RapidRAW on the server edits them. Needs Chrome or Edge, and HTTPS or localhost.
  - **Copy to the server in the background:** the folder with all subfolders is copied to the server first (resumable, already copied files are skipped). Edits (`.rrdata`) and exports written by RapidRAW come back into the folder automatically. Works with every server OS.
  - **On demand** (Linux server): nothing is copied up front. The folder appears to RapidRAW as a disk (FUSE) and only the bytes it reads travel: a thumbnail needs about 1 MB, a photo is fetched completely once you edit it. Everything RapidRAW writes goes straight back into the folder.
  - **Keep a copy on the server** in a folder you choose, or use a temporary copy that is deleted when you stop sharing.
- **Preview quality for your connection.** A badge next to *Editor | Files* measures speed and ping, recommends RapidRAW's preview size and live quality, and warns when previews get slow.
- A relay started with a non-default `RR_PORT` no longer takes over port 8780 of another program on Windows; new `RR_BRIDGE_PORT`.

## 1.3.0

- macOS builds for Apple Silicon and Intel: all-in-one app like on Windows (experimental, not notarized by Apple).
- Release files are named `<tag>_<os>_<arch>`; the release notes list downloads per OS.

## 1.2.0

- **Photo library**: chosen once in the RapidRAW Web window on the server and always listed first.
- **Folder and file pickers** for the server in the browser (*Add Folder*, export, import, LUTs, presets) instead of typing paths.
- **Copy path** in the Files tab.

## 1.1.0

- Versioned separately from RapidRAW (`rapidraw-v<RapidRAW>-web-v<web>`), so web updates ship without waiting for a RapidRAW release.
- All-in-one Windows installer (includes Node.js; starts the server and opens the browser).
- **Files tab**: download (several files as .zip), upload, new folder, rename, copy, move, delete to the trash; RapidRAW edits travel with their photos.

## 1.0.0 (`v1.6.4-web`)

- First release: the RapidRAW interface in the browser, all processing on the server's GPU. Linux packages and server bundle, Windows bridge.
