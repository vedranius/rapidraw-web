import type { AgentToolDefinition } from './types';

/**
 * Complete RapidRAW adjustment surface, written for an AI planner and for
 * humans reading the command reference. Keep this in sync with
 * `src/utils/defaultAdjustments.json`: `settings.patch` can address every leaf.
 */
export const ADJUSTMENT_REFERENCE = `
Every slider below is a key of the adjustments object. Values are clamped by
RapidRAW when rendered, but stay inside these photographic ranges in plans.

TONE / BASIC
exposure -5..5 EV | brightness -5..5 (stops of midtone lift: +1 is already strong; never above 2) | contrast -100..100
highlights -100..100 | shadows -100..100 | whites -100..100 | blacks -100..100
toneMapper "agx" | "basic" | baselineExposure boolean
cameraMatch boolean: RAW only, starts from the colours and contrast of the camera's own JPEG (good when the photographer likes the camera look)

COLOUR
temperature -100..100 | tint -100..100 | vibrance -100..100 | saturation -100..100 | hue -180..180
hsl: {reds, oranges, yellows, greens, aquas, blues, purples, magentas} each {hue: -100..100, saturation: -100..100, luminance: -100..100}
colorGrading: {balance -100..100, blending 0..100, shadows|midtones|highlights|global: {hue 0..360, saturation 0..100, luminance -100..100}}
colorCalibration: {shadowsTint, redHue, redSaturation, greenHue, greenSaturation, blueHue, blueSaturation} (-100..100)
whiteBalance: null or {temperature: 2000..50000 Kelvin, tint: -150..150}, absolute, RAW only; temperature and tint above are added to it. Prefer the relative ones unless a Kelvin value is asked for
curves: {luma, red, green, blue} arrays of {x:0..255, y:0..255}; pointCurves for point mode
parametricCurve: {luma, red, green, blue} each {darks, shadows, highlights, lights, whiteLevel, blackLevel, split1, split2, split3}
curveMode: "point" | "parametric"

BLACK AND WHITE
monochromeEnabled boolean | monochromeFilm "neutral"|"panchromatic"|"balanced"|"orthoPanchromatic"|"extendedRed"|"orthochromatic"|"infrared"
monochromeFilterHue 0..360 | monochromeFilterStrength 0..100 (coloured lens filter: red about 10, yellow 55, green 130)
monochromeMix: {reds, oranges, yellows, greens, aquas, blues, purples, magentas} each -100..100 (brightness of that colour in grey; saves coloured stage light)
monochromeToning: {shadowHue 0..360, shadowSaturation 0..100, highlightHue 0..360, highlightSaturation 0..100, balance -100..100}

DETAIL
clarity -100..100 | dehaze -100..100 | structure -100..100
lumaNoiseReduction 0..100 | colorNoiseReduction 0..100
sharpness -100..100 | sharpnessThreshold 0..80
aiDenoiseEnabled boolean | aiDenoiseMethod "ai"|"bm3d" | aiDenoiseAmount 0..100 | aiDenoiseDetail 0..100
aiUpscaleEnabled boolean | aiUpscaleDetail 0..100 (RapidRes: twice the width and height; for tight crops and large prints, slow)
shakeReductionEnabled boolean (sharpens blur from a moving camera, not from a moving performer; slow)
chromaticAberrationRedCyan -100..100 | chromaticAberrationBlueYellow -100..100

EFFECTS / FINISHING
grainAmount 0..100 | grainSize 0..100 | grainRoughness 0..100
vignetteAmount -100..100 | vignetteMidpoint 0..100 | vignetteFeather 0..100 | vignetteRoundness -100..100 | vignetteCenterX 0..1 | vignetteCenterY 0..1
glowAmount 0..100 | halationAmount 0..100 | flareAmount 0..100
pixelateAmount 0..100 (mostly in a mask, to hide a face or a number)
motionBlurType "linear"|"zoom"|"spin"|"smooth"|"shutter" | motionBlurAmount 0..100 | motionBlurAngle -90..90 | motionBlurHighlights 0..100 (light trails)
motionBlurDepthEnabled boolean | motionBlurDepth 0..100 (near things blur more, as from a moving train)
motionBlurLayer "auto"|"subject"|"panning"|"uniform": in a mask only, how the edge is filled ("subject": the masked thing moves; "panning": it is the background behind a sharp subject). Types "smooth", "shutter" and motionBlurShutter are for video
negativeConversionEnabled boolean | negativeRedWeight 0.5..2 | negativeGreenWeight 0.5..2 | negativeBlueWeight 0.5..2 | negativeExposure -2..2 | negativeContrast 0.5..2.5 (scanned film only)
lutData string|null | lutName string|null | lutPath string|null | lutIntensity 0..100 | lutSize number | lutIsSceneReferred boolean

GEOMETRY / CROP / LENS
aspectRatio 0 or ratio | crop {unit:"px", x,y,width,height}|null in pixels of the original (use photo.crop for a ratio; "%" is not supported by the renderer)
rotation -45..45 degrees | orientationSteps 0..3 | flipHorizontal bool | flipVertical bool
transformDistortion, transformVertical, transformHorizontal, transformRotate, transformAspect, transformXOffset, transformYOffset: -100..100 (aspect/offsets scaled)
transformScale 50..150
lensCorrectionMode "auto"|"manual" | lensDistortionEnabled bool | lensTcaEnabled bool | lensVignetteEnabled bool
lensDistortionAmount, lensVignetteAmount, lensTcaAmount: -100..100
lensMaker string|null | lensModel string|null | lensDistortionParams object|null
guidedPerspective {enabled:boolean, lines:Array<{id,type:"vertical"|"horizontal",p1:{x,y},p2:{x,y}}>, autoCrop:boolean}

AI / DEPTH / LIGHT
lensBlurEnabled bool | lensBlurAmount 0..100 | lensBlurDiffusion 0..100 | lensBlurShape "circle"|"hexagon"|"octagon"|"ring"
lensBlurDepthMap string|null | lensBlurMinDepth/MaxDepth/MinFade/MaxFade 0..100 (depth 0 farthest, 100 nearest)
relightEnabled bool | relightNormalMap string|null | relightAmbient -100..100 (light of the scene itself; default -50) | relightSoftness 0..100 | relightShine 0..100
relightShadows bool | relightShadowSoftness 0..100
relightLights array of {id,type:"point"|"spot"|"directional",x 0..1,y 0..1,depth 0..100,intensity 0..100,radius 0..100,angle 0..360,elevation -180..180,cone 0..100,feather 0..100,temperature,tint,color "#rrggbb"}; x and y are fractions of the photo
fogEnabled bool | fogDepthMap string|null | fogAmount 0..100 | fogStart 0..100 | fogDensity 0..100
fogHeight 0..100 | fogVariation 0..100 | fogGlow 0..100 | fogTemperature -100..100 | fogTint -100..100
Maps (…DepthMap, relightNormalMap) are made by RapidRAW when the effect is on: never set them.

MASKS
masks: Array<{id,name,opacity:0..100,visible:boolean,invert:boolean,subMasks:Array<{id,type,mode:"additive"|"subtractive"|"intersect",opacity,visible,invert,parameters}>,adjustments:MaskAdjustments}>
MaskAdjustments are the same tone/colour/detail/effects keys without geometry.
Prefer photo.ai-mask or photo.mask-adjust over hand-building masks.
aiPatches: generative/inpainting patch definitions; do not fabricate (MCP clients: rapidraw_erase makes them).
showClipping boolean is a viewer preference, not a look.
`.trim();

/**
 * Numeric ranges of the top-level sliders, read from the reference above ("key min..max"). Plans with values
 * outside them are refused: an agent that read brightness as -100..100 set +12 and got white photos.
 * The MCP server (rrweb/relay/mcp.mjs) parses the same text.
 */
export function adjustmentRanges(reference: string = ADJUSTMENT_REFERENCE): Map<string, [number, number]> {
  const ranges = new Map<string, [number, number]>();
  for (const line of reference.split('\n')) {
    if (line.includes('{')) continue; // nested objects (hsl, colorGrading, ...)
    for (const m of line.matchAll(/(?:^|\|)\s*([A-Za-z][\w]*) (-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)/g)) {
      ranges.set(m[1], [Number(m[2]), Number(m[3])]);
    }
  }
  return ranges;
}

/** Problems of a patch's numbers against the ranges; `mask`: local adjustments may also go negative. */
export function rangeProblems(
  patch: Record<string, unknown>,
  ranges: Map<string, [number, number]>,
  mask = false,
): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(patch ?? {})) {
    const range = ranges.get(key);
    if (!range || typeof value !== 'number') continue;
    const [min, max] = mask && range[0] === 0 ? [-range[1], range[1]] : range;
    if (!Number.isFinite(value) || value < min || value > max) out.push(`${key} ${value} (range ${min}..${max})`);
  }
  const masks = (patch as { masks?: Array<{ adjustments?: Record<string, unknown> }> })?.masks;
  if (Array.isArray(masks)) {
    for (const m of masks) if (m?.adjustments) out.push(...rangeProblems(m.adjustments, ranges, true));
  }
  const crop = (patch as { crop?: { unit?: string } })?.crop;
  if (crop && crop.unit && crop.unit !== 'px') out.push('crop unit must be "px" (pixels of the original)');
  return out;
}

export const AGENT_TOOL_CATALOG: AgentToolDefinition[] = [
  {
    id: 'photo.inspect',
    label: 'Inspect current photo',
    category: 'inspect',
    description:
      'Read the selected photo(s): path, dimensions, EXIF, current adjustments, mask list and preview histogram. Use this first when the request depends on the current state or when a previous step changed it.',
    params: '{}',
    examples: ['{"tool":"photo.inspect","params":{}}'],
  },
  {
    id: 'photo.select',
    label: 'Open a photo',
    category: 'inspect',
    description:
      'Open one photo in the editor by exact path. Only use paths that exist in the current selection/context.',
    params: '{ path: string }',
  },
  {
    id: 'photo.histogram',
    label: 'Measure exposure and clipping',
    category: 'inspect',
    description:
      'Measure the rendered preview: median luma, 5th/95th percentile, shadow/highlight clipping and saturation. Use after tone/colour changes to verify the result is not underexposed, blown out or wildly saturated.',
    params: '{}',
    examples: ['{"tool":"photo.histogram","params":{}}'],
  },
  {
    id: 'settings.patch',
    label: 'Set any adjustment',
    category: 'tone',
    description:
      'Merge any RapidRAW adjustment keys into the current photo, or apply the same patch to paths. Arrays replace, objects merge. This is the universal slider/curve/mask/LUT/transform command. Prefer a coherent, modest edit; never use it to invent unsupported keys.',
    params: '{ patch: object, paths?: string[] }',
    examples: [
      '{"tool":"settings.patch","params":{"patch":{"exposure":-0.25,"shadows":18,"highlights":-22,"clarity":5}}}',
      '{"tool":"settings.patch","params":{"patch":{"temperature":6,"tint":3,"contrast":12,"saturation":-4}}}',
    ],
    requiresImage: true,
  },
  {
    id: 'settings.set',
    label: 'Set one adjustment value',
    category: 'tone',
    description:
      'Set a single dotted adjustment path such as "hsl.reds.saturation" or "colorGrading.shadows.hue". Use when there is exactly one value to change.',
    params: '{ path: string, value: any, paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'settings.reset',
    label: 'Reset adjustments',
    category: 'tone',
    description:
      'Reset all edits or one section (basic, colour, curves, details, effects, geometry, masks) on the selection. Destructive; only on explicit request.',
    params: '{ section?: "all"|"basic"|"color"|"curves"|"details"|"effects"|"geometry"|"masks", paths?: string[] }',
    destructive: true,
    requiresImage: true,
  },
  {
    id: 'photo.auto-tone',
    label: 'Auto tone (content aware)',
    category: 'tone',
    description:
      'Run RapidRAW content-aware auto analysis for exposure, highlights, shadows, whites, blacks, contrast and vibrance. This is the safe professional starting point. Optional paths.',
    params: '{ paths?: string[] }',
    examples: ['{"tool":"photo.auto-tone","params":{}}'],
    requiresImage: true,
  },
  {
    id: 'photo.auto-straighten',
    label: 'Auto straighten',
    category: 'geometry',
    description: 'Detect and correct horizon/vertical tilt. Do this before crop and creative grading. Optional paths.',
    params: '{ paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.auto-lens',
    label: 'Auto lens correction',
    category: 'geometry',
    description: 'Apply matching lensfun profile: distortion, TCA and vignetting. Optional paths.',
    params: '{ paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.crop',
    label: 'Crop and rotate',
    category: 'geometry',
    description:
      'Crop to an aspect ratio or set rotation/orientation. Use ratio strings: "original", "1:1", "4:5", "5:4", "3:2", "2:3", "16:9", "9:16". Crops are centred around the current framing.',
    params: '{ ratio?: string, rotation?: number, orientationSteps?: 0..3, paths?: string[] }',
    examples: ['{"tool":"photo.crop","params":{"ratio":"4:5"}}'],
    requiresImage: true,
  },
  {
    id: 'photo.flip',
    label: 'Flip image',
    category: 'geometry',
    description: 'Flip horizontally or vertically. Use only when asked or when a scan is mirrored.',
    params: '{ axis: "horizontal"|"vertical", paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.ai-mask',
    label: 'Add AI mask',
    category: 'mask',
    description:
      'Create a subject, sky, foreground or depth mask and apply local adjustments to it. Use for "brighten the subject", "darken the sky", "warm the foreground". Keep local edits modest.',
    params:
      '{ type: "subject"|"sky"|"foreground"|"depth", name?: string, patch: MaskAdjustments, opacity?: 0..100, invert?: boolean }',
    examples: [
      '{"tool":"photo.ai-mask","params":{"type":"subject","name":"Subject lift","patch":{"exposure":0.18,"shadows":10}}}',
      '{"tool":"photo.ai-mask","params":{"type":"sky","name":"Sky drama","patch":{"exposure":-0.3,"contrast":12,"saturation":-8}}}',
    ],
    requiresImage: true,
  },
  {
    id: 'photo.mask-adjust',
    label: 'Adjust an existing mask',
    category: 'mask',
    description:
      'Merge adjustments into an existing mask by name or id. If the mask is missing, create a whole-image mask with that name and patch.',
    params: '{ mask: string, patch: object }',
    requiresImage: true,
  },
  {
    id: 'photo.ai-lens-blur',
    label: 'AI depth lens blur',
    category: 'ai',
    description:
      'Enable depth-based lens blur. Requires a depth map; use only on a normal photo that has one available. Optional amount/shape.',
    params: '{ amount?: 0..100, shape?: "circle"|"hexagon"|"octagon"|"ring", minDepth?: 0..100, maxDepth?: 0..100 }',
    requiresImage: true,
  },
  {
    id: 'photo.ai-relight',
    label: 'AI relight',
    category: 'ai',
    description:
      'Relight the photo with lights you place (x, y as fractions of the photo), e.g. a red and a blue stage light. ambient is the light already there: negative makes room for the new lights. Without lights it only gets darker. Only when asked.',
    params:
      '{ ambient?: -100..100, softness?: 0..100, shine?: 0..100, lights?: Array<{type?: "point"|"spot"|"directional", x: 0..1, y: 0..1, intensity?: 0..100, radius?: 0..100, color?: "#rrggbb"}> }',
    requiresImage: true,
  },
  {
    id: 'photo.ai-fog',
    label: 'AI fog',
    category: 'ai',
    description: 'Enable depth fog with amount, start, density, glow and temperature. Only when asked.',
    params: '{ amount?: 0..100, start?: 0..100, density?: 0..100, glow?: 0..100, temperature?: 0..100 }',
    requiresImage: true,
  },
  {
    id: 'photo.motion-blur',
    label: 'Motion blur',
    category: 'ai',
    description:
      'Add motion after the fact: "zoom" (burst towards the centre), "spin" or "linear" with an angle. It blurs the whole photo: to keep the performer sharp, use photo.ai-mask with type foreground, invert true and these motionBlur keys in its patch. Creative, only when asked.',
    params:
      '{ type?: "linear"|"zoom"|"spin", amount?: 0..100, angle?: -90..90, highlights?: 0..100, paths?: string[] }',
    examples: ['{"tool":"photo.motion-blur","params":{"type":"zoom","amount":35}}'],
    requiresImage: true,
  },
  {
    id: 'photo.monochrome',
    label: 'Black and white',
    category: 'colour',
    description:
      'Convert to black and white with a film response. Under coloured stage light, brighten or darken single colours with mix instead of the exposure. enabled:false goes back to colour.',
    params:
      '{ enabled?: boolean, film?: "neutral"|"panchromatic"|"balanced"|"orthoPanchromatic"|"extendedRed"|"orthochromatic"|"infrared", mix?: {reds?..magentas?: -100..100}, toning?: {shadowHue, shadowSaturation, highlightHue, highlightSaturation, balance}, paths?: string[] }',
    examples: ['{"tool":"photo.monochrome","params":{"film":"orthochromatic","mix":{"reds":25,"blues":-15}}}'],
    requiresImage: true,
  },
  {
    id: 'photo.match-camera',
    label: 'Match the camera JPEG',
    category: 'colour',
    description:
      'Start a RAW from the colours and contrast of the JPEG the camera embedded. Do it before other tone and colour edits. RAW files only.',
    params: '{ enabled?: boolean, paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.super-resolution',
    label: 'RapidRes 2x',
    category: 'operations',
    description:
      'Double the width and height with AI. For a tight crop or a large print, not for web sizes. Slow, so only when the pixels are needed.',
    params: '{ enabled?: boolean, detail?: 0..100, paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.shake-reduction',
    label: 'Shake reduction',
    category: 'operations',
    description:
      'Sharpen a photo blurred by camera shake at a slow shutter speed. It does not help a performer who moved, or missed focus. Slow.',
    params: '{ enabled?: boolean, paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.denoise',
    label: 'RAW denoise',
    category: 'operations',
    description:
      'Enable RapidRAW non-destructive denoise on the photo and set its amount. Use AI for high-ISO RAW or bm3d for a faster CPU result. Do this before sharpening/grading; do not denoise a clean low-ISO file. No new file is created.',
    params: '{ intensity: 0..100, method: "ai"|"bm3d", paths?: string[] }',
    examples: ['{"tool":"photo.denoise","params":{"intensity":45,"method":"ai"}}'],
    requiresImage: true,
  },
  {
    id: 'photo.hdr',
    label: 'HDR merge',
    category: 'operations',
    description:
      'Merge a bracketed exposure set into a new HDR TIFF/PNG. Requires at least two exposed frames with the same framing. Returns the saved path; later steps can edit it.',
    params: '{ paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.panorama',
    label: 'Panorama stitch',
    category: 'operations',
    description:
      'Stitch two or more overlapping frames into a new panorama file. Source paths are required when the selection is not the pano set.',
    params: '{ paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.focus-stack',
    label: 'Focus stack',
    category: 'operations',
    description: 'Merge a focus-bracketed set into a new stacked TIFF. Requires two or more frames of identical size.',
    params: '{ paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.negative',
    label: 'Convert negative',
    category: 'operations',
    description:
      'Turn scanned film negatives into positives. Non-destructive: it sets negativeConversionEnabled, no new file is created. Only on scanned negatives.',
    params: '{ paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.style-profile',
    label: 'Apply RapidRAW style profile',
    category: 'colour',
    description:
      'Apply a saved RapidRAW style profile by exact name or id. Use for curated film/concert looks and learned profiles. Intensity 0..100.',
    params: '{ name?: string, id?: string, intensity?: 0..100, paths?: string[] }',
    examples: ['{"tool":"photo.style-profile","params":{"name":"Concert Gold","intensity":80}}'],
    requiresImage: true,
  },
  {
    id: 'photo.prompt-style',
    label: 'Generate a look from words',
    category: 'colour',
    description:
      'Use the full RapidRAW prompt-to-look engine: eight structural variants, AI/offline interpretation, LUTs, histogram safety gate and per-image adaptation. Choose the variant by name when the user asks for soft/bold/film/airy/noir/vivid/editorial; otherwise Balanced.',
    params:
      '{ prompt: string, variant?: "Balanced"|"Soft"|"Bold"|"Film"|"Airy"|"Noir"|"Vivid"|"Editorial", intensity?: 0..100, useAi?: boolean, paths?: string[] }',
    examples: [
      '{"tool":"photo.prompt-style","params":{"prompt":"cinematic teal and orange concert, glowing stage","variant":"Balanced","intensity":80}}',
    ],
    requiresImage: true,
  },
  {
    id: 'photo.lut',
    label: 'Load a LUT',
    category: 'colour',
    description:
      'Load a .cube LUT from an absolute path and apply it with intensity. Use only when the user provides a LUT path; never invent one.',
    params: '{ path: string, intensity?: 0..100 }',
    requiresImage: true,
  },
  {
    id: 'photo.preset',
    label: 'Apply a preset',
    category: 'colour',
    description: 'Apply a saved RapidRAW preset by exact name or id. Prefer style profiles for photographic looks.',
    params: '{ name?: string, id?: string, paths?: string[] }',
    requiresImage: true,
  },
  {
    id: 'photo.copy-settings',
    label: 'Copy settings to photos',
    category: 'colour',
    description:
      'Copy the current photo adjustments to other paths. Masks and crop/geometry are excluded unless includeMasks/includeCrop are explicitly true. Use only when the user asks to sync/match a set; portrait and concert frames often need different exposure.',
    params: '{ paths: string[], includeMasks?: boolean, includeCrop?: boolean }',
    requiresImage: true,
  },
  {
    id: 'library.rate',
    label: 'Set star rating',
    category: 'library',
    description: 'Set 0-5 stars on the selected paths. Explicit request only.',
    params: '{ rating: 0..5, paths?: string[] }',
  },
  {
    id: 'library.flag',
    label: 'Pick or reject',
    category: 'library',
    description: 'Set pick, reject or clear flag on the selected paths. Explicit request only.',
    params: '{ flag: "pick"|"reject"|null, paths?: string[] }',
  },
  {
    id: 'library.color',
    label: 'Set colour label',
    category: 'library',
    description: 'Set a colour label (red, yellow, green, blue, purple) or clear it. Explicit request only.',
    params: '{ color: "red"|"yellow"|"green"|"blue"|"purple"|null, paths?: string[] }',
  },
  {
    id: 'library.tag',
    label: 'Add or remove tags',
    category: 'library',
    description: 'Add/remove metadata tags on selected photos. Use short, factual tags.',
    params: '{ tags?: string[], remove?: string[], paths?: string[] }',
  },
  {
    id: 'library.exif',
    label: 'Edit EXIF fields',
    category: 'library',
    description:
      'Write textual EXIF fields such as Artist, Copyright, Caption/Description. Provide a map of key to value; empty value removes the field.',
    params: '{ fields: Record<string,string>, paths?: string[] }',
  },
  {
    id: 'library.cull',
    label: 'AI culling',
    category: 'library',
    description:
      'Run RapidRAW content-aware culling on paths. Returns suggestions; it does not apply them automatically. Use only for a real burst/event set, not a single photo.',
    params: '{ paths?: string[], minSharpness?: number, checkComposition?: boolean }',
  },
  {
    id: 'library.export',
    label: 'Export photos',
    category: 'library',
    description:
      'Export selected photos with a simple preset. Requires an absolute output folder, or "originalFolder" to save beside each source. Explicit request only.',
    params:
      '{ outputFolder: string | "originalFolder", format?: "jpeg"|"png"|"tiff", quality?: 1..100, longEdge?: number, paths?: string[] }',
    destructive: true,
  },
  {
    id: 'library.refresh',
    label: 'Refresh library',
    category: 'library',
    description:
      'Regenerate thumbnails and reload the image list after an operation that created files outside the current selection.',
    params: '{}',
  },
  {
    id: 'app.setting',
    label: 'Change app setting',
    category: 'app',
    description:
      'Patch a persisted AppSettings key (for example "editorPreviewResolution", "enableLivePreviews", "rawHighlightCompression", "thumbnailSize"). Use only on explicit request. Never change keybinds/language/root folders spontaneously.',
    params: '{ patch: object }',
    examples: ['{"tool":"app.setting","params":{"patch":{"editorPreviewResolution":2560}}}'],
    destructive: true,
  },
  {
    id: 'history.undo',
    label: 'Undo last edit',
    category: 'inspect',
    description: 'Undo the last editor history entry for the active photo.',
    params: '{}',
  },
  {
    id: 'history.redo',
    label: 'Redo last edit',
    category: 'inspect',
    description: 'Redo the last undone editor history entry for the active photo.',
    params: '{}',
  },
];

export const AGENT_TOOL_IDS = AGENT_TOOL_CATALOG.map((tool) => tool.id);

export function buildToolCatalogText(): string {
  const tools = AGENT_TOOL_CATALOG.map(
    (tool) =>
      `- ${tool.id} (${tool.label}) [${tool.category}]${tool.destructive ? ' [DESTRUCTIVE]' : ''}\n  ${tool.description}\n  params: ${tool.params}`,
  ).join('\n');
  return `${tools}\n\nADJUSTMENT KEY REFERENCE\n${ADJUSTMENT_REFERENCE}`;
}

export function getTool(id: string): AgentToolDefinition | undefined {
  return AGENT_TOOL_CATALOG.find((tool) => tool.id === id);
}
