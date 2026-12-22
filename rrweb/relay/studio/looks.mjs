// The ready-made looks of the studio. A look is data: the grade RapidRAW develops the photo with, and steps for the
// other programs. AI clients can send a recipe of their own in the same format (rapidraw_studio {recipe}).
//
// Steps:
//   {app: "blender", kind: "beams" | "embers" | "title", params, scale, as}      renders an element
//   {app: "gimp", input, filters: [{op, params}], as}                            filters a copy of an image
//   {app: "photocraft", layers: [...]}                                           builds the layered photo, bottom to top
// Layers:
//   {place: "<as>", name, blend, opacity, mask, feather, expand}   an image made by an earlier step
//   {copy: "photo" | "performer", name, blend, opacity, mask, dx, dy, zoom}     the photo again, or only the performer
//   {fill: "#04050b", opacity, blend, mask, feather, name}        one colour
//   {rim: "#ff7a1a", width: "0.8%", name, opacity}                coloured light on the edges of the performer
//   {text: "...", x, y, size, color, name}                      flat lettering
//   {id: "<PhotoCraft command>", params}                           any PhotoCraft command, on the layer made last
//   {line: "#ffffff", width: "0.3%", smooth: "0.6%", soft: "0.5%"}   a drawn, smoothed line around the performer
// mask: "behind" (not over the performer), "only" (only on the performer) or "face" (everywhere but on the face).
// "3%" anywhere in a number's place is a length relative to the photo's long edge.
// "$x", "$y": the performer's head (0..1); "$a", "$b": the two light colours; "$title"; "$seed"; "$W", "$H": size in pixels;
// "$dim": 0 on a dark stage to 0.8 in a bright room; "$lo", "$hi", "$gamma": levels that spread the tones evenly.
const cmd = (id, params = {}) => ({ id, params });

// a bright room or daylight falls into darkness first, the performer less; on a dark stage these layers are left out
const NIGHT = [
  { fill: '#04050b', name: 'Night', opacity: '$dim', mask: 'behind', feather: '0.3%' },
  { fill: '#04050b', name: 'Night on everything', opacity: '$dimAll' },
];
const STAGE = { contrast: 18, highlights: -30, shadows: 12, blacks: -6, clarity: 18, structure: 10, vibrance: 12, dehaze: 6, vignetteAmount: -25, vignetteMidpoint: 40, vignetteFeather: 70 };

export const LOOKS = [
  {
    id: 'stadium-beams', title: 'Stadium Beams', needs: ['photocraft', 'blender'],
    description: 'Big light show: coloured beams in haze behind the performer, with light on the edges of the body.',
    grade: STAGE,
    steps: [
      { app: 'blender', kind: 'beams', scale: 0.4, params: { colors: ['$a', '$b'], focus: ['$x', '$y'], count: 9, seed: '$seed' }, as: 'beams' },
      { app: 'photocraft', layers: [
        ...NIGHT,
        { place: 'beams', name: 'Beams', blend: 'screen', opacity: 0.95, mask: 'behind', feather: '0.4%' },
        { place: 'beams', name: 'Haze in front', blend: 'screen', opacity: 0.16 },
        cmd('filter.blur.gaussianBlur', { radius: '1.5%' }),
        { rim: '$b', name: 'Rim light', width: '0.5%', blend: 'colorDodge', opacity: 0.5 },
      ] },
    ],
  },
  {
    id: 'inferno', title: 'Inferno', needs: ['photocraft', 'blender'],
    description: 'Pyro and flying sparks around the performer, warm glow from below. For rock and metal.',
    grade: { ...STAGE, temperature: 12, contrast: 24, clarity: 26, structure: 16, vignetteAmount: -40 },
    colors: ['#ff6a1a', '#ffb347'],
    steps: [
      { app: 'blender', kind: 'embers', scale: 0.75, params: { focus: ['$x', '$y'], seed: '$seed' }, as: 'embers' },
      { app: 'photocraft', layers: [
        ...NIGHT,
        cmd('gradient.fill.create', { from: [0, '$H'], to: [0, 0], stops: [[0, '#ff4a08'], [0.55, '#5a1200'], [1, '#000000']], mode: 'screen', opacity: 20 }),
        // on lit parts only: black clothes stay black
        cmd('gradient.fill.create', { from: [0, '$H'], to: [0, 0], stops: [[0, '#ff6a1a'], [0.7, '#808080'], [1, '#808080']], mode: 'overlay', opacity: 45 }),
        { place: 'embers', name: 'Spark glow', blend: 'screen', opacity: 0.8, mask: 'behind', feather: '0.6%' },
        cmd('filter.blur.gaussianBlur', { radius: '1.2%' }),
        { place: 'embers', name: 'Sparks', blend: 'screen', opacity: 1, mask: 'behind', feather: '0.3%' },
        { rim: '#ff7a1a', name: 'Fire light', width: '0.6%', blend: 'colorDodge', opacity: 0.55 },
      ] },
    ],
  },
  {
    id: 'prism', title: 'Prism', needs: ['photocraft', 'gimp'],
    description: 'A glass prism in front of the lens: the lights break into facets around the performer.',
    grade: { ...STAGE, glowAmount: 15, halationAmount: 12 },
    steps: [
      { app: 'gimp', input: 'photo', as: 'facets', filters: [
        { op: 'gegl:mirrors', params: { 'n-segs': 5, 'c-x': '$x', 'c-y': '$y', 'o-x': 0.12, 'o-y': 0.05, 'r-angle': 24 } },
        { op: 'gegl:motion-blur-zoom', params: { 'center-x': '$x', 'center-y': '$y', factor: 0.2 } },
      ] },
      { app: 'photocraft', layers: [
        { place: 'facets', name: 'Prism facets', blend: 'lighten', opacity: 0.85, mask: 'behind', feather: '2.5%', expand: '1%' },
        { copy: 'photo', name: 'Red ghost', blend: 'screen', opacity: 0.4, dx: '-2.2%', zoom: 1.04, mask: 'behind', feather: '1.5%' },
        cmd('image.adjustments.channelMixer', { red: [100, 0, 0, 0], green: [0, 0, 0, 0], blue: [0, 0, 0, 0] }),
        { copy: 'photo', name: 'Blue ghost', blend: 'screen', opacity: 0.4, dx: '2.2%', zoom: 1.04, mask: 'behind', feather: '1.5%' },
        cmd('image.adjustments.channelMixer', { red: [0, 0, 0, 0], green: [0, 40, 0, 0], blue: [0, 0, 100, 0] }),
        ...NIGHT,
      ] },
    ],
  },
  {
    id: 'ghost-echo', title: 'Ghost Echo', needs: ['photocraft'],
    description: 'Multiple exposure: coloured, moving echoes of the performer on both sides of a sharp frame.',
    grade: STAGE, subject: true,
    steps: [
      { app: 'photocraft', layers: [
        ...NIGHT,
        { copy: 'performer', name: 'Echo far left', blend: 'screen', opacity: 0.7, dx: '-19%', zoom: 1.06, mask: 'behind', feather: '0.6%' },
        cmd('image.adjustments.levels', { inWhite: 120, gamma: 1.25 }),
        cmd('filter.blur.motionBlur', { angle: 0, distance: '2.2%' }),
        cmd('image.adjustments.gradientMap', { stops: [[0, '#000000'], [0.65, '$a'], [1, '#ffffff']] }),
        { copy: 'performer', name: 'Echo far right', blend: 'screen', opacity: 0.7, dx: '19%', zoom: 1.06, mask: 'behind', feather: '0.6%' },
        cmd('image.adjustments.levels', { inWhite: 120, gamma: 1.25 }),
        cmd('filter.blur.motionBlur', { angle: 0, distance: '2.2%' }),
        cmd('image.adjustments.gradientMap', { stops: [[0, '#000000'], [0.65, '$b'], [1, '#ffffff']] }),
        { copy: 'performer', name: 'Echo left', blend: 'screen', opacity: 0.95, dx: '-9.5%', zoom: 1.03, mask: 'behind', feather: '0.6%' },
        cmd('image.adjustments.levels', { inWhite: 140, gamma: 1.2 }),
        cmd('filter.blur.motionBlur', { angle: 0, distance: '0.9%' }),
        cmd('image.adjustments.gradientMap', { stops: [[0, '#000000'], [0.65, '$a'], [1, '#ffffff']] }),
        { copy: 'performer', name: 'Echo right', blend: 'screen', opacity: 0.95, dx: '9.5%', zoom: 1.03, mask: 'behind', feather: '0.6%' },
        cmd('image.adjustments.levels', { inWhite: 140, gamma: 1.2 }),
        cmd('filter.blur.motionBlur', { angle: 0, distance: '0.9%' }),
        cmd('image.adjustments.gradientMap', { stops: [[0, '#000000'], [0.65, '$b'], [1, '#ffffff']] }),
      ] },
    ],
  },
  {
    id: 'headliner', title: 'Headliner', needs: ['photocraft', 'blender'], subject: true, wantsTitle: true,
    description: 'Poster: the band name in 3D chrome letters, lit by the stage colours, behind the performer\'s head or, without room above it, in front at the bottom. Needs title.',
    grade: { ...STAGE, contrast: 24, vignetteAmount: -35 },
    steps: [
      { app: 'blender', kind: 'title', scale: 1, params: { text: '$title', colors: ['$a', '$b'], center: [0.5, '$titleY'], style: '$titleStyle', maxHeight: 0.24 }, as: 'title' },
      { app: 'photocraft', layers: [
        ...NIGHT,
        { place: 'title', name: 'Title glow', blend: 'screen', opacity: 0.16, mask: '$titleMask', feather: '0.3%' },
        cmd('filter.blur.gaussianBlur', { radius: '2.2%' }),
        { place: 'title', name: 'Title', blend: 'normal', opacity: 1, mask: '$titleMask', feather: '0.12%', fixed: true },
      ] },
    ],
  },
  {
    id: 'glitch', title: 'Glitch', needs: ['photocraft', 'gimp'],
    description: 'Broken-screen look of electronic shows: torn lines and split colours around a readable performer.',
    grade: { ...STAGE, saturation: 8, contrast: 26 },
    steps: [
      { app: 'gimp', input: 'photo', as: 'torn', filters: [{ op: 'gegl:shift', params: { shift: '3%', direction: 'horizontal', seed: '$seed' } }, { op: 'gegl:pixelize', params: { 'size-x': '1.6%', 'size-y': '0.12%' } }] },
      { app: 'photocraft', layers: [
        { place: 'torn', name: 'Torn lines', blend: 'lighten', opacity: 0.9, mask: 'behind', feather: '1.2%' },
        { copy: 'photo', name: 'Red shift', blend: 'normal', opacity: 1, dx: '-0.9%', channels: [true, false, false], mask: 'face' },
        { copy: 'photo', name: 'Blue shift', blend: 'normal', opacity: 1, dx: '0.9%', channels: [false, false, true], mask: 'face' },
      ] },
    ],
  },
  {
    id: 'neon-outline', title: 'Neon Outline', needs: ['photocraft'], subject: true,
    description: 'A glowing neon line traces the performer, the stage behind falls into deep colour.',
    grade: { ...STAGE, exposure: -0.15, contrast: 26 },
    steps: [
      { app: 'photocraft', layers: [
        ...NIGHT,
        cmd('gradient.fill.create', { from: [0, 0], to: ['$W', '$H'], stops: [[0, '$a'], [1, '$b']], mode: 'multiply', opacity: 60 }),
        { copy: 'performer', name: 'Performer', blend: 'normal', opacity: 1, fixed: true },
        { line: '$a', name: 'Neon haze', width: '1.6%', smooth: '0.7%', soft: '1.8%', opacity: 0.75 },
        { line: '$a', name: 'Neon glow', width: '0.45%', smooth: '0.7%', soft: '0.3%', opacity: 1 },
        { line: '#ffffff', name: 'Neon tube', width: '0.14%', smooth: '0.7%', soft: '0.03%', opacity: 0.95, fixed: true },
        { rim: '$b', name: 'Neon on the body', width: '0.6%', opacity: 0.45 },
      ] },
    ],
  },
  {
    id: 'gig-poster', title: 'Gig Poster', needs: ['photocraft', 'gimp'],
    description: 'Two-colour screen print with halftone dots, like a printed gig poster. Title is optional.',
    grade: { ...STAGE, contrast: 35, clarity: 35, structure: 25, shadows: 25, exposure: 0.3 },
    steps: [
      { app: 'gimp', input: 'photo', as: 'dots', filters: [
        { op: 'gegl:levels', params: { 'in-high': '$hiPart' } },
        { op: 'gegl:newsprint', params: { 'color-model': 'black-on-white', pattern: 'circle', period: '0.55%', angle: 30 } },
      ] },
      { app: 'photocraft', layers: [
        cmd('layer.newAdjustmentLayer.levels', { inBlack: '$lo', inWhite: '$hi', gamma: '$gamma' }),
        { place: 'dots', name: 'Halftone', blend: 'overlay', opacity: 0.6 },
        cmd('layer.newAdjustmentLayer.gradientMap', { stops: [[0, '#0b0a14'], [0.22, '#0b0a14'], [0.3, '$deepA'], [0.5, '$a'], [0.78, '$a'], [0.86, '#fff1d6'], [1, '#fff1d6']] }),
        cmd('gradient.fill.create', { from: [0, '$H'], to: [0, '$band'], stops: [[0, '#0b0a14'], [1, '#0b0a14']], transparency: [[0, 96], [0.55, 80], [1, 0]] }),
        { text: '$title', name: 'Title', y: 0.93, size: '10%', color: '#fff1d6' },
      ] },
    ],
  },
  {
    id: 'zoom-burst', title: 'Zoom Burst', needs: ['photocraft'],
    description: 'The stage explodes outwards from a sharp performer, as if the lens was zoomed during the exposure.',
    grade: STAGE,
    steps: [
      { app: 'photocraft', layers: [
        { copy: 'photo', name: 'Zoom burst', blend: 'normal', opacity: 1, mask: 'behind', feather: '1.6%', expand: '0.6%' },
        cmd('filter.blur.radialBlur', { method: 'zoom', amount: 28, quality: 'best', centerX: '$x', centerY: '$y' }),
        { copy: 'photo', name: 'Light streaks', blend: 'lighten', opacity: 0.7, mask: 'behind', feather: '1.6%' },
        cmd('filter.blur.radialBlur', { method: 'zoom', amount: 60, quality: 'best', centerX: '$x', centerY: '$y' }),
      ] },
    ],
  },
];
