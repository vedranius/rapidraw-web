// Export options of the MCP server (rapidraw_export, the export part of rapidraw_process): what clients may pass, the
// checks, and the ExportSettings RapidRAW gets (src-tauri/src/export/settings.rs). Without any of the options the
// settings are exactly those of the first MCP version (JPEG 90, sRGB, metadata kept, a new name on conflict).
import fsp from 'node:fs/promises';
import path from 'node:path';

const FORMATS = ['jpeg', 'png', 'tiff', 'webp', 'jxl', 'avif', 'cube'];
const COLOR_SPACES = ['srgb', 'displayP3', 'adobeRgb', 'proPhotoRgb', 'rec2020'];
const ANCHORS = ['topLeft', 'topCenter', 'topRight', 'centerLeft', 'center', 'centerRight', 'bottomLeft', 'bottomCenter', 'bottomRight'];
const CONFLICTS = ['createUnique', 'skip', 'overwriteIfChanged', 'overwrite'];
const RESIZE_MODES = ['longEdge', 'shortEdge', 'width', 'height'];
const VARIABLES = /\{(?:original_filename|original_filename_number|sequence|sequence:\d{1,2}|YYYY|MM|DD|hh|mm|ss)\}/g;
const UNIQUE = /\{(?:original_filename|original_filename_number|sequence|sequence:\d{1,2})\}/;
const HEX = /^#[0-9a-f]{6}$/i;
const RAW = /\.(raf|cr2|cr3|crw|nef|nrw|arw|sr2|srf|dng|orf|rw2|pef|srw|3fr|fff|iiq|rwl|x3f|erf|kdc|mrw|mos)$/i;

const num = (minimum, maximum, description) => ({ type: 'number', minimum, maximum, description });
const int = (minimum, maximum, description) => ({ type: 'integer', minimum, maximum, description });
const obj = (properties, required = [], description) => ({ type: 'object', properties, required, additionalProperties: false, ...(description ? { description } : {}) });
const color = { type: 'string', description: '#rrggbb' };

/** The options besides folder; one definition for both tools */
export const EXPORT_PROPERTIES = {
  format: { enum: FORMATS, description: 'Default jpeg. webp and jxl: smaller files at the same quality; jxl quality 100 is lossless. avif: sRGB, fixed quality, no metadata. tiff: for further editing or print. cube: the edit\'s colours as a 3D LUT instead of a picture' },
  quality: int(1, 100, 'JPEG, WebP and JPEG XL quality (default 90)'),
  longEdge: { type: 'integer', minimum: 64, description: 'Long edge in pixels, never enlarged; without it (and without resize) full size' },
  resize: obj({ mode: { enum: RESIZE_MODES }, value: int(64, 65535), dontEnlarge: { type: 'boolean', default: true } }, ['mode', 'value'], 'Instead of longEdge: size by short edge, width or height'),
  fastDenoise: { type: 'boolean', description: 'Resized exports: denoise at twice the output size (default true)' },
  colorSpace: { enum: COLOR_SPACES, description: 'Default srgb, the only safe choice for the web and social media. displayP3 for phones and modern screens, adobeRgb or proPhotoRgb for print and further editing (with tiff 16-bit)' },
  tiffBitDepth: { enum: [8, 16], description: 'TIFF only (default 16)' },
  hdr: { type: 'boolean', description: 'HDR export, jpeg or jxl only: jpeg gets a gain map (looks normal on SDR screens, brighter lights on HDR ones; good for stage lights), jxl becomes Rec. 2020 PQ' },
  hdrHeadroom: num(1, 4, 'Stops above white with hdr (default 2)'),
  metadata: { enum: ['keep', 'removeGps', 'strip'], description: 'keep (default) EXIF, IPTC and XMP; removeGps keeps all but the location; strip writes none' },
  dpi: int(1, 65535, 'Print resolution written into JPEG, PNG and TIFF'),
  preserveTimestamps: { type: 'boolean', description: 'File time = capture time (default false: the time of the export)' },
  filenameTemplate: { type: 'string', description: 'Without extension. Variables: {original_filename}, {original_filename_number}, {sequence} (position in paths), {sequence:4} (padded to 4 digits), {YYYY} {MM} {DD} {hh} {mm} {ss} (capture time). Default {original_filename}_edited' },
  onConflict: { enum: CONFLICTS, description: 'When the file exists: createUnique (default) adds _1; skip leaves it; overwriteIfChanged exports again only if the edit or the settings changed since the last export with this option (use it to update a delivered gallery); overwrite replaces it. Overwriting into a folder that holds originals is refused' },
  watermark: obj({ text: { type: 'string', maxLength: 200 }, image: { type: 'string', description: 'Absolute path of a logo (PNG with transparency) in the photo folders' },
    font: { type: 'string', description: 'Installed font family (default: the built-in one)' }, weight: int(100, 900), color, anchor: { enum: ANCHORS, default: 'bottomRight' },
    scale: num(1, 100, 'Width in % of the short side (default 10; about 20 to 30 for a text)'), margin: num(0, 25, 'Distance from the edges in % of the short side (default 5)'),
    opacity: num(1, 100, 'Default 75') }, [], 'Either text or image'),
  border: obj({ percent: num(0, 50, 'Border width in % of the long edge'), color }, ['percent'], 'Frame around the photo (default white)'),
  pad: obj({ ratio: { type: 'string', description: 'width:height, e.g. "4:5" or "1:1"' }, color }, ['ratio'], 'Adds bars to reach an aspect ratio without cropping, e.g. for Instagram (default white)'),
  alsoOriginal: { type: 'boolean', description: 'Also writes <name>_original: the same crop without the edit, for before and after' },
  exportMasks: { type: 'boolean', description: 'Also writes every mask of the edit as a black and white image' },
  preserveFolders: { type: 'string', description: 'Absolute base folder of the photos: their subfolders below it are recreated in the output folder' },
};

const fail = (m) => { throw new Error(m); };
function check(schema, value, name) {
  if (schema.enum && !schema.enum.includes(value)) fail(`${name} must be one of ${schema.enum.join(', ')}`);
  if (schema.type === 'boolean' && typeof value !== 'boolean') fail(`${name} must be true or false`);
  if (schema.type === 'string' && typeof value !== 'string') fail(`${name} must be a text`);
  if (schema.maxLength && value.length > schema.maxLength) fail(`${name} is longer than ${schema.maxLength} characters`);
  if (['integer', 'number'].includes(schema.type)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) fail(`${name} must be a${schema.type === 'integer' ? ' whole' : ''} number`);
    if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) fail(`${name} must be ${schema.maximum === undefined ? `at least ${schema.minimum}` : `${schema.minimum} to ${schema.maximum}`}`);
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name} must be an object`);
    for (const k of schema.required ?? []) if (value[k] === undefined) fail(`${name} needs ${k}`);
    for (const [k, v] of Object.entries(value)) {
      if (!schema.properties[k]) fail(`${name} has no option ${k} (${Object.keys(schema.properties).join(', ')})`);
      if (v !== undefined) check(schema.properties[k], v, `${name}.${k}`);
    }
  }
}

export const pickExport = (args) => Object.fromEntries(['folder', ...Object.keys(EXPORT_PROPERTIES)].map((k) => [k, args[k]]).filter(([, v]) => v !== undefined));

/** An output folder may be new: then its nearest existing parent has to be inside the photo folders */
export async function checkFolder(folder, checkPath) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.split(/[/\\]/).includes('..')) fail('folder must be an absolute path on the server, without ..');
  for (let d = path.resolve(folder); ; d = path.dirname(d)) {
    try { await checkPath(d); return; } catch (e) { if (e.code !== 'ENOENT' || path.dirname(d) === d) throw e; }
  }
}

/** Every check that needs no photo decoded; checkPath throws for paths outside the photo folders */
export async function checkExport(exp, paths, checkPath) {
  for (const [k, v] of Object.entries(exp)) if (EXPORT_PROPERTIES[k] && v !== undefined && v !== null) check(EXPORT_PROPERTIES[k], v, k);
  const format = exp.format ?? 'jpeg';
  if (exp.hdr && !['jpeg', 'jxl'].includes(format)) fail(`hdr needs format jpeg or jxl, not ${format}`);
  if (exp.hdrHeadroom !== undefined && !exp.hdr) fail('hdrHeadroom needs hdr: true');
  if (exp.hdr && format === 'jxl' && exp.colorSpace && exp.colorSpace !== 'rec2020') fail('An HDR JPEG XL is always Rec. 2020: leave colorSpace out');
  if (exp.colorSpace && exp.colorSpace !== 'srgb' && ['avif', 'cube'].includes(format)) fail(`${format} is always written in sRGB: leave colorSpace out or use another format`);
  if (exp.tiffBitDepth !== undefined && format !== 'tiff') fail('tiffBitDepth needs format tiff');
  if (exp.longEdge && exp.resize) fail('Pass longEdge or resize, not both');
  if (exp.pad) ratioOf(exp.pad.ratio);
  for (const [k, c] of [['border', exp.border?.color], ['pad', exp.pad?.color], ['watermark', exp.watermark?.color]]) if (c !== undefined && !HEX.test(c)) fail(`${k}.color ${c} must look like #ffffff`);
  if (exp.watermark) {
    const { text, image } = exp.watermark;
    if (!text?.trim() === !image) fail('watermark needs either text or image');
    if (image) {
      await checkPath(image);
      if (!/\.(png|jpe?g|webp|tiff?)$/i.test(image)) fail('watermark.image must be a PNG, JPEG, WebP or TIFF');
      if (!(await fsp.stat(image).catch(() => null))?.isFile()) fail(`Watermark image not found: ${image}`);
    }
  }
  const t = exp.filenameTemplate;
  if (t !== undefined && t !== null) {
    if (!t.trim() || /[/\\\0]/.test(t) || t.trim().startsWith('.')) fail('filenameTemplate must be a file name without folders');
    const left = t.replace(VARIABLES, '');
    if (/[{}]/.test(left)) fail(`Unknown variable in filenameTemplate ${t}. Known: {original_filename}, {original_filename_number}, {sequence}, {sequence:4}, {YYYY}, {MM}, {DD}, {hh}, {mm}, {ss}`);
    if (paths.length > 1 && !UNIQUE.test(t) && (exp.onConflict ?? 'createUnique') !== 'createUnique') fail('With more than one photo and this onConflict, filenameTemplate needs {original_filename} or {sequence}: the photos would replace each other');
  }
  if (exp.preserveFolders) {
    await checkPath(exp.preserveFolders);
    const out = paths.find((p) => path.relative(exp.preserveFolders, p).startsWith('..'));
    if (out) fail(`${out} is not below preserveFolders ${exp.preserveFolders}`);
  }
  if (['overwrite', 'overwriteIfChanged'].includes(exp.onConflict)) {
    const real = async (d) => fsp.realpath(d).catch(() => path.resolve(d));
    const sources = new Set(await Promise.all([...new Set(paths.map((p) => path.dirname(p)))].map(real)));
    for (const d of new Set(paths.map((p) => outputDir(exp, p)))) {
      const names = await fsp.readdir(d).catch(() => []);
      if (sources.has(await real(d)) || names.some((n) => RAW.test(n))) {
        fail(`${d} holds original photos: ${exp.onConflict} could replace them. Export into another folder, or use onConflict createUnique.`);
      }
    }
  }
}

const outputDir = (exp, p) => (exp.preserveFolders ? path.join(exp.folder, path.relative(exp.preserveFolders, path.dirname(p))) : exp.folder);

function ratioOf(text) {
  const m = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/.exec(String(text).trim());
  const [w, h] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  if (!w || !h || w / h > 10 || h / w > 10) fail(`pad.ratio ${text} must look like "4:5"`);
  return { w, h };
}

/** RapidRAW exports the photos of a job one by one, so it would count every one as the first: the sequence is filled in here */
export function fillSequence(template, index, total) {
  if (!template) return template;
  return template.replace(/\{sequence(?::(\d{1,2}))?\}/g, (_, width) => String(index + 1).padStart(width === undefined ? String(total).length : Number(width), '0'));
}

/** ExportSettings of RapidRAW; sequence: {index, total} of the photo in its job */
export function exportSettings(opts, sequence) {
  const { quality = 90, longEdge, fastDenoise = true, preserveTimestamps = false, filenameTemplate = null, exportMasks = false } = opts;
  const resize = opts.resize ? { mode: opts.resize.mode, value: opts.resize.value, dontEnlarge: opts.resize.dontEnlarge !== false }
    : longEdge ? { mode: 'longEdge', value: longEdge, dontEnlarge: true } : null;
  const s = {
    filenameTemplate: sequence ? fillSequence(filenameTemplate, sequence.index, sequence.total) : filenameTemplate,
    jpegQuality: quality, tiffBitDepth: opts.tiffBitDepth ?? 16, keepMetadata: opts.metadata !== 'strip', preserveTimestamps, stripGps: opts.stripGps ?? opts.metadata === 'removeGps',
    resize, border: null, pad: null, watermark: null, exportMasks, preserveFolders: !!opts.preserveFolders, destinationType: 'customFolder', subfolder: '',
    fastDenoise: !!(fastDenoise && resize),
  };
  if (opts.colorSpace) s.colorSpace = opts.colorSpace;
  if (opts.hdr) Object.assign(s, { hdr: true, hdrHeadroom: opts.hdrHeadroom ?? 2 });
  if (opts.dpi) s.dpi = opts.dpi;
  if (opts.onConflict) s.onConflict = opts.onConflict;
  if (opts.alsoOriginal) s.exportOriginal = { crop: true, keepExposure: false };
  if (opts.border?.percent) s.border = { basis: 'longEdge', horizontalPercent: opts.border.percent, verticalPercent: opts.border.percent, color: opts.border.color ?? '#ffffff' };
  if (opts.pad) { const { w, h } = ratioOf(opts.pad.ratio); s.pad = { ratioWidth: w, ratioHeight: h, color: opts.pad.color ?? '#ffffff' }; }
  if (opts.watermark) {
    const { text, image, font = null, weight = 400, color: c = '#ffffff', anchor = 'bottomRight', scale = 10, margin = 5, opacity = 75 } = opts.watermark;
    s.watermark = { source: image ? { kind: 'image', path: image } : { kind: 'text', text, font, weight, color: c }, anchor, scale,
      offsetX: /Center$|^center$/.test(anchor) ? 0 : margin, offsetY: /^center/.test(anchor) ? 0 : margin, opacity };
  }
  return s;
}

export const outputFormat = (opts) => ({ jpeg: 'jpg' })[opts.format ?? 'jpeg'] ?? opts.format;
export const baseFolders = (opts) => (opts.preserveFolders ? [opts.preserveFolders] : []);

/** About the long edge of the exported file, for comparing noise at the same size */
export function measureEdge(exp) {
  const about = exp?.longEdge || (exp?.resize ? exp.resize.value * (exp.resize.mode === 'longEdge' ? 1 : 1.5) : 0);
  return Math.round(Math.min(2048, about || 2048));
}

/**
 * How the automatic check looks at an export: 'file' measures it directly; 'preview' measures the photo as developed,
 * because bars and frames of one colour would count as white or black; 'none' for files that are no picture.
 */
export const checkBasis = (exp) => (exp.format === 'cube' ? 'none' : exp.pad || exp.border?.percent ? 'preview' : 'file');

/** Files RapidRAW writes next to an export; they go with it when it is exported again after a fix */
export const companions = (exp, output) => (exp.alsoOriginal ? [path.join(path.dirname(output), `${path.parse(output).name}_original${path.extname(output)}`)] : []);

/** Expected total size: RapidRAW renders the first photo small and scales it up */
export async function estimateExport(bridge, exp, paths) {
  const sample = [...new Set([paths[0], paths[Math.floor(paths.length / 2)], paths[paths.length - 1]])];
  const sizes = [];
  for (const p of sample) {
    const n = await bridge('estimate_export_sizes', { paths: [p], exportSettings: exportSettings(exp), outputFormat: outputFormat(exp), currentEditPath: null, currentEditAdjustments: null });
    if (typeof n === 'number') sizes.push(n);
  }
  if (!sizes.length) throw new Error('RapidRAW could not estimate the size');
  const mean = sizes.reduce((a, b) => a + b, 0) / sizes.length;
  const mb = (b) => `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`;
  return { photos: paths.length, perPhoto: mb(mean), total: mb(mean * paths.length), totalBytes: Math.round(mean * paths.length), basedOn: sample.length,
    note: 'A rough estimate from small renders; nothing was exported.' };
}
