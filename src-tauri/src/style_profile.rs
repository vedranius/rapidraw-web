//! Content-aware style profiles.
//!
//! A `StyleProfile` is a reusable "look" (a partial adjustments JSON, optionally
//! a LUT) plus the content tags that should trigger it. Profiles can be:
//!
//! * built-in (shipped with the app, matched against CLIP tags such as
//!   `concert` / `metal concert` / `stage lighting`),
//! * authored by the user (saved to `style_profiles.json`),
//! * *learned* from a set of already-edited images (their `.rrdata` sidecars),
//!   which is how a photographer captures a band-specific or personal look.
//!
//! Matching uses the same CLIP tags the background indexer writes into the
//! sidecar, so no extra inference is needed. Applying a profile reuses the
//! existing `apply_adjustments_to_paths` pipeline (merge + thumbnail refresh).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tauri::{AppHandle, Emitter, Manager};

use crate::library::sidecars::{apply_adjustments_to_paths_map, parse_virtual_path};
use crate::library::thumbnails::cached_analysis_source;
use crate::photo_analysis::{PhotoStats, analyze_thumbnail_cached};

/// Values that are pure "look" scalars and have a neutral (0) default, so they
/// can be scaled by intensity and averaged when learning a profile.
const SCALAR_LOOK_KEYS: &[&str] = &[
    "exposure",
    "brightness",
    "contrast",
    "highlights",
    "shadows",
    "whites",
    "blacks",
    "clarity",
    "dehaze",
    "vibrance",
    "saturation",
    "structure",
    "sharpness",
    "grainAmount",
    "vignetteAmount",
    "temperature",
    "tint",
    "hue",
    "colorNoiseReduction",
    "lumaNoiseReduction",
    "flareAmount",
    "glowAmount",
    "halationAmount",
];

/// Groups whose numeric leaves all default to 0 and can be scaled/averaged.
/// (Individual leaves that should not be scaled are skipped below.)
const NESTED_LOOK_GROUPS: &[&str] = &["hsl", "colorGrading", "colorCalibration"];

/// Nested leaves that are positions/tuning rather than amounts and must not be
/// scaled by intensity.
const NESTED_UNSCALED_LEAVES: &[&str] = &["blending", "split1", "split2", "split3"];

const CURVE_GROUPS: &[&str] = &["curves", "pointCurves"];
const CURVE_CHANNELS: &[&str] = &["luma", "red", "green", "blue"];

/// x positions (0..255) at which learned curves are sampled and averaged.
const CURVE_GRID: [u8; 9] = [0, 32, 64, 96, 128, 160, 192, 224, 255];

// ---------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StyleProfileLut {
    pub name: String,
    pub path: String,
    pub is_built_in: bool,
    #[serde(default = "default_intensity")]
    pub intensity: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StyleProfile {
    pub id: String,
    pub name: String,
    /// Content tags that make this profile a candidate for an image.
    #[serde(default)]
    pub detect_tags: Vec<String>,
    /// Optional artist/subject this look belongs to (e.g. "Iron Maiden").
    #[serde(default)]
    pub subject: Option<String>,
    /// Partial adjustments overlaid onto the image when applied.
    pub adjustments: Value,
    #[serde(default)]
    pub lut: Option<StyleProfileLut>,
    #[serde(default = "default_intensity")]
    pub intensity: f64,
    /// Built-in profiles cannot be overwritten or deleted.
    #[serde(default)]
    pub built_in: bool,
    #[serde(default)]
    pub description: Option<String>,
}

fn default_intensity() -> f64 {
    100.0
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StyleMatch {
    pub path: String,
    pub profile_id: String,
    pub profile_name: String,
    pub score: f64,
    pub matched_tags: Vec<String>,
}

/// What the automatic style picker thinks it is looking at. The scene name is
/// a small, stable vocabulary (`concert`, `portrait`, `landscape`, ...), not a
/// translated label; the UI translates it.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SceneAnalysis {
    pub scene: String,
    /// `person`, `group`, `performer`, `wildlife` or `scene`.
    pub subject: String,
    pub has_person: bool,
    pub confidence: f64,
    pub reasons: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StyleCandidate {
    pub profile: StyleProfile,
    pub score: f64,
    pub matched_tags: Vec<String>,
    pub reason: String,
    /// `recommended`, `color`, `film` or `monochrome`.
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StyleSuggestion {
    pub path: String,
    pub scene: SceneAnalysis,
    pub candidates: Vec<StyleCandidate>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StyleAssignment {
    pub path: String,
    pub profile_id: String,
}

/// Extra directions generated on demand when the user asks for more styles
/// than the current scene has distinct built-in profiles. They live for this
/// app session; saving one as a profile makes it permanent.
static SESSION_VARIANTS: OnceLock<Mutex<HashMap<String, StyleProfile>>> = OnceLock::new();

fn session_variants() -> &'static Mutex<HashMap<String, StyleProfile>> {
    SESSION_VARIANTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn bump_variant_scalar(adjustments: &mut Value, key: &str, delta: f64) {
    let Some(map) = adjustments.as_object_mut() else {
        return;
    };
    let current = map.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    map.insert(
        key.to_string(),
        json!((current + delta).clamp(-200.0, 200.0)),
    );
}

fn make_session_variant(base: &StyleProfile, index: usize) -> StyleProfile {
    const SUFFIXES: [&str; 6] = ["Soft", "Bold", "Cinematic", "Pastel", "Punchy", "Airy"];
    let mut profile = base.clone();
    profile.id = format!("session-{}-{}", base.id, index);
    profile.name = if index < SUFFIXES.len() {
        format!("{} — {}", base.name, SUFFIXES[index])
    } else {
        format!("{} — Variation {}", base.name, index + 1)
    };
    profile.description = Some(
        "An extra direction generated for this AI Style session. Save it as a profile to keep it."
            .to_string(),
    );
    profile.built_in = true;
    match index % 6 {
        0 => {
            bump_variant_scalar(&mut profile.adjustments, "contrast", -4.0);
            bump_variant_scalar(&mut profile.adjustments, "shadows", 4.0);
            bump_variant_scalar(&mut profile.adjustments, "saturation", -3.0);
            bump_variant_scalar(&mut profile.adjustments, "grainAmount", 2.0);
        }
        1 => {
            bump_variant_scalar(&mut profile.adjustments, "contrast", 6.0);
            bump_variant_scalar(&mut profile.adjustments, "clarity", 2.0);
            bump_variant_scalar(&mut profile.adjustments, "blacks", -2.0);
        }
        2 => {
            bump_variant_scalar(&mut profile.adjustments, "temperature", 2.0);
            bump_variant_scalar(&mut profile.adjustments, "vibrance", 3.0);
            bump_variant_scalar(&mut profile.adjustments, "glowAmount", 2.0);
        }
        3 => {
            bump_variant_scalar(&mut profile.adjustments, "highlights", -3.0);
            bump_variant_scalar(&mut profile.adjustments, "whites", -2.0);
            bump_variant_scalar(&mut profile.adjustments, "saturation", 2.0);
        }
        4 => {
            bump_variant_scalar(&mut profile.adjustments, "clarity", 4.0);
            bump_variant_scalar(&mut profile.adjustments, "structure", 2.0);
            bump_variant_scalar(&mut profile.adjustments, "contrast", 3.0);
        }
        _ => {
            bump_variant_scalar(&mut profile.adjustments, "temperature", -2.0);
            bump_variant_scalar(&mut profile.adjustments, "tint", 1.0);
            bump_variant_scalar(&mut profile.adjustments, "shadows", 2.0);
        }
    }
    if let Some(lut) = profile.lut.as_mut() {
        lut.intensity = (lut.intensity * 0.85).clamp(0.0, 100.0);
    }
    profile
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileUsage {
    pub profile_id: String,
    pub profile_name: String,
    pub count: usize,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AutoStyleSummary {
    pub applied: usize,
    pub skipped: Vec<String>,
    pub by_profile: Vec<ProfileUsage>,
}

// ---------------------------------------------------------------------------
// Built-in profiles
// ---------------------------------------------------------------------------

const HSL_CHANNELS: [&str; 8] = [
    "reds", "oranges", "yellows", "greens", "aquas", "blues", "purples", "magentas",
];

/// HSL mixer values as `[(hue, saturation, luminance); 8]` for reds..magentas.
/// This is what gives a look its colour identity instead of a blunt global
/// saturation slider.
pub(crate) fn hsl_look(values: [(f64, f64, f64); 8]) -> Value {
    let mut map = Map::new();
    for (i, name) in HSL_CHANNELS.iter().enumerate() {
        let (hue, saturation, luminance) = values[i];
        map.insert(
            (*name).to_string(),
            json!({
                "hue": hue,
                "saturation": saturation,
                "luminance": luminance,
            }),
        );
    }
    Value::Object(map)
}

/// Three-way colour grading: `(hue, saturation, luminance)` per tonal range.
/// Hue is in degrees, saturation/luminance in -100..100.
pub(crate) fn grading(
    shadows: (f64, f64, f64),
    midtones: (f64, f64, f64),
    highlights: (f64, f64, f64),
    balance: f64,
    blending: f64,
) -> Value {
    let leaf = |(hue, saturation, luminance): (f64, f64, f64)| json!({ "hue": hue, "saturation": saturation, "luminance": luminance });
    json!({
        "balance": balance,
        "blending": blending,
        "global": { "hue": 0.0, "saturation": 0.0, "luminance": 0.0 },
        "shadows": leaf(shadows),
        "midtones": leaf(midtones),
        "highlights": leaf(highlights),
    })
}

/// Point curves. A channel left empty is an identity line. X/Y are 0..255.
pub(crate) fn curves(
    luma: &[(f64, f64)],
    red: &[(f64, f64)],
    green: &[(f64, f64)],
    blue: &[(f64, f64)],
) -> Value {
    fn points(points: &[(f64, f64)]) -> Value {
        Value::Array(
            points
                .iter()
                .map(|(x, y)| json!({ "x": x, "y": y }))
                .collect(),
        )
    }
    let identity: &[(f64, f64)] = &[(0.0, 0.0), (255.0, 255.0)];
    json!({
        "luma": points(if luma.is_empty() { identity } else { luma }),
        "red": points(if red.is_empty() { identity } else { red }),
        "green": points(if green.is_empty() { identity } else { green }),
        "blue": points(if blue.is_empty() { identity } else { blue }),
    })
}

/// Reference to one of the film LUTs bundled with the app
/// (`src-tauri/resources/film_luts`). The concrete path is resolved in
/// [`all_style_profiles`] because it depends on the installation directory.
pub(crate) fn film_lut(name: &str, intensity: f64) -> Option<StyleProfileLut> {
    Some(StyleProfileLut {
        name: name.to_string(),
        path: String::new(),
        is_built_in: true,
        intensity: intensity.clamp(0.0, 100.0),
    })
}

fn tag_list(list: &[&str]) -> Vec<String> {
    list.iter().map(|value| (*value).to_string()).collect()
}

/// The bundled film emulations, by exact resource name.
const LUT_FUJI_400H: &str = "F-Pro 400H";
const LUT_EKTAR_100: &str = "K-Ektar 100";
const LUT_GOLD_200: &str = "K-Gold 200";
const LUT_PORTRA_400: &str = "K-Portra 400";
const LUT_VISION_250D: &str = "K-Vision 250D Cinematic";
const LUT_VISION_500T: &str = "K-Vision 500T Cinematic";

/// Genre-based starter looks, matched against CLIP content tags.
///
/// Design rules:
/// * no fixed exposure — photos are already exposed; only small lifts for
///   low-key scenes, and the automatic pass adds tag-aware tweaks on top,
/// * every look combines a bundled film LUT with deliberate grading (HSL
///   mixer + three-way colour grading + a point curve) instead of one blunt
///   slider, so the result reads as a real "filter",
/// * highlights are protected and blacks are deep but not crushed,
/// * concert looks are split into dark/punchy, warm/acoustic, neon/EDM and
///   monochrome so a whole event does not get one identical treatment.
pub fn builtin_style_profiles() -> Vec<StyleProfile> {
    vec![
        StyleProfile {
            id: "builtin-concert-dark".to_string(),
            name: "Concert — Dark & Punchy".to_string(),
            detect_tags: tag_list(&[
                "metal concert",
                "rock concert",
                "rock band",
                "guitarist",
                "bassist",
                "drummer",
                "headbanging",
                "mosh pit",
                "crowd surfing",
                "smoke machine",
                "laser lights",
                "pyrotechnics",
                "concert",
                "live music",
                "live concert",
                "stage",
                "stage lighting",
                "stage lights",
                "spotlight",
                "musician",
                "band",
                "performer",
                "singer",
                "audience",
                "gig",
                "encore",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 14.0,
                "highlights": -22.0,
                "shadows": -4.0,
                "whites": 6.0,
                "blacks": -14.0,
                "clarity": 10.0,
                "structure": 8.0,
                "dehaze": 6.0,
                "vibrance": 10.0,
                "saturation": -6.0,
                "temperature": -2.0,
                "tint": 2.0,
                "hsl": hsl_look([
                    (-4.0, 14.0, -4.0),
                    (-2.0, 8.0, 0.0),
                    (0.0, -14.0, -6.0),
                    (0.0, -28.0, -10.0),
                    (0.0, -10.0, -4.0),
                    (-4.0, 2.0, -10.0),
                    (0.0, 6.0, 0.0),
                    (0.0, 12.0, 0.0),
                ]),
                "colorGrading": grading(
                    (210.0, 18.0, -2.0),
                    (0.0, 0.0, 0.0),
                    (38.0, 12.0, 0.0),
                    -10.0,
                    55.0,
                ),
                "curves": curves(
                    &[(0.0, 0.0), (28.0, 22.0), (96.0, 100.0), (176.0, 186.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[(0.0, 8.0), (96.0, 96.0), (255.0, 255.0)],
                ),
                "glowAmount": 4.0,
                "halationAmount": 8.0,
                "vignetteAmount": -26.0,
                "vignetteFeather": 55.0,
                "vignetteMidpoint": 45.0,
                "grainAmount": 8.0,
                "grainRoughness": 55.0,
                "grainSize": 30.0,
            }),
            lut: film_lut(LUT_VISION_500T, 55.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Cinematic tungsten film with deep blacks, cool shadows, warm stage lights and a subtle halation glow. Built for metal and rock shows.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-concert-warm".to_string(),
            name: "Concert — Warm Stage".to_string(),
            detect_tags: tag_list(&[
                "acoustic concert",
                "classical concert",
                "club concert",
                "saxophone",
                "piano",
                "violin",
                "trumpet",
                "acoustic guitar",
                "keyboard",
                "vocalist",
                "concert",
                "live music",
                "musician",
                "band",
                "stage",
                "audience",
                "singer",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 8.0,
                "highlights": -18.0,
                "shadows": 14.0,
                "whites": 4.0,
                "blacks": -6.0,
                "clarity": 2.0,
                "dehaze": 4.0,
                "vibrance": 10.0,
                "temperature": 6.0,
                "tint": 2.0,
                "hsl": hsl_look([
                    (2.0, 8.0, 4.0),
                    (4.0, 12.0, 6.0),
                    (6.0, 8.0, 4.0),
                    (0.0, -10.0, 0.0),
                    (0.0, -6.0, 0.0),
                    (6.0, -8.0, 0.0),
                    (0.0, 4.0, 0.0),
                    (0.0, 4.0, 0.0),
                ]),
                "colorGrading": grading(
                    (30.0, 12.0, 0.0),
                    (35.0, 4.0, 0.0),
                    (45.0, 14.0, 0.0),
                    10.0,
                    50.0,
                ),
                "curves": curves(
                    &[(0.0, 4.0), (64.0, 70.0), (160.0, 178.0), (255.0, 250.0)],
                    &[],
                    &[],
                    &[],
                ),
                "glowAmount": 6.0,
                "vignetteAmount": -14.0,
                "grainAmount": 6.0,
            }),
            lut: film_lut(LUT_GOLD_200, 45.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Warm Kodak Gold film look with creamy skin, amber stage light and a gentle filmic fade. Built for acoustic, jazz and soul sets.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-concert-neon".to_string(),
            name: "Concert — Neon / EDM".to_string(),
            detect_tags: tag_list(&[
                "club concert",
                "arena concert",
                "dj",
                "turntable",
                "laser lights",
                "light show",
                "smoke machine",
                "pyrotechnics",
                "confetti",
                "neon",
                "concert",
                "live music",
                "stage",
                "stage lighting",
                "festival",
                "festival crowd",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 14.0,
                "highlights": -20.0,
                "shadows": 4.0,
                "whites": 4.0,
                "blacks": -12.0,
                "clarity": 8.0,
                "dehaze": 6.0,
                "vibrance": 16.0,
                "saturation": -2.0,
                "temperature": -4.0,
                "tint": 6.0,
                "hsl": hsl_look([
                    (0.0, 10.0, 0.0),
                    (-2.0, -4.0, 0.0),
                    (0.0, -10.0, 0.0),
                    (0.0, -22.0, -6.0),
                    (-6.0, 12.0, 0.0),
                    (-8.0, 18.0, -6.0),
                    (0.0, 18.0, 0.0),
                    (0.0, 22.0, 0.0),
                ]),
                "colorGrading": grading(
                    (220.0, 24.0, 0.0),
                    (270.0, 6.0, 0.0),
                    (300.0, 18.0, 0.0),
                    0.0,
                    55.0,
                ),
                "curves": curves(
                    &[(0.0, 0.0), (32.0, 24.0), (128.0, 136.0), (208.0, 222.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[(0.0, 12.0), (128.0, 130.0), (255.0, 255.0)],
                ),
                "glowAmount": 8.0,
                "halationAmount": 6.0,
                "vignetteAmount": -18.0,
                "grainAmount": 5.0,
            }),
            lut: film_lut(LUT_VISION_500T, 40.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Cool cinematic base with teal shadows and magenta highlights so lasers and LED walls pop. Built for EDM, club and arena shows.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-concert-mono".to_string(),
            name: "Concert — Monochrome".to_string(),
            detect_tags: tag_list(&[
                "monochrome",
                "black and white",
                "silhouette",
                "low-key",
                "dramatic",
                "concert",
                "live music",
                "stage",
                "stage lighting",
                "musician",
                "singer",
                "guitarist",
                "drummer",
            ]),
            subject: None,
            adjustments: json!({
                "saturation": -100.0,
                "contrast": 18.0,
                "highlights": -25.0,
                "shadows": 2.0,
                "whites": 8.0,
                "blacks": -18.0,
                "clarity": 14.0,
                "structure": 10.0,
                "dehaze": 8.0,
                "curves": curves(
                    &[(0.0, 0.0), (32.0, 20.0), (128.0, 138.0), (224.0, 232.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -30.0,
                "grainAmount": 14.0,
                "grainRoughness": 60.0,
                "grainSize": 35.0,
            }),
            lut: None,
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Gritty high-contrast black and white with strong structure and heavy grain. Great when the stage light does the work.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-festival-pop".to_string(),
            name: "Festival — Bright & Vivid".to_string(),
            detect_tags: tag_list(&[
                "festival",
                "festival crowd",
                "open air concert",
                "confetti",
                "pyrotechnics",
                "light show",
                "colorful",
                "crowd",
                "concert",
                "live music",
                "music",
                "celebration",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 6.0,
                "highlights": -12.0,
                "shadows": 18.0,
                "whites": 6.0,
                "blacks": -2.0,
                "clarity": 4.0,
                "vibrance": 20.0,
                "saturation": 4.0,
                "hsl": hsl_look([
                    (0.0, 8.0, 0.0),
                    (0.0, 6.0, 2.0),
                    (-2.0, 10.0, 6.0),
                    (0.0, 6.0, 2.0),
                    (0.0, 8.0, 0.0),
                    (0.0, 12.0, 0.0),
                    (0.0, 10.0, 0.0),
                    (0.0, 10.0, 0.0),
                ]),
                "colorGrading": grading(
                    (200.0, 8.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (55.0, 8.0, 0.0),
                    5.0,
                    50.0,
                ),
                "curves": curves(
                    &[(0.0, 4.0), (64.0, 74.0), (160.0, 172.0), (255.0, 252.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -10.0,
                "grainAmount": 3.0,
            }),
            lut: film_lut(LUT_EKTAR_100, 40.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Bright, saturated Kodak Ektar daylight look with lifted shadows. For outdoor festivals, confetti and daylight crowds.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-portrait-natural".to_string(),
            name: "Portrait — Natural & Soft".to_string(),
            detect_tags: tag_list(&[
                "portrait",
                "candid",
                "face",
                "smile",
                "person",
                "woman",
                "man",
                "child",
                "couple",
                "family",
                "group",
                "natural light",
                "soft light",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 3.0,
                "highlights": -12.0,
                "shadows": 10.0,
                "whites": 2.0,
                "clarity": -6.0,
                "structure": -2.0,
                "vibrance": 6.0,
                "saturation": -2.0,
                "temperature": 4.0,
                "tint": 1.0,
                "hsl": hsl_look([
                    (2.0, 2.0, 4.0),
                    (4.0, 4.0, 8.0),
                    (0.0, -4.0, 4.0),
                    (0.0, -6.0, 0.0),
                    (0.0, -2.0, 0.0),
                    (0.0, -2.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (0.0, 0.0, 0.0),
                ]),
                "colorGrading": grading(
                    (25.0, 8.0, 0.0),
                    (30.0, 2.0, 0.0),
                    (45.0, 6.0, 0.0),
                    5.0,
                    50.0,
                ),
                "curves": curves(
                    &[(0.0, 6.0), (64.0, 72.0), (160.0, 170.0), (255.0, 248.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -8.0,
                "grainAmount": 3.0,
            }),
            lut: film_lut(LUT_PORTRA_400, 30.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Soft Kodak Portra portrait look: gentle contrast, creamy skin and a filmic highlight roll-off.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-wedding-airy".to_string(),
            name: "Wedding — Airy & Bright".to_string(),
            detect_tags: tag_list(&[
                "wedding",
                "couple",
                "celebration",
                "flowers",
                "rose",
                "cake",
                "dancing",
                "portrait",
                "group",
                "romantic",
                "love",
                "soft light",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": -6.0,
                "highlights": -14.0,
                "shadows": 22.0,
                "whites": 10.0,
                "clarity": -6.0,
                "vibrance": 8.0,
                "saturation": -4.0,
                "temperature": 4.0,
                "tint": 2.0,
                "hsl": hsl_look([
                    (-2.0, 0.0, 4.0),
                    (0.0, 4.0, 8.0),
                    (0.0, -6.0, 6.0),
                    (4.0, -14.0, 4.0),
                    (0.0, -6.0, 0.0),
                    (0.0, -6.0, 2.0),
                    (0.0, -2.0, 0.0),
                    (0.0, -2.0, 0.0),
                ]),
                "colorGrading": grading(
                    (25.0, 8.0, 0.0),
                    (35.0, 2.0, 0.0),
                    (50.0, 8.0, 0.0),
                    8.0,
                    50.0,
                ),
                "curves": curves(
                    &[(0.0, 12.0), (64.0, 82.0), (160.0, 176.0), (255.0, 250.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -4.0,
                "grainAmount": 2.0,
            }),
            lut: film_lut(LUT_FUJI_400H, 35.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Airy Fuji Pro 400H look with lifted blacks, pastel greens and clean skin. For weddings and bright celebrations.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-golden-hour".to_string(),
            name: "Golden Hour — Warm Glow".to_string(),
            detect_tags: tag_list(&[
                "golden hour",
                "sunset",
                "sunrise",
                "dusk",
                "dawn",
                "sun",
                "sunlight",
                "backlighting",
                "warm colors",
                "beach",
                "field",
                "silhouette",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 6.0,
                "highlights": -18.0,
                "shadows": 14.0,
                "whites": 6.0,
                "blacks": -4.0,
                "clarity": 2.0,
                "dehaze": 4.0,
                "vibrance": 14.0,
                "saturation": 2.0,
                "temperature": 10.0,
                "tint": 3.0,
                "hsl": hsl_look([
                    (-2.0, 8.0, 2.0),
                    (-4.0, 14.0, 6.0),
                    (-4.0, 10.0, 4.0),
                    (6.0, -10.0, 0.0),
                    (0.0, -6.0, 0.0),
                    (0.0, -10.0, 2.0),
                    (0.0, 0.0, 0.0),
                    (0.0, 2.0, 0.0),
                ]),
                "colorGrading": grading(
                    (30.0, 10.0, 0.0),
                    (35.0, 4.0, 0.0),
                    (45.0, 18.0, 0.0),
                    15.0,
                    55.0,
                ),
                "curves": curves(
                    &[(0.0, 4.0), (64.0, 70.0), (160.0, 176.0), (255.0, 252.0)],
                    &[],
                    &[],
                    &[],
                ),
                "glowAmount": 12.0,
                "halationAmount": 4.0,
                "vignetteAmount": -12.0,
                "grainAmount": 3.0,
            }),
            lut: film_lut(LUT_GOLD_200, 45.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Kodak Gold glow with amber highlights and soft halation. For sunset, sunrise and backlit portraits.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-landscape-vivid".to_string(),
            name: "Landscape — Vivid Nature".to_string(),
            detect_tags: tag_list(&[
                "landscape",
                "mountain",
                "mountains",
                "valley",
                "canyon",
                "forest",
                "lake",
                "river",
                "waterfall",
                "sky",
                "clouds",
                "field",
                "meadow",
                "coast",
                "beach",
                "nature",
                "reflection",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 10.0,
                "highlights": -20.0,
                "shadows": 16.0,
                "whites": 6.0,
                "blacks": -8.0,
                "clarity": 10.0,
                "dehaze": 10.0,
                "vibrance": 18.0,
                "saturation": 4.0,
                "sharpness": 10.0,
                "hsl": hsl_look([
                    (0.0, 4.0, 0.0),
                    (0.0, 2.0, 2.0),
                    (-2.0, 8.0, 4.0),
                    (-4.0, 14.0, 6.0),
                    (-6.0, 10.0, 0.0),
                    (-4.0, 14.0, -4.0),
                    (0.0, 4.0, 0.0),
                    (0.0, 0.0, 0.0),
                ]),
                "colorGrading": grading(
                    (210.0, 8.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (45.0, 6.0, 0.0),
                    0.0,
                    50.0,
                ),
                "curves": curves(
                    &[(0.0, 0.0), (40.0, 34.0), (128.0, 132.0), (208.0, 218.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -10.0,
            }),
            lut: film_lut(LUT_EKTAR_100, 35.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Deep greens, rich blues and crisp Kodak Ektar colour with recovered highlights. For landscapes and nature.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-night-neon".to_string(),
            name: "Night — Neon & Moody".to_string(),
            detect_tags: tag_list(&[
                "night",
                "night sky",
                "city",
                "cityscape",
                "skyline",
                "urban",
                "street",
                "neon",
                "long exposure",
                "light painting",
                "moon",
                "stars",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 14.0,
                "highlights": -20.0,
                "shadows": 8.0,
                "whites": 2.0,
                "blacks": -16.0,
                "clarity": 8.0,
                "dehaze": 8.0,
                "vibrance": 16.0,
                "saturation": -2.0,
                "temperature": -6.0,
                "tint": 6.0,
                "hsl": hsl_look([
                    (0.0, 10.0, 0.0),
                    (-2.0, -6.0, 0.0),
                    (0.0, -16.0, -4.0),
                    (0.0, -20.0, -6.0),
                    (-8.0, 16.0, 0.0),
                    (-10.0, 20.0, -8.0),
                    (0.0, 20.0, 0.0),
                    (0.0, 24.0, 0.0),
                ]),
                "colorGrading": grading(
                    (220.0, 24.0, 0.0),
                    (270.0, 6.0, 0.0),
                    (300.0, 18.0, 0.0),
                    0.0,
                    55.0,
                ),
                "curves": curves(
                    &[(0.0, 0.0), (32.0, 22.0), (128.0, 134.0), (208.0, 220.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[(0.0, 10.0), (128.0, 130.0), (255.0, 255.0)],
                ),
                "glowAmount": 8.0,
                "halationAmount": 8.0,
                "vignetteAmount": -20.0,
                "grainAmount": 8.0,
            }),
            lut: film_lut(LUT_VISION_500T, 50.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Moody night-city look with teal shadows, magenta neon and halation around bright lights.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-cinematic".to_string(),
            name: "Cinematic — Teal & Orange".to_string(),
            detect_tags: tag_list(&[
                "city",
                "cityscape",
                "skyline",
                "urban",
                "street",
                "night",
                "car",
                "motorcycle",
                "architecture",
                "neon",
                "reflection",
                "long exposure",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 12.0,
                "highlights": -20.0,
                "shadows": 6.0,
                "whites": 2.0,
                "blacks": -10.0,
                "clarity": 6.0,
                "dehaze": 6.0,
                "vibrance": 10.0,
                "saturation": -4.0,
                "hsl": hsl_look([
                    (0.0, 8.0, 2.0),
                    (0.0, 10.0, 4.0),
                    (0.0, -10.0, 0.0),
                    (0.0, -20.0, -4.0),
                    (-8.0, 12.0, 0.0),
                    (-10.0, 16.0, -6.0),
                    (0.0, 6.0, 0.0),
                    (0.0, 6.0, 0.0),
                ]),
                "colorGrading": grading(
                    (205.0, 22.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (35.0, 14.0, 0.0),
                    0.0,
                    55.0,
                ),
                "curves": curves(
                    &[(0.0, 0.0), (32.0, 26.0), (128.0, 134.0), (208.0, 220.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -18.0,
                "grainAmount": 4.0,
            }),
            lut: film_lut(LUT_VISION_250D, 45.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Classic teal-and-orange cinema grade with warm skin and cool shadows. For urban, night and car photography.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-sports-crisp".to_string(),
            name: "Sports — Crisp Action".to_string(),
            detect_tags: tag_list(&[
                "sports",
                "running",
                "jogging",
                "cycling",
                "swimming",
                "surfing",
                "skiing",
                "snowboarding",
                "climbing",
                "skating",
                "stadium",
                "arena",
                "motion blur",
                "activity",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 12.0,
                "highlights": -18.0,
                "shadows": 12.0,
                "whites": 4.0,
                "blacks": -8.0,
                "clarity": 12.0,
                "structure": 12.0,
                "dehaze": 6.0,
                "vibrance": 10.0,
                "sharpness": 14.0,
                "hsl": hsl_look([
                    (0.0, 6.0, 0.0),
                    (0.0, 4.0, 0.0),
                    (0.0, 4.0, 0.0),
                    (0.0, 4.0, 0.0),
                    (0.0, 4.0, 0.0),
                    (0.0, 8.0, 0.0),
                    (0.0, 4.0, 0.0),
                    (0.0, 4.0, 0.0),
                ]),
                "curves": curves(
                    &[(0.0, 0.0), (40.0, 34.0), (128.0, 134.0), (208.0, 216.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -6.0,
            }),
            lut: film_lut(LUT_EKTAR_100, 25.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Clean, crisp action look with strong micro-contrast and colour that stays natural. For field, track and arena sports.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-wildlife-detail".to_string(),
            name: "Wildlife — Detail & Color".to_string(),
            detect_tags: tag_list(&[
                "wildlife",
                "animal",
                "bird",
                "eagle",
                "owl",
                "lion",
                "tiger",
                "bear",
                "deer",
                "fox",
                "horse",
                "close-up",
                "telephoto",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 8.0,
                "highlights": -22.0,
                "shadows": 14.0,
                "whites": 4.0,
                "blacks": -6.0,
                "clarity": 12.0,
                "structure": 14.0,
                "dehaze": 6.0,
                "vibrance": 12.0,
                "saturation": 2.0,
                "sharpness": 16.0,
                "hsl": hsl_look([
                    (0.0, 4.0, 0.0),
                    (0.0, 6.0, 2.0),
                    (0.0, 4.0, 0.0),
                    (-2.0, 8.0, 0.0),
                    (0.0, 6.0, 0.0),
                    (0.0, 6.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (0.0, 0.0, 0.0),
                ]),
                "curves": curves(
                    &[(0.0, 0.0), (36.0, 32.0), (128.0, 132.0), (208.0, 218.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -8.0,
            }),
            lut: film_lut(LUT_EKTAR_100, 20.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Feather and fur detail with recovered highlights and natural colour. For birds and wildlife.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-street-mono".to_string(),
            name: "Street — High-Contrast B&W".to_string(),
            detect_tags: tag_list(&[
                "street",
                "urban",
                "city",
                "architecture",
                "alley",
                "sidewalk",
                "monochrome",
                "black and white",
                "silhouette",
                "low-key",
                "candid",
                "person",
            ]),
            subject: None,
            adjustments: json!({
                "saturation": -100.0,
                "contrast": 22.0,
                "highlights": -24.0,
                "shadows": 4.0,
                "whites": 10.0,
                "blacks": -20.0,
                "clarity": 14.0,
                "structure": 10.0,
                "curves": curves(
                    &[(0.0, 0.0), (32.0, 24.0), (128.0, 140.0), (224.0, 234.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -18.0,
                "grainAmount": 12.0,
            }),
            lut: None,
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Punchy street black and white with deep blacks, bright highlights and visible grain.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-food-warm".to_string(),
            name: "Food — Warm & Appetizing".to_string(),
            detect_tags: tag_list(&[
                "food",
                "meal",
                "dish",
                "pizza",
                "pasta",
                "sushi",
                "burger",
                "cake",
                "coffee",
                "drink",
                "wine",
                "still life",
                "close-up",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 6.0,
                "highlights": -14.0,
                "shadows": 10.0,
                "whites": 4.0,
                "blacks": -4.0,
                "clarity": 8.0,
                "structure": 4.0,
                "vibrance": 12.0,
                "saturation": 2.0,
                "temperature": 6.0,
                "tint": 2.0,
                "hsl": hsl_look([
                    (0.0, 8.0, 0.0),
                    (2.0, 10.0, 4.0),
                    (0.0, 6.0, 4.0),
                    (-2.0, 4.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (0.0, -8.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (0.0, 0.0, 0.0),
                ]),
                "colorGrading": grading(
                    (25.0, 8.0, 0.0),
                    (35.0, 4.0, 0.0),
                    (45.0, 8.0, 0.0),
                    8.0,
                    50.0,
                ),
                "curves": curves(
                    &[(0.0, 4.0), (64.0, 72.0), (160.0, 172.0), (255.0, 250.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -10.0,
                "grainAmount": 2.0,
            }),
            lut: film_lut(LUT_GOLD_200, 35.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Warm, appetising Kodak Gold look with richer reds and oranges and a soft vignette.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-concert-color".to_string(),
            name: "Concert — Clean Color".to_string(),
            detect_tags: tag_list(&[
                "concert",
                "live music",
                "stage",
                "stage lighting",
                "stage lights",
                "spotlight",
                "musician",
                "band",
                "singer",
                "vocalist",
                "guitarist",
                "drummer",
                "performer",
                "audience",
                "club concert",
                "arena concert",
                "festival",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 7.0,
                "highlights": -16.0,
                "shadows": 12.0,
                "whites": 4.0,
                "blacks": -7.0,
                "clarity": 5.0,
                "structure": 3.0,
                "dehaze": 3.0,
                "vibrance": 12.0,
                "temperature": 1.0,
                "tint": 1.0,
                "hsl": hsl_look([
                    (2.0, 6.0, 2.0),
                    (3.0, 8.0, 4.0),
                    (0.0, -4.0, 2.0),
                    (0.0, -10.0, -2.0),
                    (0.0, -4.0, 0.0),
                    (0.0, 2.0, -2.0),
                    (0.0, 5.0, 0.0),
                    (0.0, 7.0, 0.0),
                ]),
                "colorGrading": grading(
                    (205.0, 10.0, 0.0),
                    (20.0, 3.0, 0.0),
                    (40.0, 8.0, 0.0),
                    -4.0,
                    45.0,
                ),
                "curves": curves(
                    &[(0.0, 2.0), (48.0, 50.0), (128.0, 132.0), (208.0, 216.0), (255.0, 253.0)],
                    &[],
                    &[],
                    &[],
                ),
                "glowAmount": 3.0,
                "halationAmount": 3.0,
                "vignetteAmount": -11.0,
                "vignetteFeather": 55.0,
                "grainAmount": 3.0,
                "lumaNoiseReduction": 8.0,
                "colorNoiseReduction": 14.0,
            }),
            lut: film_lut(LUT_VISION_250D, 28.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "A clean colour treatment for concerts where the dark/punchy look would flatten faces or lose the stage palette. Keeps skin natural while taming high-ISO noise.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-portrait-cinematic".to_string(),
            name: "Portrait — Cinematic Color".to_string(),
            detect_tags: tag_list(&[
                "portrait",
                "person",
                "people",
                "face",
                "woman",
                "man",
                "couple",
                "candid",
                "cinematic",
                "moody",
                "low-key",
                "natural light",
                "soft light",
                "backlighting",
                "night",
                "neon",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 8.0,
                "highlights": -20.0,
                "shadows": 12.0,
                "whites": 2.0,
                "blacks": -6.0,
                "clarity": -2.0,
                "structure": -2.0,
                "vibrance": 8.0,
                "saturation": -2.0,
                "temperature": 3.0,
                "tint": 1.0,
                "hsl": hsl_look([
                    (2.0, 4.0, 3.0),
                    (4.0, 7.0, 7.0),
                    (0.0, -5.0, 3.0),
                    (0.0, -8.0, 0.0),
                    (0.0, -4.0, 0.0),
                    (0.0, 2.0, -2.0),
                    (0.0, 2.0, 0.0),
                    (0.0, 2.0, 0.0),
                ]),
                "colorGrading": grading(
                    (215.0, 10.0, 0.0),
                    (25.0, 3.0, 0.0),
                    (42.0, 8.0, 0.0),
                    0.0,
                    50.0,
                ),
                "curves": curves(
                    &[(0.0, 3.0), (52.0, 54.0), (132.0, 136.0), (210.0, 214.0), (255.0, 253.0)],
                    &[],
                    &[],
                    &[],
                ),
                "glowAmount": 4.0,
                "halationAmount": 2.0,
                "vignetteAmount": -13.0,
                "grainAmount": 3.0,
                "lumaNoiseReduction": 10.0,
                "colorNoiseReduction": 16.0,
            }),
            lut: film_lut(LUT_VISION_250D, 24.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Teal shadows, warm skin and a gentle film curve: a portrait look with colour and depth instead of a black-and-white treatment.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-night-portrait".to_string(),
            name: "Night — Neon Portrait".to_string(),
            detect_tags: tag_list(&[
                "night",
                "neon",
                "portrait",
                "person",
                "people",
                "face",
                "couple",
                "candid",
                "low-key",
                "city",
                "street",
                "club concert",
                "stage lighting",
                "singer",
                "musician",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 10.0,
                "highlights": -22.0,
                "shadows": 7.0,
                "whites": 3.0,
                "blacks": -9.0,
                "clarity": 5.0,
                "dehaze": 4.0,
                "vibrance": 14.0,
                "saturation": -2.0,
                "temperature": -2.0,
                "tint": 3.0,
                "hsl": hsl_look([
                    (2.0, 6.0, 2.0),
                    (4.0, 6.0, 5.0),
                    (0.0, -6.0, 0.0),
                    (0.0, -10.0, -2.0),
                    (-4.0, 8.0, 0.0),
                    (-6.0, 12.0, -2.0),
                    (0.0, 10.0, 0.0),
                    (0.0, 12.0, 0.0),
                ]),
                "colorGrading": grading(
                    (225.0, 16.0, 0.0),
                    (275.0, 4.0, 0.0),
                    (315.0, 10.0, 0.0),
                    0.0,
                    50.0,
                ),
                "curves": curves(
                    &[(0.0, 1.0), (40.0, 40.0), (128.0, 132.0), (216.0, 224.0), (255.0, 255.0)],
                    &[],
                    &[],
                    &[(0.0, 8.0), (128.0, 128.0), (255.0, 255.0)],
                ),
                "glowAmount": 6.0,
                "halationAmount": 4.0,
                "vignetteAmount": -17.0,
                "grainAmount": 4.0,
                "lumaNoiseReduction": 14.0,
                "colorNoiseReduction": 22.0,
            }),
            lut: film_lut(LUT_VISION_500T, 30.0),
            intensity: 100.0,
            built_in: true,
            description: Some(
                "A colour night portrait: cool ambient shadows, warm neon accents and enough noise reduction to keep faces clean without turning the scene into black and white.".to_string(),
            ),
        },
        StyleProfile {
            id: "builtin-documentary-natural".to_string(),
            name: "Documentary — Natural Color".to_string(),
            detect_tags: tag_list(&[
                "street",
                "candid",
                "event",
                "people",
                "person",
                "crowd",
                "city",
                "urban",
                "market",
                "travel",
                "reportage",
                "documentary",
                "celebration",
                "natural light",
                "daylight",
            ]),
            subject: None,
            adjustments: json!({
                "contrast": 4.0,
                "highlights": -9.0,
                "shadows": 9.0,
                "whites": 2.0,
                "blacks": -3.0,
                "clarity": 3.0,
                "structure": 2.0,
                "vibrance": 8.0,
                "temperature": 1.0,
                "hsl": hsl_look([
                    (1.0, 4.0, 2.0),
                    (2.0, 4.0, 4.0),
                    (0.0, -2.0, 2.0),
                    (0.0, -4.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (0.0, 2.0, 0.0),
                    (0.0, 0.0, 0.0),
                    (0.0, 0.0, 0.0),
                ]),
                "colorGrading": grading(
                    (210.0, 4.0, 0.0),
                    (30.0, 2.0, 0.0),
                    (45.0, 4.0, 0.0),
                    4.0,
                    55.0,
                ),
                "curves": curves(
                    &[(0.0, 2.0), (64.0, 68.0), (160.0, 166.0), (255.0, 252.0)],
                    &[],
                    &[],
                    &[],
                ),
                "vignetteAmount": -6.0,
                "grainAmount": 2.0,
            }),
            lut: None,
            intensity: 100.0,
            built_in: true,
            description: Some(
                "Natural colour with a gentle film curve for candid people, markets, travel and documentary work. Subtle enough to preserve what actually happened.".to_string(),
            ),
        },
    ]
}

fn profiles_path(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("style_profiles");

    if !dir.exists() {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    }

    Ok(dir.join("style_profiles.json"))
}

fn load_user_style_profiles(app_handle: &AppHandle) -> Vec<StyleProfile> {
    let Ok(path) = profiles_path(app_handle) else {
        return Vec::new();
    };
    let Ok(content) = fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<StyleProfile>>(&content).unwrap_or_default()
}

fn save_user_style_profiles(
    profiles: &[StyleProfile],
    app_handle: &AppHandle,
) -> Result<(), String> {
    let path = profiles_path(app_handle)?;
    let json_string = serde_json::to_string_pretty(profiles).map_err(|e| e.to_string())?;
    fs::write(path, json_string).map_err(|e| e.to_string())
}

/// Fills in the on-disk path of every bundled film LUT a built-in profile
/// references. Paths depend on the installation directory, so they cannot be
/// hard-coded; if the resource is missing (e.g. a stripped build) the path is
/// left empty and the look is applied without the LUT instead of breaking.
pub(crate) fn resolve_builtin_lut_paths(app_handle: &AppHandle, profiles: &mut [StyleProfile]) {
    let Some(dir) = crate::adjustments::lut_processing::film_luts_dir(app_handle) else {
        log::warn!(
            "Built-in film LUT directory is unavailable; style profiles will run without LUTs"
        );
        return;
    };
    let entries =
        crate::adjustments::lut_processing::list_luts_in_dir(&dir, true).unwrap_or_default();

    for profile in profiles {
        let Some(lut) = profile.lut.as_mut() else {
            continue;
        };
        if !lut.path.is_empty() {
            continue;
        }
        match entries.iter().find(|entry| entry.name == lut.name) {
            Some(entry) => lut.path = entry.path.clone(),
            None => log::warn!(
                "Built-in LUT '{}' for style profile '{}' was not found",
                lut.name,
                profile.id
            ),
        }
    }
}

fn all_style_profiles(app_handle: &AppHandle) -> Vec<StyleProfile> {
    let mut profiles = builtin_style_profiles();
    resolve_builtin_lut_paths(app_handle, &mut profiles);

    let mut user = load_user_style_profiles(app_handle);
    // Saved prompt looks keep the bundled LUT *name*; refresh the path so a
    // profile still works when the app data is moved between machines.
    for profile in &mut user {
        if let Some(lut) = profile.lut.as_mut()
            && lut.is_built_in
        {
            lut.path.clear();
        }
    }
    resolve_builtin_lut_paths(app_handle, &mut user);

    profiles.extend(user);
    if let Ok(session) = session_variants().lock() {
        profiles.extend(session.values().cloned());
    }
    profiles
}

// ---------------------------------------------------------------------------
// Applying a profile
// ---------------------------------------------------------------------------

/// Recursively scales the numeric leaves of an adjustments object by `fraction`
/// (0..1), leaving geometry, booleans and tuning keys untouched.
fn scale_look_adjustments(adjustments: &mut Value, fraction: f64) {
    let Some(obj) = adjustments.as_object_mut() else {
        return;
    };

    let keys: Vec<String> = obj.keys().cloned().collect();
    for key in keys {
        if SCALAR_LOOK_KEYS.contains(&key.as_str()) {
            if let Some(num) = obj.get(&key).and_then(Value::as_f64) {
                obj.insert(key, json!((num * fraction * 100.0).round() / 100.0));
            }
        } else if NESTED_LOOK_GROUPS.contains(&key.as_str()) {
            if let Some(group) = obj.get_mut(&key) {
                scale_nested_numbers(group, fraction);
            }
        } else if CURVE_GROUPS.contains(&key.as_str()) {
            if let Some(group) = obj.get_mut(&key) {
                scale_curves(group, fraction);
            }
        }
    }
}

fn scale_nested_numbers(group: &mut Value, fraction: f64) {
    let Some(map) = group.as_object_mut() else {
        return;
    };
    for (leaf_key, leaf) in map.iter_mut() {
        if let Some(inner) = leaf.as_object_mut() {
            for (k, v) in inner.iter_mut() {
                if NESTED_UNSCALED_LEAVES.contains(&k.as_str()) {
                    continue;
                }
                if let Some(num) = v.as_f64() {
                    *v = json!((num * fraction * 100.0).round() / 100.0);
                }
            }
        } else if !NESTED_UNSCALED_LEAVES.contains(&leaf_key.as_str()) {
            if let Some(num) = leaf.as_f64() {
                *leaf = json!((num * fraction * 100.0).round() / 100.0);
            }
        }
    }
}

fn scale_curves(group: &mut Value, fraction: f64) {
    let Some(map) = group.as_object_mut() else {
        return;
    };
    for channel in CURVE_CHANNELS {
        let Some(points) = map.get_mut(*channel).and_then(Value::as_array_mut) else {
            continue;
        };
        for point in points.iter_mut() {
            if let Some(p) = point.as_object_mut() {
                if let (Some(x), Some(y)) = (
                    p.get("x").and_then(Value::as_f64),
                    p.get("y").and_then(Value::as_f64),
                ) {
                    // Blend the curve toward the identity line y = x.
                    let new_y = x + (y - x) * fraction;
                    p.insert("y".to_string(), json!((new_y * 100.0).round() / 100.0));
                }
            }
        }
    }
}

/// Upper/lower bounds for the look scalars. This is a safety net for learned
/// and user-authored profiles: a bad value (a former built-in had `exposure:
/// 6.0`, i.e. +6 EV) must never blow up an otherwise good photo.
const SCALAR_LOOK_RANGES: &[(&str, f64, f64)] = &[
    ("exposure", -2.0, 2.0),
    // The Brightness slider is a -5..+5 stop control; the other tonal tools
    // use -100..100. Letting a profile carry -7 here blacks out the render.
    ("brightness", -5.0, 5.0),
    ("contrast", -100.0, 100.0),
    ("highlights", -100.0, 100.0),
    ("shadows", -100.0, 100.0),
    ("whites", -100.0, 100.0),
    ("blacks", -100.0, 100.0),
    ("clarity", -100.0, 100.0),
    ("structure", -100.0, 100.0),
    ("dehaze", -100.0, 100.0),
    ("vibrance", -100.0, 100.0),
    ("saturation", -100.0, 100.0),
    ("sharpness", 0.0, 150.0),
    ("grainAmount", 0.0, 100.0),
    ("vignetteAmount", -100.0, 100.0),
    ("temperature", -100.0, 100.0),
    ("tint", -100.0, 100.0),
    ("hue", -180.0, 180.0),
    ("glowAmount", 0.0, 100.0),
    ("halationAmount", 0.0, 100.0),
    ("flareAmount", 0.0, 100.0),
    ("colorNoiseReduction", 0.0, 100.0),
    ("lumaNoiseReduction", 0.0, 100.0),
];

fn clamp_number(value: &mut Value, min: f64, max: f64) {
    if let Some(number) = value.as_f64() {
        *value = json!(number.clamp(min, max));
    }
}

/// Clamps every look value to the range the editor UI allows.
fn clamp_look_adjustments(adjustments: &mut Value) {
    let Some(obj) = adjustments.as_object_mut() else {
        return;
    };

    for (key, min, max) in SCALAR_LOOK_RANGES {
        if let Some(value) = obj.get_mut(*key) {
            clamp_number(value, *min, *max);
        }
    }

    if let Some(hsl) = obj.get_mut("hsl").and_then(Value::as_object_mut) {
        for leaf in hsl.values_mut() {
            if let Some(leaf_obj) = leaf.as_object_mut() {
                for value in leaf_obj.values_mut() {
                    clamp_number(value, -100.0, 100.0);
                }
            }
        }
    }

    if let Some(grading) = obj.get_mut("colorGrading").and_then(Value::as_object_mut) {
        for (key, value) in grading.iter_mut() {
            match key.as_str() {
                "balance" => clamp_number(value, -100.0, 100.0),
                "blending" => clamp_number(value, 0.0, 100.0),
                _ => {
                    if let Some(leaf_obj) = value.as_object_mut() {
                        for (leaf_key, leaf) in leaf_obj.iter_mut() {
                            match leaf_key.as_str() {
                                // Hue is an angle; wrap rather than clamp so a
                                // slightly out-of-range learned value still works.
                                "hue" => {
                                    if let Some(number) = leaf.as_f64() {
                                        *leaf = json!(number.rem_euclid(360.0));
                                    }
                                }
                                "saturation" => clamp_number(leaf, 0.0, 100.0),
                                _ => clamp_number(leaf, -100.0, 100.0),
                            }
                        }
                    }
                }
            }
        }
    }

    for curve_key in CURVE_GROUPS {
        let Some(group) = obj.get_mut(*curve_key).and_then(Value::as_object_mut) else {
            continue;
        };
        for channel in CURVE_CHANNELS {
            let Some(points) = group.get_mut(*channel).and_then(Value::as_array_mut) else {
                continue;
            };
            for point in points.iter_mut() {
                if let Some(point_obj) = point.as_object_mut() {
                    if let Some(x) = point_obj.get_mut("x") {
                        clamp_number(x, 0.0, 255.0);
                    }
                    if let Some(y) = point_obj.get_mut("y") {
                        clamp_number(y, 0.0, 255.0);
                    }
                }
            }
        }
    }
}

/// Force-enables the editor tools a look relies on. A sidecar can carry
/// `activeTools: { "curves": false, ... }` from earlier edits; without this a
/// perfectly good style would be written but silently ignored by the renderer.
fn enable_tools_for_adjustments(adjustments: &mut Value) {
    let Some(obj) = adjustments.as_object_mut() else {
        return;
    };

    const BASIC_KEYS: &[&str] = &[
        "exposure",
        "brightness",
        "contrast",
        "highlights",
        "shadows",
        "whites",
        "blacks",
        "temperature",
        "tint",
    ];

    let mut tools: Vec<&str> = Vec::new();
    if BASIC_KEYS.iter().any(|key| obj.contains_key(*key)) {
        tools.push("basic");
        tools.push("whiteBalance");
    }
    if obj.contains_key("vibrance") || obj.contains_key("saturation") {
        tools.push("colorPresence");
    }
    if obj.contains_key("hue") {
        tools.push("hue");
    }
    if obj.contains_key("curves") {
        tools.push("curves");
    }
    if obj.contains_key("hsl") {
        tools.push("colorMixer");
    }
    if obj.contains_key("colorGrading") {
        tools.push("colorGrading");
    }
    if obj.contains_key("clarity") || obj.contains_key("structure") || obj.contains_key("dehaze") {
        tools.push("presence");
    }
    if obj.contains_key("sharpness") {
        tools.push("sharpening");
    }
    if obj.contains_key("grainAmount")
        || obj.contains_key("grainSize")
        || obj.contains_key("grainRoughness")
    {
        tools.push("grain");
    }
    if obj.contains_key("vignetteAmount")
        || obj.contains_key("vignetteFeather")
        || obj.contains_key("vignetteMidpoint")
    {
        tools.push("vignette");
    }
    if obj.contains_key("glowAmount")
        || obj.contains_key("halationAmount")
        || obj.contains_key("flareAmount")
    {
        tools.push("creative");
    }
    if obj.contains_key("lutPath") {
        tools.push("lut");
    }

    let active = obj
        .entry("activeTools".to_string())
        .or_insert_with(|| json!({}));
    if let Some(active_obj) = active.as_object_mut() {
        for tool in tools {
            active_obj.insert(tool.to_string(), json!(true));
        }
    }
}

/// Builds the final adjustments object for applying `profile` at `intensity`
/// (0..100), including any LUT reference.
pub fn profile_to_adjustments(profile: &StyleProfile, intensity: Option<f64>) -> Value {
    let mut adjustments = profile.adjustments.clone();
    if !adjustments.is_object() {
        adjustments = json!({});
    }

    let intensity = intensity.unwrap_or(profile.intensity).clamp(0.0, 100.0);
    let fraction = intensity / 100.0;
    if intensity < 100.0 {
        scale_look_adjustments(&mut adjustments, fraction);
    }

    // Keep the point-curve backup in sync so switching the Curves tool to
    // parametric mode and back does not silently drop the look's tone curve.
    if let Some(curves) = adjustments.get("curves").cloned()
        && let Some(obj) = adjustments.as_object_mut()
    {
        obj.entry("pointCurves".to_string()).or_insert(curves);
    }

    let resolved_lut = profile
        .lut
        .as_ref()
        .filter(|lut| !lut.path.trim().is_empty());
    match resolved_lut {
        Some(lut) => {
            if let Some(obj) = adjustments.as_object_mut() {
                obj.insert("lutPath".to_string(), json!(lut.path));
                obj.insert("lutName".to_string(), json!(lut.name));
                obj.insert("lutIsSceneReferred".to_string(), json!(lut.is_built_in));
                // Intensity also controls the LUT blend, otherwise a 0% look
                // would still be coloured by the film emulation.
                obj.insert(
                    "lutIntensity".to_string(),
                    json!(lut.intensity.clamp(0.0, 100.0) * fraction),
                );
                let active = obj
                    .entry("activeTools".to_string())
                    .or_insert_with(|| json!({}));
                if let Some(active_obj) = active.as_object_mut() {
                    active_obj.insert("lut".to_string(), json!(true));
                }
            }
        }
        None => {
            // A look is a complete treatment: do not silently keep the film
            // emulation from a previously applied look.
            if let Some(obj) = adjustments.as_object_mut() {
                obj.insert("lutPath".to_string(), json!(""));
                obj.insert("lutName".to_string(), json!(""));
                obj.insert("lutIntensity".to_string(), json!(0.0));
            }
        }
    }

    clamp_look_adjustments(&mut adjustments);
    enable_tools_for_adjustments(&mut adjustments);
    adjustments
}

// ---------------------------------------------------------------------------
// Matching content tags to profiles
// ---------------------------------------------------------------------------

fn normalize_tag(tag: &str) -> String {
    tag.trim().to_ascii_lowercase()
}

/// Canonical tag used to mark images as belonging to an artist/subject. This is
/// how a band is propagated across an event: tag the event once, then a learned
/// profile with that subject matches those images automatically.
pub fn artist_tag(artist: &str) -> String {
    let slug = artist
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
        .to_ascii_lowercase();
    format!("user:artist:{}", slug)
}

/// Tags that appear on so many event photos that they say little about *which*
/// look fits. They still count, but at half weight, so specific tags (an
/// instrument, a genre, "mosh pit", "neon", ...) decide between variants.
const GENERIC_TAGS: &[&str] = &[
    "concert",
    "live music",
    "live concert",
    "music",
    "festival",
    "stage",
    "stage lighting",
    "stage lights",
    "spotlight",
    "musician",
    "band",
    "performer",
    "singer",
    "vocalist",
    "audience",
    "crowd",
    "festival crowd",
    "person",
    "people",
    "portrait",
    "night",
    "dark",
    "neon",
    "colorful",
    "event",
    "celebration",
    "party",
    "dancing",
    "activity",
];

fn tag_weight(tag: &str) -> f64 {
    if GENERIC_TAGS.contains(&tag) {
        0.5
    } else {
        1.0
    }
}

/// Weighted fraction of a profile's `detect_tags` present in the image tags
/// (0..1), together with the tags that matched. A profile without `detect_tags`
/// never matches automatically (score 0) and is only used as an explicit
/// fallback.
///
/// Generic event tags (see [`GENERIC_TAGS`]) count half so that, for example, a
/// photo tagged "concert, saxophone, singer" prefers the warm/acoustic look over
/// the metal look instead of tying on "concert" and "singer".
///
/// If the profile has a `subject` and the image carries that artist tag, the
/// match is a hard 1.0 — this is what makes "this is the Iron Maiden event"
/// reliable without any entity-recognition model.
fn match_score(image_tags: &[String], profile: &StyleProfile) -> (f64, Vec<String>) {
    let normalized: Vec<String> = image_tags.iter().map(|t| normalize_tag(t)).collect();

    if let Some(subject) = &profile.subject {
        if !subject.trim().is_empty() {
            let wanted = artist_tag(subject);
            if normalized.iter().any(|t| *t == wanted) {
                return (1.0, vec![wanted]);
            }
        }
    }

    if profile.detect_tags.is_empty() {
        return (0.0, Vec::new());
    }

    let mut matched = Vec::new();
    for detect in &profile.detect_tags {
        let detect_norm = normalize_tag(detect);
        if normalized.iter().any(|t| *t == detect_norm) {
            matched.push(detect.clone());
        }
    }

    if matched.is_empty() {
        return (0.0, Vec::new());
    }

    let specific_total = profile
        .detect_tags
        .iter()
        .filter(|tag| tag_weight(&normalize_tag(tag)) >= 1.0)
        .count();
    let generic_total = profile.detect_tags.len().saturating_sub(specific_total);

    // Bounded denominator: a broad, many-tag profile should not be punished for
    // every tag it declares, while a narrow profile stays easy to match.
    let denom = (specific_total as f64 + generic_total as f64 * 0.5).clamp(1.0, 4.0);
    let matched_weight: f64 = matched
        .iter()
        .map(|tag| tag_weight(&normalize_tag(tag)))
        .sum();
    ((matched_weight / denom).min(1.0), matched)
}

fn tags_for_path(path: &str) -> Vec<String> {
    let (_, sidecar_path) = parse_virtual_path(path);
    sidecar_tags(&crate::metadata::sidecar::load_sidecar(&sidecar_path).meta)
}

/// Keyword name of the artist keywords (`Artist > Name`) that `tag_artist_for_paths` writes
const ARTIST_KEYWORD: &str = "Artist";

/// The flat tags style matching works on: the leaf of every AI and user keyword, and `user:artist:<slug>` for
/// `Artist > Name` keywords (RapidRAW 1.7.2 replaced the flat tag list with hierarchical keywords)
fn sidecar_tags(meta: &crate::metadata::sidecar::Meta) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    for keyword in meta.keywords.iter().chain(&meta.from_ai) {
        let tag = match keyword.as_slice() {
            [parent, name] if parent.eq_ignore_ascii_case(ARTIST_KEYWORD) => artist_tag(name),
            // a 1.18-and-older `user:artist:<slug>` tag, migrated by RapidRAW to the keyword `artist:<slug>`
            [old] if normalize_tag(old).starts_with("artist:") => {
                format!("user:{}", normalize_tag(old))
            }
            [.., leaf] => normalize_tag(leaf),
            [] => continue,
        };
        if !tags.contains(&tag) {
            tags.push(tag);
        }
    }
    tags
}

fn best_profile_for_tags<'a>(
    image_tags: &[String],
    profiles: &'a [StyleProfile],
    min_score: f64,
) -> Option<(f64, Vec<String>, &'a StyleProfile)> {
    let mut best: Option<(f64, Vec<String>, &StyleProfile)> = None;
    for profile in profiles {
        let (score, matched) = match_score(image_tags, profile);
        if score < min_score || score <= 0.0 {
            continue;
        }
        let better = match &best {
            None => true,
            Some((best_score, best_matched, best_profile)) => {
                if (score - *best_score).abs() < 1e-9 {
                    // On a tie, prefer user profiles over built-ins and, within
                    // the same kind, the profile with more matched tags.
                    (!profile.built_in && best_profile.built_in)
                        || (profile.built_in == best_profile.built_in
                            && matched.len() > best_matched.len())
                } else {
                    score > *best_score
                }
            }
        };
        if better {
            best = Some((score, matched, profile));
        }
    }
    best
}

// ---------------------------------------------------------------------------
// Scene analysis and ranked suggestions
// ---------------------------------------------------------------------------

const PERSON_TAGS: &[&str] = &[
    "person",
    "people",
    "man",
    "woman",
    "child",
    "baby",
    "boy",
    "girl",
    "teenager",
    "adult",
    "senior",
    "family",
    "couple",
    "portrait",
    "self-portrait",
    "face",
    "smile",
    "candid",
    "crowd",
    "group",
    "audience",
];

const PERFORMER_TAGS: &[&str] = &[
    "musician",
    "band",
    "guitarist",
    "bassist",
    "singer",
    "vocalist",
    "drummer",
    "performer",
    "dj",
];

/// Which scene(s) a CLIP tag supports. A tag may support more than one (a
/// festival is also a concert; a candid street photo is also people).
fn tag_scenes(tag: &str) -> &'static [&'static str] {
    match tag {
        "concert" | "live music" | "live concert" | "stage" | "stage lighting" | "stage lights"
        | "spotlight" | "gig" | "encore" | "mosh pit" | "headbanging" | "crowd surfing"
        | "laser lights" | "smoke machine" | "pyrotechnics" | "light show" | "arena concert"
        | "club concert" | "stadium concert" | "musician" | "band" | "rock band" | "guitarist"
        | "bassist" | "singer" | "vocalist" | "drummer" | "performer" | "dj" | "turntable"
        | "saxophone" | "trumpet" | "microphone stand" | "soundboard" | "mixing console"
        | "backstage" | "rehearsal" => &["concert"],
        "festival" | "festival crowd" | "open air concert" | "confetti" => &["festival", "concert"],
        "wedding" | "bride" | "groom" | "bridesmaid" | "bouquet" | "ceremony" | "reception" => {
            &["wedding", "portrait"]
        }
        "portrait" | "self-portrait" | "face" | "candid" | "smile" | "person" | "people"
        | "man" | "woman" | "child" | "baby" | "boy" | "girl" | "family" | "couple" | "group"
        | "model" => &["portrait"],
        "landscape" | "nature" | "mountain" | "mountains" | "hill" | "valley" | "canyon"
        | "desert" | "forest" | "woods" | "jungle" | "tree" | "trees" | "field" | "meadow"
        | "beach" | "coast" | "shore" | "ocean" | "sea" | "river" | "lake" | "waterfall"
        | "island" | "glacier" | "iceberg" | "snow" | "sky" | "clouds" | "sunset" | "sunrise"
        | "dawn" | "dusk" | "twilight" | "golden hour" | "aerial view" | "drone shot" => {
            &["landscape"]
        }
        "street" | "urban" | "city" | "cityscape" | "skyline" | "downtown" | "alley"
        | "sidewalk" | "road" | "architecture" | "building" | "skyscraper" | "market"
        | "street art" | "graffiti" | "train station" | "subway" => &["street"],
        "night" | "night sky" | "neon" | "low-key" | "blue hour" => &["night", "concert"],
        "food" | "meal" | "dish" | "plate" | "drink" | "coffee" | "restaurant" | "still life" => {
            &["food"]
        }
        "sports" | "running" | "jogging" | "cycling" | "swimming" | "skiing" | "snowboarding"
        | "skating" | "soccer" | "football" | "basketball" | "action" => &["sports"],
        "wildlife" | "animal" | "bird" | "dog" | "cat" | "horse" | "deer" | "fox" | "lion"
        | "tiger" | "bear" | "eagle" | "owl" => &["wildlife"],
        "event" | "celebration" | "party" | "birthday" | "parade" | "protest" | "meeting"
        | "conference" => &["event"],
        _ => &[],
    }
}

fn is_person_tag(tag: &str) -> bool {
    PERSON_TAGS.contains(&tag)
}

fn is_performer_tag(tag: &str) -> bool {
    PERFORMER_TAGS.contains(&tag)
}

/// Use the content tags first; only when they do not describe a scene, fall
/// back to measurable light/ISO/colour hints. This keeps a tagged concert or
/// portrait reliable while still giving an untagged folder a sensible start.
pub(crate) fn analyze_scene(
    tags: &[String],
    stats: Option<&PhotoStats>,
    exif: &Option<HashMap<String, String>>,
) -> SceneAnalysis {
    let normalized: HashSet<String> = tags.iter().map(|tag| normalize_tag(tag)).collect();
    let has_performer = normalized.iter().any(|tag| is_performer_tag(tag));
    let has_person = has_performer || normalized.iter().any(|tag| is_person_tag(tag));

    let mut scores: HashMap<&'static str, f64> = HashMap::new();
    for tag in &normalized {
        for scene in tag_scenes(tag) {
            *scores.entry(scene).or_insert(0.0) += tag_weight(tag);
        }
    }

    let mut ranked: Vec<(&'static str, f64)> = scores.into_iter().collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let (mut scene, mut confidence) = ranked
        .first()
        .map(|(scene, score)| (*scene, (*score / 2.0).min(1.0)))
        .unwrap_or(("general", 0.0));

    let mut reasons = Vec::new();
    if let Some(stats) = stats {
        if let Some(iso) = stats.iso {
            if iso >= 800 {
                reasons.push(format!("ISO {iso}"));
            }
        }
        if stats.luma_median < 0.22 {
            reasons.push("low-key exposure".to_string());
        } else if stats.luma_median > 0.62 {
            reasons.push("bright exposure".to_string());
        }
        if stats.highlight_clip > 0.02 {
            reasons.push("bright highlights".to_string());
        }
        if stats.colorfulness > 0.45 {
            reasons.push("colourful scene".to_string());
        }
    }
    if has_person {
        reasons.push("person/people detected".to_string());
    }
    if has_performer {
        reasons.push("performer detected".to_string());
    }

    if confidence < 0.3 {
        let fallback = stats.and_then(|stats| {
            let iso = stats.iso.unwrap_or(0);
            if iso >= 1600 && stats.luma_median < 0.28 && stats.colorfulness > 0.28 {
                Some("concert")
            } else if iso >= 800 && stats.luma_median < 0.32 {
                Some("night")
            } else if stats.colorfulness > 0.55 && stats.luma_median > 0.40 {
                Some("landscape")
            } else if has_person {
                Some("portrait")
            } else {
                None
            }
        });
        if let Some(fallback) = fallback {
            scene = fallback;
            confidence = 0.35;
            reasons.push("inferred from exposure, ISO and colour".to_string());
        }
    }

    let scene_tags: Vec<String> = normalized
        .iter()
        .filter(|tag| tag_scenes(tag).contains(&scene))
        .take(4)
        .cloned()
        .collect();
    if !scene_tags.is_empty() {
        reasons.insert(0, format!("tags: {}", scene_tags.join(", ")));
    }
    let focal = exif
        .as_ref()
        .and_then(|map| map.get("FocalLength"))
        .and_then(|value| value.split_whitespace().next())
        .and_then(|value| value.parse::<f64>().ok());
    if has_person
        && focal.is_some_and(|mm| (50.0..=135.0).contains(&mm))
        && !reasons.iter().any(|reason| reason.starts_with("tags:"))
    {
        reasons.push(format!(
            "portrait focal length {} mm",
            focal.unwrap_or_default() as i32
        ));
    }

    let subject = if has_performer {
        "performer"
    } else if normalized.iter().any(|tag| {
        matches!(
            tag.as_str(),
            "crowd" | "group" | "audience" | "festival crowd"
        )
    }) {
        "group"
    } else if has_person {
        "person"
    } else if scene == "wildlife" {
        "wildlife"
    } else {
        "scene"
    };

    SceneAnalysis {
        scene: scene.to_string(),
        subject: subject.to_string(),
        has_person,
        confidence: confidence.min(1.0),
        reasons,
    }
}

fn style_family(profile: &StyleProfile) -> &'static str {
    let id = profile.id.as_str();
    if id.starts_with("session-") {
        return "session";
    }
    if id.contains("concert-color") {
        "concert-color"
    } else if id.contains("concert") {
        "concert"
    } else if id.contains("festival") {
        "festival"
    } else if id.contains("night-portrait") {
        "night-portrait"
    } else if id.contains("night") {
        "night"
    } else if id.contains("portrait-cinematic") {
        "portrait-cinematic"
    } else if id.contains("portrait") {
        "portrait"
    } else if id.contains("wedding") {
        "wedding"
    } else if id.contains("golden") {
        "golden"
    } else if id.contains("landscape") {
        "landscape"
    } else if id.contains("cinematic") {
        "cinematic"
    } else if id.contains("street") {
        "street"
    } else if id.contains("documentary") {
        "documentary"
    } else if id.contains("food") {
        "food"
    } else if id.contains("sports") {
        "sports"
    } else if id.contains("wildlife") {
        "wildlife"
    } else if profile.built_in {
        "other"
    } else {
        "user"
    }
}

fn profile_is_monochrome(profile: &StyleProfile) -> bool {
    profile
        .adjustments
        .get("saturation")
        .and_then(Value::as_f64)
        .is_some_and(|value| value <= -80.0)
        || profile.name.to_ascii_lowercase().contains("monochrome")
        || profile.name.to_ascii_lowercase().contains("b&w")
        || profile.name.to_ascii_lowercase().contains("black & white")
}

/// Broader grouping used only for diversity: the three concert directions
/// (dark, warm, clean colour) should not fill the whole suggestion list, and
/// neither should two night looks.
fn style_family_group(profile: &StyleProfile) -> &'static str {
    match style_family(profile) {
        "concert" | "concert-color" | "festival" => "concert",
        "night" | "night-portrait" => "night",
        "portrait" | "portrait-cinematic" => "portrait",
        other => other,
    }
}

fn scene_affinity(scene: &str, family: &str, has_person: bool) -> f64 {
    match scene {
        "concert" => match family {
            "concert-color" => 0.38,
            "concert" => 0.34,
            "festival" => 0.14,
            "night-portrait" if has_person => 0.12,
            "cinematic" => 0.08,
            "portrait" if has_person => 0.06,
            "portrait-cinematic" if has_person => 0.05,
            _ => 0.0,
        },
        "festival" => match family {
            "festival" => 0.40,
            "concert-color" => 0.22,
            "concert" => 0.16,
            "documentary" => 0.08,
            "cinematic" => 0.06,
            _ => 0.0,
        },
        "portrait" => match family {
            "portrait" => 0.36,
            "portrait-cinematic" => 0.35,
            "wedding" => 0.16,
            "night-portrait" => 0.14,
            "documentary" => 0.08,
            "cinematic" => 0.08,
            "concert-color" => 0.03,
            _ => 0.0,
        },
        "wedding" => match family {
            "wedding" => 0.40,
            "portrait" => 0.22,
            "portrait-cinematic" => 0.18,
            "golden" => 0.12,
            "cinematic" => 0.08,
            _ => 0.0,
        },
        "landscape" => match family {
            "landscape" => 0.40,
            "golden" => 0.30,
            "cinematic" => 0.10,
            "documentary" => 0.04,
            _ => 0.0,
        },
        "street" => match family {
            "street" => 0.35,
            "documentary" => 0.33,
            "portrait" => 0.12,
            "portrait-cinematic" => 0.10,
            "cinematic" => 0.08,
            "night" => 0.04,
            _ => 0.0,
        },
        "night" => match family {
            "night" => 0.40,
            "night-portrait" if has_person => 0.38,
            "night-portrait" => 0.04,
            "concert" => 0.12,
            "concert-color" => 0.10,
            "cinematic" => 0.08,
            "street" => 0.05,
            _ => 0.0,
        },
        "food" => match family {
            "food" => 0.50,
            "documentary" => 0.06,
            _ => 0.0,
        },
        "sports" => match family {
            "sports" => 0.50,
            "wildlife" => 0.02,
            _ => 0.0,
        },
        "wildlife" => match family {
            "wildlife" => 0.50,
            _ => 0.0,
        },
        "event" => match family {
            "documentary" => 0.30,
            "festival" => 0.20,
            "concert-color" => 0.15,
            "portrait" => 0.08,
            _ => 0.0,
        },
        _ => match family {
            "documentary" => 0.06,
            "portrait" => 0.05,
            "cinematic" => 0.04,
            "landscape" => 0.03,
            "concert-color" => 0.02,
            _ => 0.01,
        },
    }
}

/// Rank several looks for one photo. The first candidate is the recommended
/// one; the rest are deliberately different (colour / film / one monochrome)
/// instead of three near-identical concert variants.
fn recommend_candidates<'a>(
    image_tags: &[String],
    scene: &SceneAnalysis,
    profiles: &'a [StyleProfile],
    limit: usize,
) -> Vec<(f64, Vec<String>, &'a StyleProfile)> {
    let normalized: HashSet<String> = image_tags.iter().map(|tag| normalize_tag(tag)).collect();
    let mono_requested = normalized.iter().any(|tag| {
        matches!(
            tag.as_str(),
            "monochrome" | "black and white" | "b&w" | "noir" | "silhouette"
        )
    });

    let mut ranked: Vec<(f64, f64, Vec<String>, &StyleProfile)> = profiles
        .iter()
        .filter_map(|profile| {
            // Session variations are created only to fill a large request; they
            // must not leak into recommendations for another photo.
            if profile.id.starts_with("session-") {
                return None;
            }
            let (base, matched) = match_score(image_tags, profile);
            if base == 0.0 && profile.detect_tags.is_empty() {
                return None;
            }
            if base == 0.0 && style_family(profile) == "user" {
                return None;
            }
            let mut score =
                base + scene_affinity(&scene.scene, style_family(profile), scene.has_person);
            if profile_is_monochrome(profile) && !mono_requested {
                // Monochrome is a deliberate choice, not the default for every
                // low-key stage photo; keep it as an alternative, not first.
                score -= 0.28;
            }
            (score > 0.01).then_some((score.min(1.0), base, matched, profile))
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
            .then(a.3.built_in.cmp(&b.3.built_in))
    });

    // If the ranking starts with a monochrome look but colour candidates
    // exist, lead with colour. This is the "not just black and white" rule.
    if !mono_requested
        && ranked
            .first()
            .is_some_and(|candidate| profile_is_monochrome(candidate.3))
        && let Some(index) = ranked
            .iter()
            .position(|candidate| !profile_is_monochrome(candidate.3))
    {
        ranked.swap(0, index);
    }

    let mono_is_reasonable = mono_requested
        || normalized.iter().any(|tag| {
            matches!(
                tag.as_str(),
                "low-key" | "dark" | "dramatic" | "silhouette" | "noir" | "moody"
            )
        });
    let mono_candidate = ranked
        .iter()
        .find(|candidate| profile_is_monochrome(candidate.3))
        .map(|(score, _, matched, profile)| (*score, matched.clone(), *profile));

    let mut chosen: Vec<(f64, Vec<String>, &StyleProfile)> = Vec::new();
    let mut families: HashMap<&'static str, usize> = HashMap::new();
    let mut monochrome_count = 0usize;
    for (score, _, matched, profile) in &ranked {
        if chosen.len() >= limit {
            break;
        }
        let family = style_family_group(profile);
        if families.get(family).copied().unwrap_or(0) >= 2 {
            continue;
        }
        if profile_is_monochrome(profile) {
            if monochrome_count >= 1 {
                continue;
            }
            // Keep at least two colour looks ahead of the monochrome option.
            if chosen.len() < 2 {
                continue;
            }
        }
        *families.entry(family).or_insert(0) += 1;
        if profile_is_monochrome(profile) {
            monochrome_count += 1;
        }
        chosen.push((*score, matched.clone(), *profile));
    }

    // A very small folder library may not yield enough distinct families;
    // fill with the remaining colour candidates before ever returning nothing.
    if chosen.len() < limit {
        for (score, _, matched, profile) in ranked {
            if chosen.len() >= limit {
                break;
            }
            if chosen
                .iter()
                .any(|(_, _, existing)| existing.id == profile.id)
            {
                continue;
            }
            chosen.push((score, matched, profile));
        }
    }

    // Keep one monochrome direction as an alternative when the light/mood
    // makes it credible, but never at the cost of the colour recommendations.
    if mono_is_reasonable
        && chosen.len() >= 3
        && !chosen
            .iter()
            .any(|(_, _, profile)| profile_is_monochrome(profile))
        && let Some(mono) = mono_candidate
        && !chosen.iter().any(|(_, _, profile)| profile.id == mono.2.id)
    {
        chosen.pop();
        chosen.push(mono);
    }
    chosen
}

fn candidate_reason(scene: &SceneAnalysis, matched: &[String], profile: &StyleProfile) -> String {
    let mut detail = if matched.is_empty() {
        format!("{} fit", scene.scene)
    } else {
        matched.join(", ")
    };
    if profile.lut.is_some() {
        detail.push_str(" · film LUT");
    }
    if scene.has_person {
        detail.push_str(" · person-aware");
    }
    detail
}

/// The automatic multi-look picker used by the AI Style modal. Unlike the
/// single-match command, this returns several deliberately different looks per
/// photo with the scene/subject reasoning the UI can show.
#[tauri::command]
pub async fn suggest_style_profiles_for_paths(
    paths: Vec<String>,
    limit: Option<usize>,
    app_handle: AppHandle,
) -> Result<Vec<StyleSuggestion>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profiles = all_style_profiles(&app_handle);
        let limit = limit.unwrap_or(4).clamp(1, 16);
        let mut suggestions = Vec::with_capacity(paths.len());
        for path in paths {
            let (_, sidecar_path) = parse_virtual_path(&path);
            let sidecar = crate::metadata::sidecar::load_sidecar(&sidecar_path);
            let tags = sidecar_tags(&sidecar.meta);
            let stats = stats_for_path(&app_handle, &path);
            let scene = analyze_scene(&tags, stats.as_deref(), &sidecar.exif);
            let base = recommend_candidates(&tags, &scene, &profiles, limit);
            let mut candidates: Vec<StyleCandidate> = base
                .iter()
                .enumerate()
                .map(|(index, (score, matched, profile))| {
                    let mono = profile_is_monochrome(profile);
                    StyleCandidate {
                        profile: (*profile).clone(),
                        score: *score,
                        matched_tags: matched.clone(),
                        reason: candidate_reason(&scene, matched, profile),
                        kind: if index == 0 {
                            "recommended".to_string()
                        } else if mono {
                            "monochrome".to_string()
                        } else if profile.lut.is_some() {
                            "film".to_string()
                        } else {
                            "color".to_string()
                        },
                    }
                })
                .collect();

            // The filter above deliberately avoids unrelated scenes. When the
            // user asks for more styles than the scene has distinct profiles,
            // add session-only variations of the best-fitting looks instead of
            // filling the list with landscape/food presets on a concert photo.
            if candidates.len() < limit && !base.is_empty() {
                let mut index = 0usize;
                while candidates.len() < limit {
                    let (_, matched, profile) = &base[index % base.len()];
                    let variant = make_session_variant(*profile, index);
                    let variant_id = variant.id.clone();
                    if let Ok(mut session) = session_variants().lock() {
                        session.insert(variant_id, variant.clone());
                    }
                    candidates.push(StyleCandidate {
                        profile: variant,
                        score: 0.04,
                        matched_tags: matched.clone(),
                        reason: format!("{} variation", scene.scene),
                        kind: "variation".to_string(),
                    });
                    index += 1;
                }
            }

            suggestions.push(StyleSuggestion {
                path,
                scene,
                candidates,
            });
        }
        Ok(suggestions)
    })
    .await
    .map_err(|error| format!("Style suggestion task failed: {error}"))?
}

// ---------------------------------------------------------------------------
// Learning a profile from edited images
// ---------------------------------------------------------------------------

#[derive(Default)]
struct LookStats {
    scalars: BTreeMap<String, (f64, usize)>,
    /// key = "curves.luma" -> (sum per CURVE_GRID cell, sample count)
    curves: BTreeMap<String, (Vec<f64>, usize)>,
}

impl LookStats {
    fn add_scalar(&mut self, key: &str, value: f64) {
        // Colour-grading hues are angles: averaging 350° and 10° linearly gives
        // 180° (the opposite colour). Accumulate sin/cos instead and rebuild the
        // angle in `build_adjustments_from_stats`.
        if key.ends_with(".hue") {
            let radians = value.to_radians();
            for (suffix, component) in [("#sin", radians.sin()), ("#cos", radians.cos())] {
                let entry = self
                    .scalars
                    .entry(format!("{key}{suffix}"))
                    .or_insert((0.0, 0));
                entry.0 += component;
                entry.1 += 1;
            }
            return;
        }
        let entry = self.scalars.entry(key.to_string()).or_insert((0.0, 0));
        entry.0 += value;
        entry.1 += 1;
    }

    fn add_curve(&mut self, key: &str, sums: [f64; CURVE_GRID.len()]) {
        let entry = self
            .curves
            .entry(key.to_string())
            .or_insert((vec![0.0; CURVE_GRID.len()], 0));
        for (i, v) in sums.iter().enumerate() {
            entry.0[i] += v;
        }
        entry.1 += 1;
    }
}

fn sample_curve_y(points: &[Value], x: f64) -> Option<f64> {
    let mut pts: Vec<(f64, f64)> = points
        .iter()
        .filter_map(|p| {
            let x = p.get("x")?.as_f64()?;
            let y = p.get("y")?.as_f64()?;
            Some((x, y))
        })
        .collect();
    if pts.is_empty() {
        return None;
    }
    pts.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

    if x <= pts[0].0 {
        return Some(pts[0].1);
    }
    if x >= pts[pts.len() - 1].0 {
        return Some(pts[pts.len() - 1].1);
    }
    for pair in pts.windows(2) {
        let (x0, y0) = pair[0];
        let (x1, y1) = pair[1];
        if x >= x0 && x <= x1 {
            if (x1 - x0).abs() < f64::EPSILON {
                return Some(y1);
            }
            let t = (x - x0) / (x1 - x0);
            return Some(y0 + (y1 - y0) * t);
        }
    }
    Some(pts[pts.len() - 1].1)
}

fn collect_look_stats(adjustments: &Value, stats: &mut LookStats) {
    let Some(obj) = adjustments.as_object() else {
        return;
    };

    for key in SCALAR_LOOK_KEYS {
        // Exposure is per-image (the renderer already applies a baseline
        // exposure); averaging it across a set would bake in a random EV bump.
        if *key == "exposure" {
            continue;
        }
        if let Some(value) = obj.get(*key).and_then(Value::as_f64) {
            stats.add_scalar(key, value);
        }
    }

    for group in NESTED_LOOK_GROUPS {
        if let Some(group_obj) = obj.get(*group).and_then(Value::as_object) {
            for (leaf_key, leaf) in group_obj {
                if NESTED_UNSCALED_LEAVES.contains(&leaf_key.as_str()) {
                    continue;
                }
                if let Some(inner) = leaf.as_object() {
                    for (k, v) in inner {
                        if NESTED_UNSCALED_LEAVES.contains(&k.as_str()) {
                            continue;
                        }
                        if let Some(num) = v.as_f64() {
                            stats.add_scalar(&format!("{}.{}.{}", group, leaf_key, k), num);
                        }
                    }
                } else if let Some(num) = leaf.as_f64() {
                    stats.add_scalar(&format!("{}.{}", group, leaf_key), num);
                }
            }
        }
    }

    for group in CURVE_GROUPS {
        if let Some(group_obj) = obj.get(*group).and_then(Value::as_object) {
            for channel in CURVE_CHANNELS {
                if let Some(points) = group_obj.get(*channel).and_then(Value::as_array) {
                    let mut sums = [0.0f64; CURVE_GRID.len()];
                    let mut any = false;
                    for (i, gx) in CURVE_GRID.iter().enumerate() {
                        if let Some(y) = sample_curve_y(points, *gx as f64) {
                            sums[i] = y;
                            any = true;
                        }
                    }
                    if any {
                        stats.add_curve(&format!("{}.{}", group, channel), sums);
                    }
                }
            }
        }
    }
}

fn build_adjustments_from_stats(stats: &LookStats) -> Value {
    let mut root = Map::new();

    let set_path = |root: &mut Map<String, Value>, key: &str, value: Value| {
        let parts: Vec<&str> = key.split('.').collect();
        if parts.len() == 1 {
            root.insert(parts[0].to_string(), value);
        } else if parts.len() == 2 {
            let group = root
                .entry(parts[0].to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(g) = group.as_object_mut() {
                g.insert(parts[1].to_string(), value);
            }
        } else if parts.len() == 3 {
            let group = root
                .entry(parts[0].to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(g) = group.as_object_mut() {
                let sub = g
                    .entry(parts[1].to_string())
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(s) = sub.as_object_mut() {
                    s.insert(parts[2].to_string(), value);
                }
            }
        }
    };

    for (key, (sum, count)) in &stats.scalars {
        if *count == 0 || key.ends_with("#sin") || key.ends_with("#cos") {
            continue;
        }
        let avg = (sum / *count as f64 * 100.0).round() / 100.0;
        set_path(&mut root, key, json!(avg));
    }

    // Circular mean for the hue angles collected above.
    let mut hue_keys: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for key in stats.scalars.keys() {
        if let Some(base) = key.strip_suffix("#sin") {
            hue_keys.insert(base);
        }
    }
    for key in hue_keys {
        let component = |suffix: &str| -> f64 {
            stats
                .scalars
                .get(&format!("{key}{suffix}"))
                .map(|(sum, count)| {
                    if *count == 0 {
                        0.0
                    } else {
                        sum / *count as f64
                    }
                })
                .unwrap_or(0.0)
        };
        let sin = component("#sin");
        let cos = component("#cos");
        // If the hues point everywhere (resultant near zero), there is no
        // meaningful average. Leave the renderer default rather than inventing
        // a random tint.
        if sin.hypot(cos) < 0.15 {
            continue;
        }
        let degrees = sin.atan2(cos).to_degrees().rem_euclid(360.0);
        set_path(&mut root, key, json!((degrees * 100.0).round() / 100.0));
    }

    for (key, (sums, count)) in &stats.curves {
        if *count == 0 {
            continue;
        }
        let points: Vec<Value> = CURVE_GRID
            .iter()
            .enumerate()
            .map(|(i, x)| {
                let avg = (sums[i] / *count as f64 * 100.0).round() / 100.0;
                json!({ "x": *x as f64, "y": avg })
            })
            .collect();
        set_path(&mut root, key, Value::Array(points));
    }

    Value::Object(root)
}

fn collect_detect_tags(paths: &[String], max_tags: usize) -> Vec<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for path in paths {
        for tag in tags_for_path(path) {
            let norm = normalize_tag(&tag);
            if norm.is_empty()
                || norm.starts_with("color:")
                || matches!(
                    norm.as_str(),
                    "black"
                        | "white"
                        | "gray"
                        | "grey"
                        | "color"
                        | "red"
                        | "orange"
                        | "yellow"
                        | "green"
                        | "blue"
                        | "purple"
                        | "pink"
                        | "brown"
                )
            {
                continue;
            }
            *counts.entry(norm).or_insert(0) += 1;
        }
    }

    let mut ranked: Vec<(String, usize)> = counts.into_iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    ranked.into_iter().take(max_tags).map(|(t, _)| t).collect()
}

/// Captures the LUT that most of the source edits used, so a learned profile can
/// reproduce a LUT-based look too. Returns `None` unless a LUT was used by at
/// least half of the images.
fn collect_lut(paths: &[String]) -> Option<StyleProfileLut> {
    let mut counts: HashMap<(String, String, bool), usize> = HashMap::new();
    let mut intensities: HashMap<String, (f64, usize)> = HashMap::new();

    for path in paths {
        let (_, sidecar_path) = parse_virtual_path(path);
        let adjustments = crate::metadata::sidecar::load_sidecar(&sidecar_path).adjustments;
        let Some(lut_path) = adjustments.get("lutPath").and_then(Value::as_str) else {
            continue;
        };
        if lut_path.trim().is_empty() {
            continue;
        }

        let name = adjustments
            .get("lutName")
            .and_then(Value::as_str)
            .unwrap_or(lut_path)
            .to_string();
        let is_built_in = adjustments
            .get("lutIsSceneReferred")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        *counts
            .entry((lut_path.to_string(), name, is_built_in))
            .or_insert(0) += 1;

        let intensity = adjustments
            .get("lutIntensity")
            .and_then(Value::as_f64)
            .unwrap_or(100.0);
        let entry = intensities.entry(lut_path.to_string()).or_insert((0.0, 0));
        entry.0 += intensity;
        entry.1 += 1;
    }

    let ((path, name, is_built_in), count) = counts.into_iter().max_by_key(|(_, count)| *count)?;

    if count * 2 < paths.len() {
        return None;
    }

    let (sum, n) = intensities.get(&path).copied().unwrap_or((100.0, 1));
    Some(StyleProfileLut {
        name,
        path,
        is_built_in,
        intensity: if n > 0 { sum / n as f64 } else { 100.0 },
    })
}

/// Derives a profile from a set of already-edited images by averaging the
/// "look" values found in their `.rrdata` sidecars. This is how a personal or
/// band-specific look is captured without any model training.
pub fn derive_profile_from_paths(
    paths: &[String],
    name: &str,
    subject: Option<String>,
) -> StyleProfile {
    let mut stats = LookStats::default();
    for path in paths {
        let (_, sidecar_path) = parse_virtual_path(path);
        let metadata = crate::metadata::sidecar::load_sidecar(&sidecar_path);
        if !metadata.adjustments.is_null() {
            collect_look_stats(&metadata.adjustments, &mut stats);
        }
    }

    let mut detect_tags = collect_detect_tags(paths, 8);
    if let Some(subject) = &subject {
        let tag = artist_tag(subject);
        if tag != "user:artist:" && !detect_tags.iter().any(|t| normalize_tag(t) == tag) {
            detect_tags.insert(0, tag);
        }
    }

    StyleProfile {
        id: uuid::Uuid::new_v4().to_string(),
        name: name.to_string(),
        detect_tags,
        subject,
        adjustments: build_adjustments_from_stats(&stats),
        lut: collect_lut(paths),
        intensity: 100.0,
        built_in: false,
        description: Some(format!("Learned from {} edited image(s).", paths.len())),
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn list_style_profiles(app_handle: AppHandle) -> Result<Vec<StyleProfile>, String> {
    Ok(all_style_profiles(&app_handle))
}

#[tauri::command]
pub fn save_style_profile(
    mut profile: StyleProfile,
    app_handle: AppHandle,
) -> Result<Vec<StyleProfile>, String> {
    if profile.built_in {
        return Err("Built-in profiles cannot be modified".to_string());
    }
    if profile.id.trim().is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }

    let mut user = load_user_style_profiles(&app_handle);
    match user.iter_mut().find(|p| p.id == profile.id) {
        Some(existing) => *existing = profile,
        None => user.push(profile),
    }
    save_user_style_profiles(&user, &app_handle)?;
    Ok(all_style_profiles(&app_handle))
}

#[tauri::command]
pub fn delete_style_profile(
    id: String,
    app_handle: AppHandle,
) -> Result<Vec<StyleProfile>, String> {
    let mut user = load_user_style_profiles(&app_handle);
    user.retain(|p| p.id != id);
    save_user_style_profiles(&user, &app_handle)?;
    Ok(all_style_profiles(&app_handle))
}

#[tauri::command]
pub fn derive_style_profile_from_paths(
    paths: Vec<String>,
    name: String,
    subject: Option<String>,
) -> Result<StyleProfile, String> {
    if paths.is_empty() {
        return Err("Select at least one edited image to learn from".to_string());
    }
    let profile = derive_profile_from_paths(&paths, &name, subject);
    let has_look = profile
        .adjustments
        .as_object()
        .map(|obj| !obj.is_empty())
        .unwrap_or(false);
    if !has_look && profile.lut.is_none() {
        return Err(
            "None of the selected images has saved edits to learn from. Edit a few photos first."
                .to_string(),
        );
    }
    Ok(profile)
}

/// Marks images as belonging to an artist/subject (e.g. "Iron Maiden"). The tag
/// is written into their sidecars and then makes subject-bound profiles match
/// those images with a perfect score.
#[tauri::command]
pub fn assign_artist_to_paths(
    paths: Vec<String>,
    artist: String,
    app_handle: AppHandle,
) -> Result<String, String> {
    let tag = artist_tag(&artist);
    if tag == "user:artist:" {
        return Err("Artist name cannot be empty".to_string());
    }
    let _ = app_handle;
    crate::library::tagging::add_keywords_for_paths(
        paths,
        vec![vec![ARTIST_KEYWORD.to_string(), artist.trim().to_string()]],
        Some(false),
    )?;
    Ok(tag)
}

#[tauri::command]
pub async fn match_style_profiles_for_paths(
    paths: Vec<String>,
    min_score: Option<f64>,
    app_handle: AppHandle,
) -> Result<Vec<StyleMatch>, String> {
    // This used to be a synchronous command with a rayon `par_iter`, so it ran
    // on the GTK main thread and waited for the *global* rayon pool. When a
    // bulk job (thumbnail regeneration after a batch edit) occupied that pool,
    // the main thread waited forever and the whole UI froze. Keep it off the
    // main thread and off the global pool: reading sidecars is I/O, not compute.
    tauri::async_runtime::spawn_blocking(move || {
        let profiles = all_style_profiles(&app_handle);
        let min_score = min_score.unwrap_or(0.12);

        let mut matches = Vec::new();
        for path in &paths {
            let tags = tags_for_path(path);
            let (_, sidecar_path) = parse_virtual_path(path);
            let sidecar = crate::metadata::sidecar::load_sidecar(&sidecar_path);
            // The per-image grid only needs the tag scene; decoding 480 px
            // previews for every file here would make a big folder slow.
            let scene = analyze_scene(&tags, None, &sidecar.exif);
            let fallback_match = best_profile_for_tags(&tags, &profiles, min_score);
            let recommended = if fallback_match.is_some() || scene.confidence >= 0.30 {
                recommend_candidates(&tags, &scene, &profiles, 1)
                    .into_iter()
                    .next()
                    .map(|(score, matched, profile)| (score, matched, profile))
            } else {
                None
            };
            let matched = recommended.or(fallback_match);
            if let Some((score, matched, profile)) = matched {
                matches.push(StyleMatch {
                    path: path.clone(),
                    profile_id: profile.id.clone(),
                    profile_name: profile.name.clone(),
                    score,
                    matched_tags: matched,
                });
            }
        }

        log::info!(
            "AI Style: matched {} of {} images",
            matches.len(),
            paths.len()
        );
        Ok(matches)
    })
    .await
    .map_err(|e| format!("Style matching task failed: {e}"))?
}

/// Cached stats for one photo, or `None` when its 480 px preview has not been
/// generated yet (the look is then applied with its defaults).
fn stats_for_path(app_handle: &AppHandle, path: &str) -> Option<std::sync::Arc<PhotoStats>> {
    let (thumbnail, iso) = cached_analysis_source(app_handle, path)?;
    analyze_thumbnail_cached(&thumbnail, iso)
}

#[tauri::command]
pub async fn apply_style_profile_to_paths(
    paths: Vec<String>,
    profile_id: String,
    intensity: Option<f64>,
    app_handle: AppHandle,
) -> Result<(), String> {
    let profile = all_style_profiles(&app_handle)
        .into_iter()
        .find(|p| p.id == profile_id)
        .ok_or_else(|| format!("Style profile '{}' not found", profile_id))?;

    apply_profile_object_to_paths(paths, profile, intensity, app_handle).await
}

/// Applies a profile object that may not be saved yet (a generated candidate).
#[tauri::command]
pub async fn apply_custom_style_profile(
    paths: Vec<String>,
    profile: StyleProfile,
    intensity: Option<f64>,
    app_handle: AppHandle,
) -> Result<(), String> {
    apply_profile_object_to_paths(paths, profile, intensity, app_handle).await
}

pub(crate) async fn apply_profile_object_to_paths(
    paths: Vec<String>,
    profile: StyleProfile,
    intensity: Option<f64>,
    app_handle: AppHandle,
) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }

    let intensity = intensity.unwrap_or(profile.intensity).clamp(0.0, 100.0);
    let total = paths.len();
    log::info!(
        "AI Style: applying profile '{}' to {} images (intensity {:.0})",
        profile.name,
        total,
        intensity
    );
    let _ = app_handle.emit(
        "style-apply-progress",
        json!({ "stage": "analyzing", "current": 0, "total": total }),
    );

    // Per-image analysis (JPEG decode of the cached 480 px previews) is CPU
    // work; keep it off the async runtime's core threads and off the GTK thread.
    let task_handle = app_handle.clone();
    let task_profile = profile.clone();
    let entries = tauri::async_runtime::spawn_blocking(move || {
        let report_every = (total / 50).max(1);
        let mut entries = Vec::with_capacity(total);
        for (index, path) in paths.into_iter().enumerate() {
            let tags = tags_for_path(&path);
            let (_, sidecar_path) = parse_virtual_path(&path);
            let unedited = crate::metadata::sidecar::load_sidecar(&sidecar_path)
                .adjustments
                .is_null();
            let auto_baseline = if unedited {
                auto_baseline_for_path(&path, &task_handle)
            } else {
                None
            };
            let stats = stats_for_path(&task_handle, &path);
            let adjustments = build_look_overlay(
                &task_profile,
                Some(intensity),
                &tags,
                auto_baseline.as_ref(),
                stats.as_deref(),
            );
            entries.push((path, adjustments));
            let current = index + 1;
            if current % report_every == 0 || current == total {
                let _ = task_handle.emit(
                    "style-apply-progress",
                    json!({ "stage": "analyzing", "current": current, "total": total }),
                );
            }
        }
        entries
    })
    .await
    .map_err(|error| format!("Style adaptation task failed: {error}"))?;

    apply_adjustments_to_paths_map(entries, app_handle).await
}

/// Applies a different profile to each photo in one batch. This is what the
/// multi-photo AI Style picker uses: the user can assign one look to several
/// photos, another look to the next group, and leave the rest untouched.
#[tauri::command]
pub async fn apply_style_assignments(
    assignments: Vec<StyleAssignment>,
    intensity: Option<f64>,
    app_handle: AppHandle,
) -> Result<(), String> {
    if assignments.is_empty() {
        return Ok(());
    }

    let profiles = all_style_profiles(&app_handle);
    let mut resolved = Vec::with_capacity(assignments.len());
    for assignment in assignments {
        let profile = profiles
            .iter()
            .find(|profile| profile.id == assignment.profile_id)
            .cloned()
            .ok_or_else(|| format!("Style profile '{}' not found", assignment.profile_id))?;
        resolved.push((assignment.path, profile));
    }

    let total = resolved.len();
    log::info!(
        "AI Style: applying per-photo assignments to {} images",
        total
    );
    let _ = app_handle.emit(
        "style-apply-progress",
        json!({ "stage": "analyzing", "current": 0, "total": total }),
    );

    let task_handle = app_handle.clone();
    let entries = tauri::async_runtime::spawn_blocking(move || {
        let report_every = (total / 50).max(1);
        let mut entries = Vec::with_capacity(total);
        for (index, (path, profile)) in resolved.into_iter().enumerate() {
            let tags = tags_for_path(&path);
            let (_, sidecar_path) = parse_virtual_path(&path);
            let unedited = crate::metadata::sidecar::load_sidecar(&sidecar_path)
                .adjustments
                .is_null();
            let auto_baseline = if unedited {
                auto_baseline_for_path(&path, &task_handle)
            } else {
                None
            };
            let stats = stats_for_path(&task_handle, &path);
            let look_intensity = intensity.unwrap_or(profile.intensity).clamp(0.0, 100.0);
            let adjustments = build_look_overlay(
                &profile,
                Some(look_intensity),
                &tags,
                auto_baseline.as_ref(),
                stats.as_deref(),
            );
            entries.push((path, adjustments));
            let current = index + 1;
            if current % report_every == 0 || current == total {
                let _ = task_handle.emit(
                    "style-apply-progress",
                    json!({ "stage": "analyzing", "current": current, "total": total }),
                );
            }
        }
        entries
    })
    .await
    .map_err(|error| format!("Style assignment task failed: {error}"))?;

    apply_adjustments_to_paths_map(entries, app_handle).await
}

/// Auto-adjust baseline for an unedited photo.
///
/// A look on its own assumes the frame is already developed. An unedited RAW
/// rendered by the app is often one to two stops darker than the camera JPEG
/// the library shows, so a moody look would simply look underexposed. This
/// measures the same linear image the renderer uses and returns only the
/// tonal part of the auto adjustment (exposure/shadows/highlights/whites/
/// blacks); contrast, clarity and vibrance stay the look's job.
pub(crate) fn auto_baseline_for_image(
    image: &image::DynamicImage,
    is_raw: bool,
    base_adjustments: &Value,
    as_shot: crate::decode::as_shot::AsShot,
    settings: &crate::app::settings::AppSettings,
) -> Value {
    let base_for_exposure = if base_adjustments
        .as_object()
        .map_or(true, |object| object.is_empty())
    {
        // No source path here: the camera-specific develop defaults are
        // already part of `base_adjustments` whenever they apply.
        crate::render::adjustment_utils::default_adjustments(std::path::Path::new(""))
    } else {
        base_adjustments.clone()
    };
    let render = crate::render::options::resolve_render_options(settings, is_raw);
    let exposure = crate::render::adjustment_utils::effective_baseline_exposure(
        &base_for_exposure,
        as_shot,
        render.baseline,
    );
    let results = crate::adjustments::auto_adjust::perform_auto_analysis(image, exposure);
    // Take most, but not all, of the auto lift: the result should still look
    // graded rather than like a flat auto-correct.
    json!({
        "exposure": (results.exposure * 0.7).clamp(-1.5, 1.5),
        "highlights": (results.highlights * 0.6).clamp(-100.0, 100.0),
        "shadows": (results.shadows * 0.7).clamp(-100.0, 100.0),
        "whites": (results.whites * 0.5).clamp(-100.0, 100.0),
        "blacks": (results.blacks * 0.5).clamp(-100.0, 100.0),
    })
}

/// Small bounded cache for the expensive unedited-RAW baseline decode.
///
/// A batch apply asks for the same photo's baseline once during matching and
/// again while the look is built. The decode is the slow part (full RAW load +
/// analysis downscale), while the resulting tonal values only depend on the
/// source bytes and the render settings. Keying by absolute path, mtime and the
/// settings that affect RAW rendering keeps the cache correct after a file is
/// replaced or the baseline/tonemapper settings change.
const AUTO_BASELINE_CACHE_LIMIT: usize = 512;
static AUTO_BASELINE_CACHE: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();

fn auto_baseline_cache_key(
    source_path: &std::path::Path,
    settings: &crate::app::settings::AppSettings,
) -> Option<String> {
    let modified = fs::metadata(source_path).ok()?.modified().ok()?;
    let mtime = modified.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    Some(format!(
        "{}|{}|{}|{}|{:?}|{:?}|{:?}|{:?}|{:?}",
        source_path.to_string_lossy(),
        mtime,
        settings.enable_baseline_exposure,
        settings.baseline_exposure,
        settings.compensate_highlight_preservation,
        settings.raw_highlight_compression,
        settings.processing_backend,
        settings.white_balance_mode,
        settings.capture_sharpening
    ))
}

/// Decodes an unedited photo at analysis size so `auto_baseline_for_image`
/// can measure it during a batch apply. Only called for photos without a
/// sidecar, which is also the only case where the lift is added.
fn auto_baseline_for_path(path: &str, app_handle: &AppHandle) -> Option<Value> {
    let (source_path, _) = parse_virtual_path(path);
    let source_path_str = source_path.to_string_lossy().to_string();
    let is_raw = crate::decode::formats::is_raw_file(&source_path_str);
    if !is_raw {
        return None;
    }
    let settings = crate::app::settings::load_settings(app_handle.clone()).ok()?;
    let cache_key = auto_baseline_cache_key(&source_path, &settings);
    if let Some(key) = &cache_key
        && let Ok(cache) = AUTO_BASELINE_CACHE
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
        && let Some(cached) = cache.get(key)
    {
        return Some(cached.clone());
    }

    let as_shot = crate::decode::as_shot::as_shot(&source_path_str);
    let base = crate::render::adjustment_utils::default_adjustments(&source_path);
    let bytes = fs::read(&source_path)
        .or_else(|_| {
            crate::library::file_ops::read_file_mapped(&source_path).map(|map| map.to_vec())
        })
        .ok()?;
    let (image, _) = crate::decode::image_loader::load_and_prepare(
        &bytes,
        &source_path_str,
        &base,
        false,
        &settings,
        None,
    )
    .ok()?;
    let preview = crate::decode::image_loader::downscale_for_analysis(&image, 900);
    let baseline = auto_baseline_for_image(&preview, is_raw, &base, as_shot, &settings);

    if let Some(key) = cache_key
        && let Ok(mut cache) = AUTO_BASELINE_CACHE
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
    {
        if cache.len() >= AUTO_BASELINE_CACHE_LIMIT {
            cache.clear();
        }
        cache.insert(key, baseline.clone());
    }
    Some(baseline)
}

fn enable_basic_tool(overlay: &mut Value) {
    if let Some(object) = overlay.as_object_mut() {
        let tools = object.entry("activeTools").or_insert_with(|| json!({}));
        if let Some(tools) = tools.as_object_mut() {
            tools.insert("basic".to_string(), json!(true));
        }
    }
}

/// Builds the look overlay shared by the preview and the batch apply, so both
/// paths always produce exactly the same treatment.
fn build_look_overlay(
    profile: &StyleProfile,
    intensity: Option<f64>,
    tags: &[String],
    auto_baseline: Option<&Value>,
    stats: Option<&PhotoStats>,
) -> Value {
    let effective_intensity = intensity.unwrap_or(profile.intensity);
    if effective_intensity <= 0.0 {
        // 0 % must leave the photo exactly as it is. Otherwise the look's
        // zeroed tonal keys would still overwrite the user's existing base.
        return json!({});
    }
    let mut overlay = profile_to_adjustments(profile, intensity);
    if let Some(baseline) = auto_baseline {
        // Read the look's own darkening before the baseline is merged: a
        // "moody" look uses negative brightness plus crushed blacks, and on an
        // unedited RAW that lands almost black even after the auto baseline.
        // Counter most of the deliberate darkening with exposure/shadows; the
        // colour grade, LUT, contrast and vignette still carry the mood.
        let look_brightness = overlay["brightness"].as_f64().unwrap_or(0.0);
        let look_shadows = overlay["shadows"].as_f64().unwrap_or(0.0);
        let look_blacks = overlay["blacks"].as_f64().unwrap_or(0.0);
        // The baseline is part of the treatment: at 0 % intensity the photo
        // should look untouched, not auto-developed.
        let strength = effective_intensity.clamp(0.0, 100.0) / 100.0;
        let mut scaled = baseline.clone();
        if let Some(object) = scaled.as_object_mut() {
            for value in object.values_mut() {
                if let Some(number) = value.as_f64() {
                    *value = json!(number * strength);
                }
            }
        }
        merge_adjustments_additive(&mut overlay, &scaled);
        let compensation = json!({
            "exposure": ((-look_brightness).max(0.0) * 1.3 + 0.35).clamp(0.0, 2.0),
            "shadows": ((-look_shadows).max(0.0) * 0.8
                + (-look_blacks).max(0.0) * 0.3)
                .clamp(0.0, 30.0),
        });
        merge_adjustments_additive(&mut overlay, &compensation);
        enable_basic_tool(&mut overlay);
    }
    merge_adjustments_additive(
        &mut overlay,
        &tone_tweak_adjustments(tone_tweak_for_tags(tags)),
    );
    if let Some(stats) = stats {
        adapt_look_to_photo(&mut overlay, profile, stats, tags);
    } else {
        clamp_look_adjustments(&mut overlay);
    }
    overlay
}

/// Builds the complete adjustments object a profile would write for `path`,
/// including the same per-photo adaptation the apply command uses. The preview
/// renderer feeds this straight into the normal GPU pipeline.
pub(crate) fn preview_adjustments_for_profile(
    path: &str,
    profile: &StyleProfile,
    intensity: Option<f64>,
    auto_baseline: Option<&Value>,
    app_handle: &AppHandle,
) -> Value {
    let (source_path, sidecar_path) = parse_virtual_path(path);
    let existing = crate::metadata::sidecar::load_sidecar(&sidecar_path).adjustments;
    let mut base = if existing.is_null() {
        crate::render::adjustment_utils::default_adjustments(&source_path)
    } else {
        existing
    };

    let tags = tags_for_path(path);
    let stats = stats_for_path(app_handle, path);
    let overlay = build_look_overlay(profile, intensity, &tags, auto_baseline, stats.as_deref());

    crate::library::sidecars::merge_adjustments_value(&mut base, &overlay);

    // The preview renderer deliberately skips mask bitmaps (they are expensive
    // and irrelevant for judging a colour treatment), so drop the definitions
    // as well instead of asking the GPU pass for missing bitmaps.
    if let Some(object) = base.as_object_mut() {
        object.remove("masks");
    }
    base
}

/// Small, per-image corrections derived from content/lighting tags, so the same
/// profile does not treat a low-key silhouette and a bright daylight frame
/// identically.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum ToneTweak {
    Neutral,
    LiftShadows,
    TameHighlights,
    Backlit,
}

fn tone_tweak_for_tags(tags: &[String]) -> ToneTweak {
    let has = |needle: &str| tags.iter().any(|tag| normalize_tag(tag) == needle);
    if has("low-key") || has("dark") || has("night") {
        ToneTweak::LiftShadows
    } else if has("backlighting") || has("silhouette") {
        ToneTweak::Backlit
    } else if has("high-key") || has("bright") {
        ToneTweak::TameHighlights
    } else {
        ToneTweak::Neutral
    }
}

fn tone_tweak_adjustments(tweak: ToneTweak) -> Value {
    match tweak {
        // Exposure is deliberately absent: it is set by the measured range
        // model, which knows whether the frame is actually too dark. Duplicating
        // it here would push every "night" frame up regardless of its histogram.
        ToneTweak::Neutral => json!({}),
        ToneTweak::LiftShadows => json!({
            "shadows": 8.0,
            "blacks": 3.0,
        }),
        ToneTweak::TameHighlights => json!({
            "highlights": -8.0,
            "whites": -4.0,
        }),
        ToneTweak::Backlit => json!({
            "shadows": 10.0,
            "highlights": -6.0,
        }),
    }
}

/// Adds the numeric top-level values of `overlay` to `base`. Adjustments are
/// deltas applied to the photo, so a profile and a tone tweak stack additively.
fn merge_adjustments_additive(base: &mut Value, overlay: &Value) {
    let (Some(base_obj), Some(overlay_obj)) = (base.as_object_mut(), overlay.as_object()) else {
        return;
    };
    for (key, overlay_value) in overlay_obj {
        if let Some(number) = overlay_value.as_f64() {
            let current = base_obj.get(key).and_then(Value::as_f64).unwrap_or(0.0);
            base_obj.insert(key.clone(), json!(current + number));
        }
    }
}

/// Acceptable median-luma range for a look.
///
/// This is deliberately a *range*, not a target: inside it the look leaves
/// exposure untouched. Measured against the photographer's own edited concert
/// exports, the final median luma is the same as the source preview (median EV
/// shift 0.00), so "normalising" every frame to mid-grey would destroy the dark
/// stage mood — exactly the over-exposure the first iteration suffered from.
/// Only frames below the floor (nearly black) are lifted, and only frames above
/// the ceiling (blown) are pulled down, both by a bounded amount.
fn profile_luma_range(profile: &StyleProfile) -> (f64, f64) {
    // Prompt-generated looks carry an explicit mood ("very dark", "high key"),
    // so only rescue truly unusable frames instead of normalising the exposure.
    if profile.id.starts_with("generated-") {
        return (0.04, 0.80);
    }
    match profile.id.as_str() {
        "builtin-concert-dark" | "builtin-concert-mono" => (0.085, 0.55),
        "builtin-concert-neon" => (0.085, 0.55),
        "builtin-concert-warm" | "builtin-concert-color" => (0.095, 0.58),
        "builtin-night-neon" | "builtin-night-portrait" => (0.080, 0.52),
        "builtin-cinematic" => (0.100, 0.60),
        "builtin-street-mono" | "builtin-documentary-natural" => (0.100, 0.68),
        "builtin-golden-hour" => (0.120, 0.66),
        "builtin-portrait-natural" | "builtin-portrait-cinematic" => (0.150, 0.70),
        "builtin-festival-pop" | "builtin-sports-crisp" => (0.140, 0.70),
        "builtin-wedding-airy" => (0.200, 0.75),
        "builtin-food-warm" => (0.180, 0.72),
        "builtin-landscape-vivid" | "builtin-wildlife-detail" => (0.130, 0.70),
        _ => (0.120, 0.65),
    }
}

fn add_to_hsl_channel(adjustments: &mut Value, channel: &str, key: &str, delta: f64) {
    if let Some(entry) = adjustments
        .get_mut("hsl")
        .and_then(Value::as_object_mut)
        .and_then(|hsl| hsl.get_mut(channel))
        .and_then(Value::as_object_mut)
        && let Some(current) = entry.get(key).and_then(Value::as_f64)
    {
        entry.insert(
            key.to_string(),
            json!((current + delta).clamp(-100.0, 100.0)),
        );
    }
}

fn scale_group_saturation(adjustments: &mut Value, group: &str, factor: f64) {
    let Some(entries) = adjustments.get_mut(group).and_then(Value::as_object_mut) else {
        return;
    };
    for entry in entries.values_mut() {
        if let Some(saturation) = entry.get_mut("saturation")
            && let Some(number) = saturation.as_f64()
        {
            *saturation = json!(number * factor);
        }
    }
}

fn add_to_scalar(adjustments: &mut Value, key: &str, delta: f64) {
    let Some(obj) = adjustments.as_object_mut() else {
        return;
    };
    let current = obj.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    obj.insert(key.to_string(), json!(current + delta));
}

/// Scales an existing (usually positive) look value, e.g. taming `vibrance` when
/// the photo is already neon-bright.
fn scale_existing_scalar(adjustments: &mut Value, key: &str, factor: f64) {
    let Some(obj) = adjustments.as_object_mut() else {
        return;
    };
    if let Some(value) = obj.get(key).and_then(Value::as_f64) {
        obj.insert(key.to_string(), json!(value * factor));
    }
}

fn replace_scalar(adjustments: &mut Value, key: &str, value: f64) {
    if let Some(obj) = adjustments.as_object_mut() {
        obj.insert(key.to_string(), json!(value));
    }
}

fn contains_tag(tags: &[String], needle: &str) -> bool {
    tags.iter().any(|tag| normalize_tag(tag) == needle)
}

/// Adapts a look to what the photo *actually* contains.
///
/// One fixed preset cannot work for a correctly exposed daylight frame and a
/// dark, clipping stage shot. This reads the measured histogram/colour stats and:
///
/// * moves the median tone towards the look's target with a bounded EV shift and
///   backs off when highlights are already clipping,
/// * recovers blown highlights and lifts crushed shadows,
/// * re-balances SATURATION when the scene is already neon-vivid,
/// * applies a small grey-world white-balance correction for neutral/skin looks
///   on a strong cast (never for neon/stage-light scenes or warm looks),
/// * lowers clarity/sharpening and adds noise reduction on high-ISO frames,
/// * reduces the LUT blend when the photo already carries a lot of colour.
fn adapt_look_to_photo(
    adjustments: &mut Value,
    profile: &StyleProfile,
    stats: &PhotoStats,
    tags: &[String],
) {
    // --- Exposure: only rescue outliers, never "normalise" the whole set ---
    let (luma_floor, luma_ceiling) = profile_luma_range(profile);
    let median = stats.luma_median.max(0.01);
    let mut delta_ev = if median < luma_floor {
        // Bring near-black frames back into the usable range, but never more
        // than 0.6 EV: the shadows tool does the rest without flattening.
        (luma_floor / median).log2().min(0.6)
    } else if median > luma_ceiling {
        (luma_ceiling / median).log2().max(-0.5)
    } else {
        0.0
    };

    if delta_ev > 0.0 && stats.highlight_clip > 0.01 {
        // Already blowing highlights: raising exposure makes it worse. The
        // shadow lift below opens the frame without adding more clipping.
        delta_ev = 0.0;
    }

    let delta_ev = if delta_ev.abs() < 0.10 {
        0.0
    } else {
        delta_ev.clamp(-0.5, 0.6)
    };
    if delta_ev != 0.0 {
        add_to_scalar(adjustments, "exposure", delta_ev);
    }

    // --- Highlight recovery / shadow lift ---------------------------------
    //
    // Measured against the photographer's own concert exports: they keep the
    // clipped stage lights (highlight clip unchanged) and even crush shadows a
    // little for punch. So concert/night looks only rescue extreme cases, while
    // portrait/wedding-style looks can recover normally.
    let concert_like = matches!(
        profile.id.as_str(),
        "builtin-concert-dark"
            | "builtin-concert-warm"
            | "builtin-concert-neon"
            | "builtin-concert-mono"
            | "builtin-night-neon"
    ) || profile.detect_tags.iter().any(|tag| {
        matches!(
            tag.as_str(),
            "concert" | "live music" | "metal concert" | "rock concert" | "night"
        )
    });
    let (highlight_trigger, highlight_gain, highlight_max) = if concert_like {
        (0.030, 800.0, 12.0)
    } else {
        (0.005, 2000.0, 24.0)
    };
    if stats.highlight_clip > highlight_trigger || stats.luma_p95 > 0.97 {
        let recover = (stats.highlight_clip * highlight_gain
            + (stats.luma_p95 - 0.97).max(0.0) * 150.0)
            .clamp(2.0, highlight_max);
        add_to_scalar(adjustments, "highlights", -recover);
        add_to_scalar(adjustments, "whites", -recover * 0.3);
    }

    let (shadow_trigger, shadow_gain, shadow_max) = if concert_like {
        (0.060, 700.0, 8.0)
    } else {
        (0.010, 1200.0, 18.0)
    };
    if stats.shadow_clip > shadow_trigger || stats.luma_p05 < 0.01 {
        let lift = (stats.shadow_clip * shadow_gain + (0.01 - stats.luma_p05).max(0.0) * 300.0)
            .clamp(1.5, shadow_max);
        add_to_scalar(adjustments, "shadows", lift);
        add_to_scalar(adjustments, "blacks", lift * 0.2);
    }

    // --- Contrast: help flat frames, avoid crunching contrasty ones --------
    if stats.contrast < 0.09 {
        add_to_scalar(adjustments, "contrast", 4.0);
    } else if stats.contrast > 0.32 {
        add_to_scalar(adjustments, "contrast", -5.0);
    }

    // --- Saturation: do not pour neon on top of neon ----------------------
    // Real concert previews sit around 0.45-0.55 saturation, so the guard only
    // steps in on genuinely extreme frames (lasers, heavy RGB washes).
    if stats.saturation > 0.60 {
        let factor = (0.60 / stats.saturation).clamp(0.60, 1.0);
        if adjustments["saturation"].as_f64().unwrap_or(0.0) > 0.0 {
            scale_existing_scalar(adjustments, "saturation", factor);
        }
        if adjustments["vibrance"].as_f64().unwrap_or(0.0) > 0.0 {
            scale_existing_scalar(adjustments, "vibrance", factor);
        }
    } else if stats.saturation < 0.12 {
        add_to_scalar(adjustments, "vibrance", 4.0);
    }

    // --- LUT blend: keep strong film colour away from already-vivid frames -
    if let Some(obj) = adjustments.as_object_mut()
        && let Some(lut_intensity) = obj.get("lutIntensity").and_then(Value::as_f64)
    {
        let factor = if stats.colorfulness > 0.85 {
            0.85
        } else if stats.colorfulness > 0.65 {
            0.92
        } else {
            1.0
        };
        obj.insert(
            "lutIntensity".to_string(),
            json!((lut_intensity * factor).clamp(0.0, 100.0)),
        );
    }

    // --- Noise: high ISO gets less crunch and more noise reduction ---------
    let iso = stats.iso.unwrap_or(0);
    let reduction = match iso {
        iso if iso >= 6400 => 0.60,
        iso if iso >= 3200 => 0.45,
        iso if iso >= 1600 => 0.25,
        _ => 0.0,
    };
    if reduction > 0.0 {
        for key in ["clarity", "structure", "sharpness"] {
            if adjustments[key].as_f64().unwrap_or(0.0) > 0.0 {
                scale_existing_scalar(adjustments, key, 1.0 - reduction);
            }
        }
        add_to_scalar(adjustments, "lumaNoiseReduction", 20.0 * reduction);
        add_to_scalar(adjustments, "colorNoiseReduction", 12.0 * reduction);
    }

    // --- Vignette: don't double up on an already-dark border --------------
    if stats.corner_ratio < 0.80
        && let Some(vignette) = adjustments["vignetteAmount"].as_f64()
        && vignette < 0.0
    {
        replace_scalar(adjustments, "vignetteAmount", vignette * 0.5);
    }

    // --- Blue stage wash: rescue warm period/glam looks -------------------
    //
    // A 1950s or Glam Rock grade is supposed to read gold, but a concert frame
    // lit by blue LEDs can defeat a fixed temperature value. Measure the actual
    // red/blue cast and add only as much warmth as this frame needs; a daylight
    // portrait with the same prompt gets the recipe's base warmth and nothing
    // more. This keeps the style recognisable without turning every photo orange.
    let vintage_glam = profile.name.contains("1950s") || profile.name.contains("Glam Rock");
    if vintage_glam && stats.cast_rb < -0.04 {
        let rescue = ((-stats.cast_rb - 0.04) * 220.0).clamp(0.0, 14.0);
        add_to_scalar(adjustments, "temperature", rescue);
        add_to_scalar(adjustments, "tint", rescue * 0.12);
        // A low-key stage frame also needs a touch more light on the face; the
        // look's own brightness lift is usually not enough on an unedited RAW.
        if stats.luma_median < 0.22 {
            // Brightness is a stop control (the look's own +2 intent becomes
            // +0.2 EV). Keep the rescue in the same unit and small: 0.12 EV is
            // enough to open the face, while a value like 1.2 EV blows out a
            // backlit stage background.
            add_to_scalar(
                adjustments,
                "brightness",
                ((0.22 - stats.luma_median) * 2.2).clamp(0.0, 0.12),
            );
        }
        // Pull the competing blue wash back a little further, but never touch
        // skin tones or the warm split tone.
        let desat = rescue * 0.9;
        add_to_hsl_channel(adjustments, "blues", "saturation", -desat);
        add_to_hsl_channel(adjustments, "blues", "luminance", -rescue * 0.35);
        add_to_hsl_channel(adjustments, "aquas", "saturation", -desat * 0.8);
        add_to_hsl_channel(adjustments, "aquas", "luminance", -rescue * 0.25);
    }

    // --- White balance: conservative grey-world for neutral/skin looks -----
    let neutral_look = matches!(
        profile.id.as_str(),
        "builtin-portrait-natural"
            | "builtin-wedding-airy"
            | "builtin-landscape-vivid"
            | "builtin-sports-crisp"
            | "builtin-wildlife-detail"
            | "builtin-food-warm"
    );
    let colourful_scene = stats.colorfulness > 0.45
        || [
            "neon",
            "stage lighting",
            "stage lights",
            "laser lights",
            "colorful",
        ]
        .iter()
        .any(|tag| contains_tag(tags, tag));

    if neutral_look && !colourful_scene {
        if stats.cast_rb.abs() > 0.07 {
            let correction =
                -stats.cast_rb.signum() * ((stats.cast_rb.abs() - 0.07) * 350.0).min(6.0);
            add_to_scalar(adjustments, "temperature", correction);
        }
        if stats.cast_gm.abs() > 0.06 {
            let correction =
                stats.cast_gm.signum() * ((stats.cast_gm.abs() - 0.06) * 300.0).min(5.0);
            add_to_scalar(adjustments, "tint", correction);
        }
    }

    // A look can be internally valid and still push an already bright frame
    // over the top (Airy, Vivid and Bold all add positive exposure/whites).
    // The final gate below reasons about the *projected* histogram instead of
    // only the source histogram, and pulls back the offending controls.
    enforce_histogram_safety(adjustments, stats);

    // Clamp once more: the adaptive deltas must stay inside editor ranges.
    clamp_look_adjustments(adjustments);
}

/// The last line of defence for photographic plausibility.
///
/// `adapt_look_to_photo` already rescues frames that start out badly exposed,
/// but a generated variation can add brightness, whites and contrast on top of
/// a frame that was already close to the ceiling. This function estimates the
/// resulting median from the exposure controls and the measured histogram, then:
///
/// * removes positive exposure/brightness when the projection would leave the
///   usable 0.035–0.82 luma window,
/// * stops positive highlight controls on frames that are already clipping,
/// * stops negative shadow controls on frames whose shadows are already
///   crushed,
/// * avoids stacking a warm/cool cast on a frame that already has a strong one,
/// * tames saturation on already neon-colourful frames.
///
/// It never forces a moody frame to mid-grey: the window is intentionally wide
/// and only the extremes are corrected.
fn enforce_histogram_safety(adjustments: &mut Value, stats: &PhotoStats) {
    let median = stats.luma_median.clamp(0.01, 0.99);
    let stops = adjustments["exposure"].as_f64().unwrap_or(0.0)
        + adjustments["brightness"].as_f64().unwrap_or(0.0);
    let projected = median * 2f64.powf(stops);
    let highlight_pressure = stats.highlight_clip > 0.015 || stats.luma_p95 > 0.95;
    let shadow_pressure = stats.shadow_clip > 0.025 || stats.luma_p05 < 0.006;
    let ceiling = if highlight_pressure { 0.72 } else { 0.82 };
    let floor = if shadow_pressure { 0.055 } else { 0.035 };

    if stops > 0.0 && (projected > ceiling || (highlight_pressure && stats.luma_median > 0.55)) {
        let allowed = if highlight_pressure && stats.luma_median > 0.55 {
            0.0
        } else {
            (ceiling / median).log2().max(0.0)
        };
        reduce_positive_stops(adjustments, (stops - allowed).max(0.0));
    } else if stops < 0.0 && projected < floor {
        let required = (floor / median).log2().max(0.0);
        add_to_scalar(adjustments, "exposure", (required - stops).clamp(0.0, 0.45));
    }

    if highlight_pressure {
        for key in ["highlights", "whites"] {
            if adjustments[key].as_f64().unwrap_or(0.0) > 0.0 {
                replace_scalar(adjustments, key, 0.0);
            }
        }
        // Already-clipped stage lights should not be pushed harder by a
        // "vivid" or "bold" variation.
        if stats.highlight_clip > 0.03 && stats.luma_p95 > 0.96 {
            for key in ["exposure", "brightness"] {
                if adjustments[key].as_f64().unwrap_or(0.0) > 0.0 {
                    replace_scalar(adjustments, key, 0.0);
                }
            }
        }
    }

    if shadow_pressure {
        for key in ["shadows", "blacks"] {
            if adjustments[key].as_f64().unwrap_or(0.0) < 0.0 {
                replace_scalar(adjustments, key, 0.0);
            }
        }
        if stats.luma_median < 0.06 && adjustments["exposure"].as_f64().unwrap_or(0.0) < 0.0 {
            replace_scalar(adjustments, "exposure", 0.0);
        }
    }

    // Do not pour a warm grade on a frame that is already orange, or a cool
    // grade on one that is already blue. A blue stage is the exception the
    // glam rescue above deliberately targets, so only tame *same-direction*
    // casts here.
    if stats.cast_rb > 0.16 {
        let temperature = adjustments["temperature"].as_f64().unwrap_or(0.0);
        if temperature > 0.0 {
            replace_scalar(adjustments, "temperature", temperature * 0.55);
        }
    } else if stats.cast_rb < -0.16 {
        let temperature = adjustments["temperature"].as_f64().unwrap_or(0.0);
        if temperature < 0.0 {
            replace_scalar(adjustments, "temperature", temperature * 0.55);
        }
    }
    if stats.cast_gm > 0.14 {
        let tint = adjustments["tint"].as_f64().unwrap_or(0.0);
        if tint > 0.0 {
            replace_scalar(adjustments, "tint", tint * 0.55);
        }
    } else if stats.cast_gm < -0.14 {
        let tint = adjustments["tint"].as_f64().unwrap_or(0.0);
        if tint < 0.0 {
            replace_scalar(adjustments, "tint", tint * 0.55);
        }
    }

    // Existing neon/laser frames need less extra colour, otherwise skin and
    // stage lights turn into flat primary colours.
    if stats.colorfulness > 0.78 || stats.saturation > 0.64 {
        for key in ["saturation", "vibrance"] {
            let value = adjustments[key].as_f64().unwrap_or(0.0);
            if value > 0.0 {
                replace_scalar(adjustments, key, value * 0.78);
            }
        }
        scale_group_saturation(adjustments, "colorGrading", 0.85);
        scale_group_saturation(adjustments, "hsl", 0.9);
    }
}

/// Reduces positive exposure/brightness by `amount` stops, taking it out of
/// brightness first (the artistic control) and only then exposure (which also
/// carries the rescue baseline).
fn reduce_positive_stops(adjustments: &mut Value, amount: f64) {
    if amount <= 0.0 {
        return;
    }
    let brightness = adjustments["brightness"].as_f64().unwrap_or(0.0);
    let from_brightness = brightness.max(0.0).min(amount);
    if from_brightness > 0.0 {
        replace_scalar(adjustments, "brightness", brightness - from_brightness);
    }
    let remaining = amount - from_brightness;
    if remaining > 0.0 {
        let exposure = adjustments["exposure"].as_f64().unwrap_or(0.0);
        if exposure > 0.0 {
            replace_scalar(adjustments, "exposure", (exposure - remaining).max(0.0));
        }
    }
}

/// The fully automatic pass: for every image, pick the best matching profile
/// from its content tags and apply it. Images below `min_score` fall back to
/// `fallback_profile_id` when provided, otherwise they are skipped.
#[tauri::command]
pub async fn auto_style_paths_with_ai(
    paths: Vec<String>,
    min_score: Option<f64>,
    fallback_profile_id: Option<String>,
    intensity: Option<f64>,
    app_handle: AppHandle,
) -> Result<AutoStyleSummary, String> {
    if paths.is_empty() {
        return Ok(AutoStyleSummary::default());
    }

    let profiles = all_style_profiles(&app_handle);
    let min_score = min_score.unwrap_or(0.12);
    let fallback = fallback_profile_id
        .as_ref()
        .and_then(|id| profiles.iter().find(|p| p.id == *id))
        .cloned();

    let total = paths.len();
    log::info!(
        "AI Style: auto pass over {} images (min score {:.2})",
        total,
        min_score
    );
    let _ = app_handle.emit(
        "style-apply-progress",
        json!({ "stage": "analyzing", "current": 0, "total": total }),
    );

    // Matching + per-image analysis + look adaptation all happen in one blocking
    // task: sidecar reads and 480 px JPEG decodes are cheap but must stay off
    // the GTK/async threads. Nothing here touches the GPU or the global rayon
    // pool, so it cannot deadlock with rendering.
    let task_handle = app_handle.clone();
    let profiles_for_task = profiles.clone();
    let (entries, names, counts, skipped) = tauri::async_runtime::spawn_blocking(move || {
        let mut entries = Vec::with_capacity(total);
        let mut names: HashMap<String, String> = HashMap::new();
        let mut counts: HashMap<String, usize> = HashMap::new();
        let mut skipped: Vec<String> = Vec::new();

        for (index, path) in paths.into_iter().enumerate() {
            // Emit before each match so the UI moves even for skipped frames.
            let _ = task_handle.emit(
                "style-apply-progress",
                json!({ "stage": "analyzing", "current": index, "total": total }),
            );
            let tags = tags_for_path(&path);
            let (_, sidecar_path) = crate::library::sidecars::parse_virtual_path(&path);
            let sidecar = crate::metadata::sidecar::load_sidecar(&sidecar_path);
            let stats = stats_for_path(&task_handle, &path);
            let scene = analyze_scene(&tags, stats.as_deref(), &sidecar.exif);
            // Untagged but measurable frames may still get a scene-based look
            // (night, concert, landscape); a completely unknown frame waits for
            // the user rather than receiving a random preset.
            let has_match = best_profile_for_tags(&tags, &profiles_for_task, min_score).is_some();
            let recommended = if has_match || scene.confidence >= 0.30 {
                recommend_candidates(&tags, &scene, &profiles_for_task, 1)
                    .into_iter()
                    .next()
                    .map(|(_, _, profile)| profile)
            } else {
                None
            };
            let chosen = recommended.or(fallback.as_ref());

            let Some(profile) = chosen else {
                skipped.push(path);
                continue;
            };

            names
                .entry(profile.id.clone())
                .or_insert_with(|| profile.name.clone());
            *counts.entry(profile.id.clone()).or_insert(0) += 1;

            let look_intensity = intensity.unwrap_or(profile.intensity).clamp(0.0, 100.0);
            let unedited = sidecar.adjustments.is_null();
            let auto_baseline = if unedited {
                auto_baseline_for_path(&path, &task_handle)
            } else {
                None
            };
            let adjustments = build_look_overlay(
                profile,
                Some(look_intensity),
                &tags,
                auto_baseline.as_ref(),
                stats.as_deref(),
            );
            entries.push((path, adjustments));
        }

        let _ = task_handle.emit(
            "style-apply-progress",
            json!({ "stage": "analyzing", "current": total, "total": total }),
        );
        (entries, names, counts, skipped)
    })
    .await
    .map_err(|error| format!("Style adaptation task failed: {error}"))?;

    let applied = counts.values().sum();
    apply_adjustments_to_paths_map(entries, app_handle).await?;

    log::info!(
        "AI Style: auto pass done, {} applied, {} skipped",
        applied,
        skipped.len()
    );

    let by_profile: Vec<ProfileUsage> = counts
        .into_iter()
        .map(|(profile_id, count)| {
            let profile_name = names
                .get(&profile_id)
                .cloned()
                .unwrap_or_else(|| profile_id.clone());
            ProfileUsage {
                profile_id,
                profile_name,
                count,
            }
        })
        .collect();

    Ok(AutoStyleSummary {
        applied,
        skipped,
        by_profile,
    })
}

/// A copy of one sidecar taken immediately before an AI Style/Cull apply, so a
/// batch write can be reverted from the "Undo" action in the toast.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SidecarSnapshot {
    pub sidecar_path: String,
    /// `None` means the file did not exist before the apply; undo removes it.
    pub contents: Option<String>,
}

#[tauri::command]
pub fn snapshot_sidecars(paths: Vec<String>) -> Vec<SidecarSnapshot> {
    let mut seen = std::collections::HashSet::new();
    let mut snapshots = Vec::with_capacity(paths.len());
    for path in paths {
        let (_, sidecar_path) = crate::library::sidecars::parse_virtual_path(&path);
        let sidecar_path = sidecar_path.to_string_lossy().to_string();
        if !seen.insert(sidecar_path.clone()) {
            continue;
        }
        let contents = fs::read_to_string(&sidecar_path).ok();
        snapshots.push(SidecarSnapshot {
            sidecar_path,
            contents,
        });
    }
    snapshots
}

#[tauri::command]
pub fn restore_sidecars(snapshots: Vec<SidecarSnapshot>) -> Result<(), String> {
    for snapshot in snapshots {
        let path = PathBuf::from(&snapshot.sidecar_path);
        match snapshot.contents {
            Some(contents) => fs::write(&path, contents)
                .map_err(|error| format!("Could not restore {}: {error}", path.display()))?,
            None => {
                if path.exists() {
                    fs::remove_file(&path)
                        .map_err(|error| format!("Could not remove {}: {error}", path.display()))?;
                }
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn match_score_counts_shared_tags() {
        let profile = StyleProfile {
            id: "p".into(),
            name: "p".into(),
            detect_tags: vec!["concert".into(), "guitarist".into(), "stage".into()],
            subject: None,
            adjustments: json!({}),
            lut: None,
            intensity: 100.0,
            built_in: false,
            description: None,
        };

        let tags = vec![
            "Concert".to_string(),
            "STAGE".to_string(),
            "crowd".to_string(),
        ];
        let (score, matched) = match_score(&tags, &profile);
        // Two matches, but both are generic ("concert", "stage") so they count
        // half; the only specific tag ("guitarist") did not match.
        // denom = 1 specific + 2 generic * 0.5 = 2.0, weight = 0.5 + 0.5 = 1.0
        assert!((score - 0.5).abs() < 1e-9);
        assert_eq!(matched.len(), 2);

        let no_tags: Vec<String> = vec![];
        assert_eq!(match_score(&no_tags, &profile).0, 0.0);
    }

    fn profile_with_tags(id: &str, tags: &[&str]) -> StyleProfile {
        StyleProfile {
            id: id.into(),
            name: id.into(),
            detect_tags: tags.iter().map(|tag| (*tag).to_string()).collect(),
            subject: None,
            adjustments: json!({}),
            lut: None,
            intensity: 100.0,
            built_in: true,
            description: None,
        }
    }

    #[test]
    fn specific_tags_pick_the_right_variant() {
        let metal = profile_with_tags(
            "metal",
            &["guitarist", "metal concert", "concert", "stage", "musician"],
        );
        let warm = profile_with_tags(
            "warm",
            &[
                "saxophone",
                "acoustic concert",
                "concert",
                "stage",
                "musician",
            ],
        );

        // A concert photo with a saxophone should not be treated as a metal show.
        let tags = vec![
            "concert".to_string(),
            "saxophone".to_string(),
            "singer".to_string(),
        ];
        let (metal_score, _) = match_score(&tags, &metal);
        let (warm_score, _) = match_score(&tags, &warm);
        assert!(warm_score > metal_score, "{warm_score} <= {metal_score}");

        // ...while a guitarist photo prefers the metal look.
        let tags = vec!["concert".to_string(), "guitarist".to_string()];
        let (metal_score, _) = match_score(&tags, &metal);
        let (warm_score, _) = match_score(&tags, &warm);
        assert!(metal_score > warm_score, "{metal_score} <= {warm_score}");
    }

    #[test]
    fn dangerous_exposure_is_clamped() {
        let mut profile = profile_with_tags("p", &[]);
        profile.adjustments = json!({ "exposure": 6.0, "contrast": 400.0 });

        let adjustments = profile_to_adjustments(&profile, None);
        assert_eq!(adjustments["exposure"], json!(2.0));
        assert_eq!(adjustments["contrast"], json!(100.0));
    }

    #[test]
    fn brightness_is_clamped_to_the_editor_stop_range() {
        let mut profile = profile_with_tags("p", &[]);
        profile.adjustments = json!({ "brightness": -7.0 });

        let adjustments = profile_to_adjustments(&profile, None);
        // -7 stops would black out the photo; the editor's slider stops at -5.
        assert_eq!(adjustments["brightness"], json!(-5.0));
    }

    #[test]
    fn unresolved_lut_is_ignored() {
        let mut profile = profile_with_tags("p", &[]);
        profile.lut = Some(StyleProfileLut {
            name: "missing".into(),
            path: String::new(),
            is_built_in: true,
            intensity: 40.0,
        });

        let adjustments = profile_to_adjustments(&profile, None);
        // The look falls back to its grading and explicitly disables any LUT
        // left on the photo by a previous edit.
        assert_eq!(adjustments["lutPath"], json!(""));
        assert_eq!(adjustments["lutIntensity"], json!(0.0));
    }

    #[test]
    fn look_without_lut_clears_the_previous_lut() {
        let mut profile = profile_with_tags("p", &[]);
        profile.lut = None;
        let overlay = profile_to_adjustments(&profile, None);
        let mut base = json!({
            "lutPath": "/tmp/old.cube",
            "lutName": "old",
            "lutIntensity": 80.0,
        });
        crate::library::sidecars::merge_adjustments_value(&mut base, &overlay);
        assert_eq!(base["lutPath"], json!(""));
        assert_eq!(base["lutName"], json!(""));
        assert_eq!(base["lutIntensity"], json!(0.0));
    }

    #[test]
    fn intensity_scales_lut_blend() {
        let mut profile = profile_with_tags("p", &[]);
        profile.lut = Some(StyleProfileLut {
            name: "test".into(),
            path: "/tmp/test.cube".into(),
            is_built_in: true,
            intensity: 60.0,
        });

        let adjustments = profile_to_adjustments(&profile, Some(50.0));
        assert_eq!(adjustments["lutIntensity"], json!(30.0));

        let adjustments = profile_to_adjustments(&profile, Some(0.0));
        assert_eq!(adjustments["lutIntensity"], json!(0.0));
    }

    #[test]
    fn zero_intensity_does_not_overwrite_the_current_edit() {
        let mut profile = profile_with_tags("p", &[]);
        profile.adjustments = json!({
            "contrast": 40.0,
            "shadows": -20.0,
            "lutPath": "/tmp/look.cube",
            "lutName": "look",
            "lutIntensity": 60.0,
        });
        let overlay = build_look_overlay(&profile, Some(0.0), &[], None, None);
        assert!(
            overlay.as_object().is_some_and(|object| object.is_empty()),
            "0 % intensity must not write any key: {overlay}"
        );
    }

    #[test]
    fn unedited_dark_photo_compensates_for_a_moody_look() {
        let mut profile = profile_with_tags("p", &[]);
        profile.adjustments = json!({
            "brightness": -0.7,
            "shadows": -7.0,
            "blacks": -18.0,
            "contrast": 26.0,
        });
        let baseline = json!({
            "exposure": 0.55,
            "shadows": 26.2,
            "whites": -15.6,
            "highlights": 0.0,
            "blacks": 0.0,
        });
        let overlay = build_look_overlay(&profile, Some(100.0), &[], Some(&baseline), None);
        let exposure = overlay["exposure"].as_f64().unwrap();
        let shadows = overlay["shadows"].as_f64().unwrap();
        assert!(
            (exposure - 1.81).abs() < 0.02,
            "expected the auto baseline plus a stop of compensation, got {exposure}"
        );
        assert!(
            shadows > 29.0,
            "expected the crushed shadows to be lifted, got {shadows}"
        );
    }

    #[test]
    fn snapshot_and_restore_sidecars_round_trip() {
        let dir = std::env::temp_dir().join(format!("rr-sidecar-snapshot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let image = dir.join("test.raf");
        std::fs::write(&image, b"raw").unwrap();
        let sidecar = crate::metadata::sidecar::get_primary_sidecar_path(&image);
        std::fs::write(&sidecar, "{\"flag\":\"pick\"}").unwrap();

        let snapshots = snapshot_sidecars(vec![image.to_string_lossy().to_string()]);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(
            snapshots[0].contents.as_deref(),
            Some("{\"flag\":\"pick\"}")
        );

        std::fs::write(&sidecar, "{\"flag\":\"reject\"}").unwrap();
        restore_sidecars(snapshots).unwrap();
        assert_eq!(
            std::fs::read_to_string(&sidecar).unwrap(),
            "{\"flag\":\"pick\"}"
        );

        // Undoing an apply that created a brand-new sidecar removes it again.
        std::fs::remove_file(&sidecar).unwrap();
        let empty = snapshot_sidecars(vec![image.to_string_lossy().to_string()]);
        assert!(empty[0].contents.is_none());
        std::fs::write(&sidecar, "{}").unwrap();
        restore_sidecars(empty).unwrap();
        assert!(!sidecar.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn builtin_profiles_are_sane_and_distinct() {
        let profiles = builtin_style_profiles();
        assert!(profiles.len() >= 14);

        let mut ids = std::collections::HashSet::new();
        for profile in &profiles {
            assert!(
                ids.insert(profile.id.clone()),
                "duplicate id {}",
                profile.id
            );
            assert!(
                !profile.detect_tags.is_empty(),
                "{} has no tags",
                profile.id
            );

            let adjustments = profile_to_adjustments(profile, None);
            let exposure = adjustments["exposure"].as_f64().unwrap_or(0.0);
            assert!(
                exposure.abs() <= 0.5,
                "{} bakes in {exposure} EV",
                profile.id
            );

            // Every look must do more than nudge one slider: a LUT or a real
            // grading stack (HSL/curves/colour grading).
            let has_grading = adjustments.get("hsl").is_some()
                || adjustments.get("curves").is_some()
                || adjustments.get("colorGrading").is_some();
            assert!(has_grading, "{} has no grading", profile.id);
        }
    }

    #[test]
    fn intensity_scales_scalars_and_flattens_curves() {
        let profile = StyleProfile {
            id: "p".into(),
            name: "p".into(),
            detect_tags: vec![],
            subject: None,
            adjustments: json!({
                "contrast": 20.0,
                "curves": { "luma": [ {"x":0,"y":0}, {"x":255,"y":200} ] },
                "hsl": { "reds": { "saturation": 10.0 } }
            }),
            lut: None,
            intensity: 100.0,
            built_in: false,
            description: None,
        };

        let scaled = profile_to_adjustments(&profile, Some(50.0));
        assert_eq!(scaled["contrast"], json!(10.0));
        assert_eq!(scaled["hsl"]["reds"]["saturation"], json!(5.0));
        // Curve y moves halfway back toward identity: 200 -> 227.5
        let y = scaled["curves"]["luma"][1]["y"].as_f64().unwrap();
        assert!((y - 227.5).abs() < 1e-6);
    }

    #[test]
    fn sample_curve_interpolates() {
        let points = json!([{"x":0,"y":0},{"x":100,"y":50},{"x":255,"y":255}]);
        let arr = points.as_array().unwrap();
        assert!((sample_curve_y(arr, 50.0).unwrap() - 25.0).abs() < 1e-6);
        assert!(
            (sample_curve_y(arr, 200.0).unwrap() - (50.0 + (255.0 - 50.0) * (100.0 / 155.0))).abs()
                < 1e-6
        );
    }

    #[test]
    fn derived_profile_averages_scalars() {
        let stats = LookStats::default();
        let mut stats = stats;
        stats.add_scalar("contrast", 10.0);
        stats.add_scalar("contrast", 20.0);
        stats.add_curve(
            "curves.luma",
            [0.0, 32.0, 64.0, 96.0, 128.0, 160.0, 192.0, 224.0, 255.0],
        );

        let adjustments = build_adjustments_from_stats(&stats);
        assert_eq!(adjustments["contrast"], json!(15.0));
        let curve = adjustments["curves"]["luma"].as_array().unwrap();
        assert_eq!(curve.len(), CURVE_GRID.len());
        assert_eq!(curve[0]["x"], json!(0.0));
    }

    #[test]
    fn real_clip_tags_choose_a_concert_look() {
        // Top-10 tags that the real CLIP model produced for ten frames from the
        // test concert (see `tagging::real_clip::real_concert_tags`). This is
        // the end-to-end contract: real tagger output -> sensible look.
        let frames: &[&[&str]] = &[
            &[
                "club concert",
                "performer",
                "live concert",
                "concert",
                "rock concert",
                "singer",
                "gig",
                "vocalist",
                "acoustic concert",
                "open air concert",
            ],
            &[
                "club concert",
                "live music",
                "rock band",
                "live concert",
                "gig",
                "concert",
                "band",
                "rock concert",
                "performer",
                "microphone stand",
            ],
            &[
                "bass guitar",
                "bassist",
                "guitarist",
                "live music",
                "rock band",
                "gig",
                "rock concert",
                "electric guitar",
                "guitar",
                "club concert",
            ],
            &[
                "vocalist",
                "club concert",
                "singer",
                "live concert",
                "performer",
                "live music",
                "bassist",
                "gig",
                "concert",
                "acoustic concert",
            ],
            &[
                "rock concert",
                "club concert",
                "live music",
                "gig",
                "rock band",
                "band",
                "live concert",
                "bass guitar",
                "metal concert",
                "headbanging",
            ],
            &[
                "performer",
                "vocalist",
                "club concert",
                "microphone",
                "singer",
                "live concert",
                "microphone stand",
                "concert",
                "acoustic concert",
                "live music",
            ],
            &[
                "club concert",
                "live music",
                "live concert",
                "rock band",
                "stage lighting",
                "gig",
                "rock concert",
                "band",
                "concert",
                "stage lights",
            ],
            &[
                "club concert",
                "live music",
                "stage lighting",
                "microphone stand",
                "stage lights",
                "acoustic concert",
                "gig",
                "live concert",
                "in-ear monitor",
                "bassist",
            ],
            &[
                "live music",
                "club concert",
                "gig",
                "live concert",
                "rock concert",
                "stage lights",
                "acoustic concert",
                "stage lighting",
                "band",
                "rock band",
            ],
            &[
                "motion blur",
                "dancing",
                "club concert",
                "rehearsal",
                "bokeh",
                "depth of field",
                "stage lighting",
                "performer",
                "gig",
                "backstage",
            ],
        ];
        let profiles = builtin_style_profiles();

        for tags in frames {
            let tags: Vec<String> = tags.iter().map(|tag| tag.to_string()).collect();
            let (score, matched, profile) = best_profile_for_tags(&tags, &profiles, 0.12)
                .unwrap_or_else(|| panic!("no look matched {tags:?}"));
            println!(
                "{} -> {} ({:.2}, {:?})",
                tags.first().map(String::as_str).unwrap_or(""),
                profile.id,
                score,
                matched
            );
            assert!(
                profile.id.starts_with("builtin-concert") || profile.id == "builtin-festival-pop",
                "{} matched the non-concert look {} ({matched:?})",
                tags.join(", "),
                profile.id
            );
        }
    }

    #[test]
    fn learned_hues_use_a_circular_mean() {
        // 350° and 10° are 20° apart, not 180°.
        let mut stats = LookStats::default();
        for hue in [350.0, 10.0, 355.0, 5.0] {
            stats.add_scalar("colorGrading.highlights.hue", hue);
        }
        let adjustments = build_adjustments_from_stats(&stats);
        let hue = adjustments["colorGrading"]["highlights"]["hue"]
            .as_f64()
            .unwrap();
        assert!(hue < 10.0 || hue > 350.0, "wrapped hue was {hue}");

        // Hues pointing in opposite directions have no meaningful average, so
        // the learned look must not invent a tint.
        let mut scattered = LookStats::default();
        for hue in [0.0, 180.0, 0.0, 180.0] {
            scattered.add_scalar("colorGrading.shadows.hue", hue);
        }
        let adjustments = build_adjustments_from_stats(&scattered);
        assert!(adjustments["colorGrading"].get("shadows").is_none());
    }

    fn adapt_profile() -> StyleProfile {
        StyleProfile {
            id: "builtin-portrait-natural".into(),
            name: "portrait".into(),
            detect_tags: vec!["portrait".into()],
            subject: None,
            adjustments: json!({}),
            lut: None,
            intensity: 100.0,
            built_in: true,
            description: None,
        }
    }

    fn look_inputs() -> Value {
        json!({
            "exposure": 0.0,
            "highlights": -10.0,
            "shadows": 10.0,
            "whites": 0.0,
            "blacks": 0.0,
            "contrast": 0.0,
            "saturation": 12.0,
            "vibrance": 10.0,
            "clarity": 12.0,
            "structure": 12.0,
            "sharpness": 20.0,
            "vignetteAmount": -10.0,
        })
    }

    #[test]
    fn dark_photo_gets_a_positive_exposure_lift() {
        let stats = PhotoStats {
            luma_median: 0.10,
            luma_p05: 0.004,
            luma_p95: 0.45,
            contrast: 0.10,
            shadow_clip: 0.03,
            ..PhotoStats::default()
        };
        let mut adjustments = look_inputs();
        adapt_look_to_photo(&mut adjustments, &adapt_profile(), &stats, &[]);
        assert!(adjustments["exposure"].as_f64().unwrap() > 0.3);
        // Crushed shadows are lifted too.
        assert!(adjustments["shadows"].as_f64().unwrap() > 10.0);
    }

    #[test]
    fn concert_look_preserves_an_already_usable_exposure() {
        // Real concert previews sit around 0.15-0.20 median. The range model
        // must leave them alone instead of milking them to mid-grey.
        let profile = builtin_style_profiles()
            .into_iter()
            .find(|profile| profile.id == "builtin-concert-dark")
            .unwrap();
        let before = profile_to_adjustments(&profile, Some(100.0));
        for median in [0.11, 0.145, 0.17, 0.22, 0.30, 0.45] {
            let stats = PhotoStats {
                luma_median: median,
                luma_p05: median * 0.2,
                luma_p95: (median * 2.5).min(0.9),
                contrast: 0.18,
                ..PhotoStats::default()
            };
            let mut after = before.clone();
            adapt_look_to_photo(&mut after, &profile, &stats, &[]);
            assert_eq!(
                after["exposure"].as_f64().unwrap_or(0.0),
                before["exposure"].as_f64().unwrap_or(0.0),
                "median {median} should keep its exposure"
            );
        }
    }

    #[test]
    fn nearly_black_concert_frame_gets_a_bounded_lift() {
        let profile = builtin_style_profiles()
            .into_iter()
            .find(|profile| profile.id == "builtin-concert-dark")
            .unwrap();
        let before = profile_to_adjustments(&profile, Some(100.0));
        let stats = PhotoStats {
            luma_median: 0.03,
            luma_p05: 0.002,
            luma_p95: 0.20,
            ..PhotoStats::default()
        };
        let mut after = before.clone();
        adapt_look_to_photo(&mut after, &profile, &stats, &[]);
        let delta =
            after["exposure"].as_f64().unwrap_or(0.0) - before["exposure"].as_f64().unwrap_or(0.0);
        assert!(delta > 0.2 && delta <= 0.6, "{delta}");
    }

    #[test]
    fn clipped_highlights_block_a_positive_lift_and_are_recovered() {
        let stats = PhotoStats {
            luma_median: 0.12,
            luma_p95: 0.99,
            highlight_clip: 0.10,
            contrast: 0.14,
            ..PhotoStats::default()
        };
        let mut adjustments = look_inputs();
        adapt_look_to_photo(&mut adjustments, &adapt_profile(), &stats, &[]);
        // A quarter of the (large) lift still keeps it modest.
        assert!(adjustments["exposure"].as_f64().unwrap() <= 0.3);
        assert!(adjustments["highlights"].as_f64().unwrap() < -10.0);
        assert!(adjustments["whites"].as_f64().unwrap() < 0.0);
    }

    #[test]
    fn already_vivid_photos_reduce_saturation_and_lut_blend() {
        let mut profile = adapt_profile();
        profile.lut = Some(StyleProfileLut {
            name: "Kodak".into(),
            path: "/tmp/kodak.cube".into(),
            is_built_in: true,
            intensity: 60.0,
        });
        let stats = PhotoStats {
            saturation: 0.80,
            colorfulness: 0.90,
            contrast: 0.18,
            ..PhotoStats::default()
        };
        let mut adjustments = look_inputs();
        adjustments["lutIntensity"] = json!(60.0);
        adapt_look_to_photo(&mut adjustments, &profile, &stats, &[]);
        assert!(adjustments["saturation"].as_f64().unwrap() < 12.0);
        assert!(adjustments["vibrance"].as_f64().unwrap() < 10.0);
        assert!(adjustments["lutIntensity"].as_f64().unwrap() < 60.0);
    }

    #[test]
    fn high_iso_reduces_crunch_and_adds_noise_reduction() {
        let stats = PhotoStats {
            iso: Some(12800),
            noise: 0.75,
            contrast: 0.18,
            ..PhotoStats::default()
        };
        let mut adjustments = look_inputs();
        adapt_look_to_photo(&mut adjustments, &adapt_profile(), &stats, &[]);
        assert!(adjustments["clarity"].as_f64().unwrap() < 12.0);
        assert!(adjustments["sharpness"].as_f64().unwrap() < 20.0);
        assert!(adjustments["lumaNoiseReduction"].as_f64().unwrap() > 0.0);
    }

    #[test]
    fn histogram_guard_pulls_back_a_bright_air_or_vivid_variation() {
        let stats = PhotoStats {
            luma_median: 0.68,
            luma_p05: 0.12,
            luma_p95: 0.99,
            highlight_clip: 0.08,
            contrast: 0.2,
            ..PhotoStats::default()
        };
        let mut adjustments = json!({
            "exposure": 0.4,
            "brightness": 0.3,
            "highlights": 5.0,
            "whites": 8.0,
        });
        enforce_histogram_safety(&mut adjustments, &stats);
        assert_eq!(adjustments["exposure"].as_f64().unwrap(), 0.0);
        assert_eq!(adjustments["brightness"].as_f64().unwrap(), 0.0);
        assert_eq!(adjustments["whites"].as_f64().unwrap(), 0.0);
        assert_eq!(adjustments["highlights"].as_f64().unwrap(), 0.0);
    }

    #[test]
    fn histogram_guard_does_not_crush_an_already_dark_frame_further() {
        let stats = PhotoStats {
            luma_median: 0.03,
            luma_p05: 0.001,
            luma_p95: 0.20,
            shadow_clip: 0.20,
            contrast: 0.1,
            ..PhotoStats::default()
        };
        let mut adjustments = json!({
            "exposure": -0.2,
            "shadows": -10.0,
            "blacks": -12.0,
        });
        enforce_histogram_safety(&mut adjustments, &stats);
        assert!(
            adjustments["exposure"].as_f64().unwrap() > 0.0,
            "a near-black frame needs a small rescue, not a Negative-style crush"
        );
        assert_eq!(adjustments["shadows"].as_f64().unwrap(), 0.0);
        assert_eq!(adjustments["blacks"].as_f64().unwrap(), 0.0);
    }

    #[test]
    fn histogram_guard_avoids_double_casts_and_neon_saturation() {
        let stats = PhotoStats {
            cast_rb: 0.30,
            cast_gm: 0.20,
            saturation: 0.70,
            colorfulness: 0.90,
            ..PhotoStats::default()
        };
        let mut adjustments = json!({
            "temperature": 20.0,
            "tint": 10.0,
            "saturation": 30.0,
            "vibrance": 20.0,
            "colorGrading": {
                "shadows": { "hue": 210.0, "saturation": 20.0, "luminance": 0.0 },
                "midtones": { "hue": 0.0, "saturation": 0.0, "luminance": 0.0 },
                "highlights": { "hue": 38.0, "saturation": 20.0, "luminance": 0.0 }
            },
            "hsl": {
                "reds": { "hue": 0.0, "saturation": 20.0, "luminance": 0.0 }
            }
        });
        enforce_histogram_safety(&mut adjustments, &stats);
        assert!(adjustments["temperature"].as_f64().unwrap() < 20.0);
        assert!(adjustments["tint"].as_f64().unwrap() < 10.0);
        assert!(adjustments["saturation"].as_f64().unwrap() < 30.0);
        assert!(adjustments["vibrance"].as_f64().unwrap() < 20.0);
        assert!(
            adjustments["colorGrading"]["shadows"]["saturation"]
                .as_f64()
                .unwrap()
                < 20.0
        );
    }

    #[test]
    fn warm_neutral_photo_gets_a_conservative_cooling_correction() {
        let stats = PhotoStats {
            cast_rb: 0.20,
            colorfulness: 0.20,
            saturation: 0.30,
            contrast: 0.18,
            ..PhotoStats::default()
        };
        let mut adjustments = look_inputs();
        adapt_look_to_photo(&mut adjustments, &adapt_profile(), &stats, &[]);
        let temperature = adjustments["temperature"].as_f64().unwrap();
        assert!(temperature < 0.0 && temperature >= -6.0, "{temperature}");
    }

    #[test]
    fn glam_look_warms_a_blue_stage_frame_but_not_a_neutral_one() {
        let profile = crate::prompt_style::generate_candidates(
            "Make it 50s style portrait concert with Freddy Mercury style, queen",
        )
        .unwrap()
        .remove(0);
        let before = profile_to_adjustments(&profile, None);

        let blue_stats = PhotoStats {
            cast_rb: -0.15,
            luma_median: 0.12,
            luma_p05: 0.02,
            luma_p95: 0.50,
            contrast: 0.18,
            saturation: 0.40,
            ..PhotoStats::default()
        };
        let mut blue = before.clone();
        adapt_look_to_photo(&mut blue, &profile, &blue_stats, &[]);

        let neutral_stats = PhotoStats {
            cast_rb: 0.0,
            luma_median: 0.30,
            luma_p05: 0.05,
            luma_p95: 0.70,
            contrast: 0.18,
            saturation: 0.40,
            ..PhotoStats::default()
        };
        let mut neutral = before.clone();
        adapt_look_to_photo(&mut neutral, &profile, &neutral_stats, &[]);

        let blue_temp = blue["temperature"].as_f64().unwrap();
        let neutral_temp = neutral["temperature"].as_f64().unwrap();
        assert!(
            blue_temp > neutral_temp + 10.0,
            "blue stage should get a real warm rescue: {blue_temp} vs {neutral_temp}"
        );
        let blue_brightness = blue["brightness"].as_f64().unwrap();
        let neutral_brightness = neutral["brightness"].as_f64().unwrap();
        assert!(
            blue_brightness > neutral_brightness,
            "a low-key stage frame needs a little more light"
        );
        assert!(
            blue_brightness <= 0.5,
            "brightness is in stops: a rescue must not turn into a 1+ EV lift ({blue_brightness})"
        );
        let blue_sat = blue["hsl"]["blues"]["saturation"].as_f64().unwrap();
        let neutral_sat = neutral["hsl"]["blues"]["saturation"].as_f64().unwrap();
        assert!(
            blue_sat < neutral_sat - 5.0,
            "the blue wash should be pulled back further: {blue_sat} vs {neutral_sat}"
        );
    }
}

/// Real-library smoke test. Not part of CI (it needs the local photos), run with:
///
/// ```text
/// cargo test --lib real_library_adaptation -- --ignored --nocapture
/// ```
///
/// It walks the concert folder, finds the cached 480 px previews that AI Style
/// would analyse, and checks that the adapted looks stay sane on real frames
/// (dark stage, clipping highlights, neon). Override the location with
/// `RAPIDRAW_PHOTOS_DIR` / `RAPIDRAW_THUMB_CACHE` and the sample size with
/// `RAPIDRAW_LIMIT`.
#[cfg(test)]
mod real_photos {
    use super::*;
    use crate::metadata::sidecar::ImageMetadata;
    use crate::photo_analysis::PhotoStats;
    use std::path::{Path, PathBuf};

    pub(super) fn real_photos_dir() -> PathBuf {
        std::env::var("RAPIDRAW_PHOTOS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                PathBuf::from(std::env::var("HOME").unwrap_or_default())
                    .join("Pictures/The Catch 22s - BBF - 16.10.2026.")
            })
    }

    pub(super) fn thumb_cache_dirs() -> Vec<PathBuf> {
        if let Ok(dir) = std::env::var("RAPIDRAW_THUMB_CACHE") {
            return vec![PathBuf::from(dir)];
        }
        let home = std::env::var("HOME").unwrap_or_default();
        let cache_root = PathBuf::from(home).join(".cache");
        let mut dirs = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&cache_root) {
            for entry in entries.flatten() {
                let path = entry.path().join("thumbnails");
                if path.is_dir() {
                    dirs.push(path);
                }
            }
        }
        dirs.sort();
        dirs
    }

    fn parse_iso(exif: &Option<std::collections::HashMap<String, String>>) -> Option<u32> {
        exif.as_ref().and_then(|exif| {
            [
                "PhotographicSensitivity",
                "ISOSpeedRatings",
                "ISOSpeed",
                "ISO",
            ]
            .iter()
            .find_map(|key| exif.get(*key))
            .and_then(|value| {
                value
                    .chars()
                    .filter(|character| character.is_ascii_digit())
                    .collect::<String>()
                    .parse::<u32>()
                    .ok()
            })
        })
    }

    fn resolve_test_luts(profiles: &mut [StyleProfile]) {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/film_luts");
        let entries =
            crate::adjustments::lut_processing::list_luts_in_dir(&dir, true).unwrap_or_default();
        for profile in profiles {
            if let Some(lut) = profile.lut.as_mut()
                && lut.path.is_empty()
                && let Some(entry) = entries.iter().find(|entry| entry.name == lut.name)
            {
                lut.path = entry.path.clone();
            }
        }
    }

    fn percentile(sorted: &[f64], fraction: f64) -> f64 {
        if sorted.is_empty() {
            return f64::NAN;
        }
        let index = ((sorted.len() - 1) as f64 * fraction).round() as usize;
        sorted[index.min(sorted.len() - 1)]
    }

    fn summarize(name: &str, mut values: Vec<f64>) {
        values.sort_by(|a, b| a.partial_cmp(b).unwrap());
        println!(
            "  {name:<18} min {:.3}  p10 {:.3}  p50 {:.3}  p90 {:.3}  max {:.3}",
            percentile(&values, 0.0),
            percentile(&values, 0.10),
            percentile(&values, 0.50),
            percentile(&values, 0.90),
            percentile(&values, 1.0),
        );
    }

    #[test]
    #[ignore = "needs the local photo library"]
    fn real_library_adaptation() {
        let photos_dir = real_photos_dir();
        let thumb_dirs = thumb_cache_dirs();
        let limit: usize = std::env::var("RAPIDRAW_LIMIT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(250);

        if !photos_dir.exists() || thumb_dirs.is_empty() {
            eprintln!(
                "skipping: {} or no thumbnail cache under ~/.cache",
                photos_dir.display()
            );
            return;
        }

        let mut sidecars: Vec<PathBuf> = walkdir::WalkDir::new(&photos_dir)
            .max_depth(2)
            .into_iter()
            .filter_map(Result::ok)
            .map(|entry| entry.into_path())
            .filter(|path| path.to_string_lossy().ends_with(".rrdata"))
            .collect();
        sidecars.sort();

        let mut samples: Vec<(PathBuf, PhotoStats, String)> = Vec::new();
        let mut missing = 0usize;
        let mut default_previews = 0usize;
        for sidecar in sidecars.iter().take(limit) {
            let raf = PathBuf::from(sidecar.to_string_lossy().trim_end_matches(".rrdata"));
            if !raf.exists() {
                continue;
            }
            let Ok(content) = std::fs::read_to_string(sidecar) else {
                continue;
            };
            let Ok(metadata) = serde_json::from_str::<ImageMetadata>(&content) else {
                continue;
            };
            let adjustments = serde_json::to_vec(&metadata.adjustments).unwrap_or_default();
            let raf_str = raf.to_string_lossy().into_owned();
            // Mirror the production lookup: prefer the untouched render, then
            // fall back to the camera preview for graded files.
            let settings = crate::app::settings::AppSettings::default();
            let find_small = |bytes: &[u8]| -> Option<PathBuf> {
                let hash = crate::library::thumbnails::compute_thumbnail_cache_hash(
                    &raf_str, bytes, &settings,
                )?;
                thumb_dirs
                    .iter()
                    .map(|dir| dir.join(format!("{hash}_small.jpg")))
                    .find(|candidate| candidate.exists())
            };
            let untouched = find_small(br#"{}"#).or_else(|| {
                let reset =
                    serde_json::to_vec(&crate::render::adjustment_utils::default_adjustments(&raf))
                        .unwrap_or_default();
                find_small(&reset)
            });
            let iso = parse_iso(&metadata.exif);
            let edited = metadata
                .adjustments
                .as_object()
                .map(|object| !object.is_empty())
                .unwrap_or(false);
            let stats_source = if let Some(untouched) = untouched {
                default_previews += 1;
                crate::photo_analysis::analyze_thumbnail_cached(&untouched, iso)
                    .map(|stats| (*stats).clone())
            } else if edited {
                let preview = std::fs::read(&raf).ok().and_then(|bytes| {
                    crate::decode::image_loader::safe_embedded_preview_fallback(&bytes, &raf_str)
                });
                preview.map(|preview| {
                    default_previews += 1;
                    crate::photo_analysis::analyze_image(&preview, iso)
                })
            } else {
                find_small(&adjustments).and_then(|current| {
                    crate::photo_analysis::analyze_thumbnail_cached(&current, iso)
                        .map(|stats| (*stats).clone())
                })
            };
            let Some(stats) = stats_source else {
                missing += 1;
                continue;
            };
            samples.push((raf, stats, String::new()));
        }

        println!(
            "\nreal photos: {} analysed, {} from the unedited render, {} thumbnails missing (of {} sidecars)",
            samples.len(),
            default_previews,
            missing,
            sidecars.len().min(limit)
        );
        assert!(
            samples.len() >= 10,
            "expected at least 10 real thumbnails to analyse, got {}",
            samples.len()
        );

        println!("\nmeasured photo stats:");
        summarize(
            "median luma",
            samples.iter().map(|(_, s, _)| s.luma_median).collect(),
        );
        summarize(
            "p05 luma",
            samples.iter().map(|(_, s, _)| s.luma_p05).collect(),
        );
        summarize(
            "p95 luma",
            samples.iter().map(|(_, s, _)| s.luma_p95).collect(),
        );
        summarize(
            "contrast",
            samples.iter().map(|(_, s, _)| s.contrast).collect(),
        );
        summarize(
            "shadow clip",
            samples.iter().map(|(_, s, _)| s.shadow_clip).collect(),
        );
        summarize(
            "highlight clip",
            samples.iter().map(|(_, s, _)| s.highlight_clip).collect(),
        );
        summarize(
            "saturation",
            samples.iter().map(|(_, s, _)| s.saturation).collect(),
        );
        summarize(
            "colourfulness",
            samples.iter().map(|(_, s, _)| s.colorfulness).collect(),
        );
        summarize(
            "cast R-B",
            samples.iter().map(|(_, s, _)| s.cast_rb).collect(),
        );
        let isos: Vec<f64> = samples
            .iter()
            .filter_map(|(_, s, _)| s.iso.map(|iso| iso as f64))
            .collect();
        summarize("ISO", isos);

        println!("\nfirst frames:");
        for (path, stats, _) in samples.iter().take(8) {
            println!(
                "  {:<18} med {:.2} p95 {:.2} clip {:.3}/{:.3} sat {:.2} col {:.2} cast {:+.2} iso {}",
                path.file_name().unwrap().to_string_lossy(),
                stats.luma_median,
                stats.luma_p95,
                stats.shadow_clip,
                stats.highlight_clip,
                stats.saturation,
                stats.colorfulness,
                stats.cast_rb,
                stats
                    .iso
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "-".into()),
            );
        }

        let mut profiles = builtin_style_profiles();
        // Prompt-generated looks share the same adaptation path, so exercise
        // them on every real frame too.
        profiles.extend(
            crate::prompt_style::generate_candidates("moody teal and orange concert, subtle grain")
                .expect("generate concert looks"),
        );
        profiles.extend(
            crate::prompt_style::generate_candidates("warm airy wedding, Portra 400")
                .expect("generate wedding looks"),
        );
        profiles.extend(
            crate::prompt_style::generate_candidates("black and white concert")
                .expect("generate monochrome looks"),
        );
        resolve_test_luts(&mut profiles);

        for profile in profiles.iter().filter(|profile| {
            matches!(
                profile.id.as_str(),
                "builtin-concert-dark"
                    | "builtin-concert-warm"
                    | "builtin-concert-neon"
                    | "builtin-concert-mono"
                    | "builtin-portrait-natural"
                    | "builtin-cinematic"
            )
        }) {
            let mut exposure_deltas = Vec::new();
            let mut highlights = Vec::new();
            let mut shadows = Vec::new();
            let mut saturations = Vec::new();
            let mut luts = Vec::new();

            for (_, stats, _) in &samples {
                let base = profile_to_adjustments(profile, Some(100.0));
                let mut adapted = base.clone();
                adapt_look_to_photo(&mut adapted, profile, stats, &[]);

                let delta = adapted["exposure"].as_f64().unwrap_or(0.0)
                    - base["exposure"].as_f64().unwrap_or(0.0);
                assert!(
                    delta.is_finite() && delta.abs() <= 1.05,
                    "{}: {delta}",
                    profile.id
                );

                // Highlights may only be pulled down, shadows only lifted.
                let base_highlights = base["highlights"].as_f64().unwrap_or(0.0);
                let adapted_highlights = adapted["highlights"].as_f64().unwrap_or(0.0);
                assert!(
                    adapted_highlights <= base_highlights + 1e-6,
                    "{}: highlights went up",
                    profile.id
                );
                let base_shadows = base["shadows"].as_f64().unwrap_or(0.0);
                let adapted_shadows = adapted["shadows"].as_f64().unwrap_or(0.0);
                assert!(
                    adapted_shadows >= base_shadows - 1e-6,
                    "{}: shadows went down",
                    profile.id
                );

                // Clipped frames must not get a positive push.
                if stats.highlight_clip > 0.01 {
                    assert!(delta <= 1e-6, "{}: lifted a clipped frame", profile.id);
                }
                // Vivid frames must not get more saturation.
                let base_sat = base["saturation"].as_f64().unwrap_or(0.0);
                if stats.saturation > 0.50 && base_sat > 0.0 {
                    assert!(
                        adapted["saturation"].as_f64().unwrap_or(0.0) <= base_sat + 1e-6,
                        "{}: saturated an already vivid frame",
                        profile.id
                    );
                }

                exposure_deltas.push(delta);
                highlights.push(adaptation_value(&adapted, "highlights"));
                shadows.push(adaptation_value(&adapted, "shadows"));
                saturations.push(adaptation_value(&adapted, "saturation"));
                luts.push(adaptation_value(&adapted, "lutIntensity"));
            }

            println!("\nprofile {} ({})", profile.name, profile.id);
            summarize("exposure shift", exposure_deltas);
            summarize("highlights", highlights);
            summarize("shadows", shadows);
            summarize("saturation", saturations);
            summarize("lut intensity", luts);
        }

        // Every look (built-in and prompt-generated), on every real frame, must
        // stay finite and inside the editor's ranges. This catches a bad profile
        // even for looks that are not part of the printed sample above.
        for profile in &profiles {
            for (_, stats, _) in &samples {
                let mut adapted = profile_to_adjustments(profile, Some(100.0));
                adapt_look_to_photo(&mut adapted, profile, stats, &[]);
                assert_finite(&adapted, &profile.id);
                assert_scalar_ranges(&adapted, &profile.id);
            }
        }
    }

    #[test]
    #[ignore = "needs the local photo library"]
    fn real_library_learning() {
        let photos_dir = real_photos_dir();
        if !photos_dir.exists() {
            eprintln!("skipping: {} missing", photos_dir.display());
            return;
        }

        let mut paths = Vec::new();
        for entry in walkdir::WalkDir::new(&photos_dir)
            .max_depth(2)
            .into_iter()
            .filter_map(Result::ok)
        {
            let sidecar = entry.into_path();
            if !sidecar.to_string_lossy().ends_with(".rrdata") {
                continue;
            }
            let metadata = crate::metadata::sidecar::load_sidecar(&sidecar);
            let edited = metadata
                .adjustments
                .as_object()
                .map(|object| !object.is_empty())
                .unwrap_or(false);
            if !edited {
                continue;
            }
            let raf = PathBuf::from(sidecar.to_string_lossy().trim_end_matches(".rrdata"));
            if raf.exists() {
                paths.push(raf.to_string_lossy().into_owned());
            }
            if paths.len() >= 120 {
                break;
            }
        }

        if paths.len() < 5 {
            eprintln!("skipping: only {} edited files found", paths.len());
            return;
        }

        let profile = derive_profile_from_paths(&paths, "Real edits", None);
        println!("learned from {} edited images", paths.len());
        println!("detect tags: {:?}", profile.detect_tags);
        if let Some(lut) = &profile.lut {
            println!("lut: {} @ {:.0}", lut.name, lut.intensity);
        }
        println!(
            "adjustments: {}",
            serde_json::to_string_pretty(&profile.adjustments).unwrap()
        );

        assert!(
            profile
                .adjustments
                .as_object()
                .map(|object| !object.is_empty())
                .unwrap_or(false),
            "learning produced an empty look"
        );
        assert_finite(&profile.adjustments, &profile.id);
        assert_scalar_ranges(&profile.adjustments, &profile.id);
    }

    fn assert_finite(value: &Value, profile_id: &str) {
        match value {
            Value::Number(number) => assert!(
                number.as_f64().is_some_and(f64::is_finite),
                "{profile_id}: non-finite number {number}"
            ),
            Value::Array(items) => {
                for item in items {
                    assert_finite(item, profile_id);
                }
            }
            Value::Object(map) => {
                for item in map.values() {
                    assert_finite(item, profile_id);
                }
            }
            _ => {}
        }
    }

    fn assert_scalar_ranges(adjustments: &Value, profile_id: &str) {
        const RANGES: &[(&str, f64, f64)] = &[
            ("exposure", -3.0, 3.0),
            ("contrast", -100.0, 100.0),
            ("highlights", -100.0, 100.0),
            ("shadows", -100.0, 100.0),
            ("whites", -100.0, 100.0),
            ("blacks", -100.0, 100.0),
            ("saturation", -100.0, 100.0),
            ("vibrance", -100.0, 100.0),
            ("temperature", -100.0, 100.0),
            ("tint", -100.0, 100.0),
            ("clarity", -100.0, 100.0),
            ("dehaze", -100.0, 100.0),
            ("lutIntensity", 0.0, 100.0),
        ];
        for (key, min, max) in RANGES {
            if let Some(value) = adjustments.get(*key).and_then(Value::as_f64) {
                assert!(
                    (*min..=*max).contains(&value),
                    "{profile_id}: {key}={value} outside {min}..{max}"
                );
            }
        }
    }

    fn adaptation_value(adjustments: &Value, key: &str) -> f64 {
        adjustments[key].as_f64().unwrap_or(0.0)
    }
}

/// Measures what the photographer actually did: compares the user's edited
/// exports in `Izabrane/2048px` with the unedited RAW previews of the same
/// frames. The resulting EV/saturation deltas are the real target the automatic
/// looks should aim for. Run with:
///
/// ```text
/// cargo test --lib real_library_edit_targets -- --ignored --nocapture
/// ```
#[cfg(test)]
mod real_edit_targets {
    use super::real_photos::{real_photos_dir, thumb_cache_dirs};
    use crate::metadata::sidecar::ImageMetadata;
    use crate::photo_analysis::{PhotoStats, analyze_image, analyze_thumbnail_cached};
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};

    fn analyze_export(path: &Path) -> Option<PhotoStats> {
        let image = image::open(path).ok()?;
        Some(analyze_image(&image, None))
    }

    fn iso_from_sidecar(path: &Path) -> Option<u32> {
        let content = std::fs::read_to_string(path).ok()?;
        let metadata = serde_json::from_str::<ImageMetadata>(&content).ok()?;
        metadata.exif.as_ref().and_then(|exif| {
            [
                "PhotographicSensitivity",
                "ISOSpeedRatings",
                "ISOSpeed",
                "ISO",
            ]
            .iter()
            .find_map(|key| exif.get(*key))
            .and_then(|value| {
                value
                    .chars()
                    .filter(|character| character.is_ascii_digit())
                    .collect::<String>()
                    .parse::<u32>()
                    .ok()
            })
        })
    }

    fn source_thumbnail(raf: &Path) -> Option<PathBuf> {
        let sidecar = PathBuf::from(format!("{}.rrdata", raf.to_string_lossy()));
        let content = std::fs::read_to_string(&sidecar).ok()?;
        let metadata = serde_json::from_str::<ImageMetadata>(&content).ok()?;
        let adjustments = serde_json::to_vec(&metadata.adjustments).unwrap_or_default();
        let raf_str = raf.to_string_lossy().into_owned();
        let settings = crate::app::settings::AppSettings::default();
        let hash = crate::library::thumbnails::compute_thumbnail_cache_hash(
            &raf_str,
            &adjustments,
            &settings,
        )?;
        thumb_cache_dirs()
            .iter()
            .map(|dir| dir.join(format!("{hash}_small.jpg")))
            .find(|candidate| candidate.exists())
    }

    fn percentile(sorted: &[f64], fraction: f64) -> f64 {
        if sorted.is_empty() {
            return f64::NAN;
        }
        let index = ((sorted.len() - 1) as f64 * fraction).round() as usize;
        sorted[index.min(sorted.len() - 1)]
    }

    fn summarize(name: &str, mut values: Vec<f64>) {
        values.sort_by(|a, b| a.partial_cmp(b).unwrap());
        println!(
            "  {name:<20} min {:+.3}  p10 {:+.3}  p50 {:+.3}  p90 {:+.3}  max {:+.3}",
            percentile(&values, 0.0),
            percentile(&values, 0.10),
            percentile(&values, 0.50),
            percentile(&values, 0.90),
            percentile(&values, 1.0),
        );
    }

    #[test]
    #[ignore = "needs the local photo library"]
    fn real_library_edit_targets() {
        let photos_dir = real_photos_dir();
        let export_dir = photos_dir.join("Izabrane/2048px");
        if !export_dir.is_dir() {
            eprintln!("skipping: {} missing", export_dir.display());
            return;
        }

        // stem (DSCF5578) -> RAF path
        let mut rafs: HashMap<String, PathBuf> = HashMap::new();
        for entry in walkdir::WalkDir::new(&photos_dir)
            .max_depth(2)
            .into_iter()
            .filter_map(Result::ok)
        {
            let path = entry.into_path();
            if path.extension().and_then(|ext| ext.to_str()) == Some("RAF")
                && let Some(stem) = path.file_stem().and_then(|stem| stem.to_str())
            {
                rafs.insert(stem.to_string(), path);
            }
        }

        let mut exports: Vec<PathBuf> = std::fs::read_dir(&export_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| {
                matches!(
                    path.extension().and_then(|ext| ext.to_str()),
                    Some("jpg") | Some("jpeg") | Some("JPG")
                )
            })
            .collect();
        exports.sort();

        let mut ev_deltas = Vec::new();
        let mut median_source = Vec::new();
        let mut median_export = Vec::new();
        let mut sat_source = Vec::new();
        let mut sat_export = Vec::new();
        let mut colour_source = Vec::new();
        let mut colour_export = Vec::new();
        let mut contrast_source = Vec::new();
        let mut contrast_export = Vec::new();
        let mut p95_source = Vec::new();
        let mut p95_export = Vec::new();
        let mut hclip_source = Vec::new();
        let mut hclip_export = Vec::new();
        let mut sclip_source = Vec::new();
        let mut sclip_export = Vec::new();
        let mut pairs = 0usize;

        println!("\nedited exports vs source previews:");
        for export in &exports {
            let Some(stem) = export
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.split('_').next())
            else {
                continue;
            };
            let Some(raf) = rafs.get(stem) else {
                continue;
            };
            let Some(thumbnail) = source_thumbnail(raf) else {
                continue;
            };
            let Some(source) = analyze_thumbnail_cached(&thumbnail, iso_from_sidecar(raf)) else {
                continue;
            };
            let Some(edited) = analyze_export(export) else {
                continue;
            };
            pairs += 1;
            let ev = (edited.luma_median / source.luma_median.max(0.01)).log2();
            ev_deltas.push(ev);
            median_source.push(source.luma_median);
            median_export.push(edited.luma_median);
            sat_source.push(source.saturation);
            sat_export.push(edited.saturation);
            colour_source.push(source.colorfulness);
            colour_export.push(edited.colorfulness);
            contrast_source.push(source.contrast);
            contrast_export.push(edited.contrast);
            p95_source.push(source.luma_p95);
            p95_export.push(edited.luma_p95);
            hclip_source.push(source.highlight_clip);
            hclip_export.push(edited.highlight_clip);
            sclip_source.push(source.shadow_clip);
            sclip_export.push(edited.shadow_clip);

            if ev_deltas.len() <= 12 {
                println!(
                    "  {stem:<10} EV {:+.2}  med {:.2} -> {:.2}  sat {:.2} -> {:.2}  col {:.2} -> {:.2}",
                    ev,
                    source.luma_median,
                    edited.luma_median,
                    source.saturation,
                    edited.saturation,
                    source.colorfulness,
                    edited.colorfulness,
                );
            }
        }

        println!("\n{pairs} matched source/export pairs");
        assert!(pairs >= 5, "expected at least 5 pairs, got {pairs}");
        summarize("desired EV shift", ev_deltas);
        summarize("source median", median_source);
        summarize("export median", median_export);
        summarize("source saturation", sat_source);
        summarize("export saturation", sat_export);
        summarize("source colourfulness", colour_source);
        summarize("export colourfulness", colour_export);
        summarize("source contrast", contrast_source);
        summarize("export contrast", contrast_export);
        summarize("source p95", p95_source);
        summarize("export p95", p95_export);
        summarize("source highlight clip", hclip_source);
        summarize("export highlight clip", hclip_export);
        summarize("source shadow clip", sclip_source);
        summarize("export shadow clip", sclip_export);
    }

    #[test]
    #[ignore]
    fn real_unedited_photo_gets_an_auto_baseline() {
        let path = "/tmp/opencode/rrweb-photos/Test Shoot/DSCF5001.RAF";
        if !std::path::Path::new(path).exists() {
            return;
        }
        let (source_path, _) = crate::library::sidecars::parse_virtual_path(path);
        let source_path_str = source_path.to_string_lossy().to_string();
        let bytes = std::fs::read(&source_path).unwrap();
        let settings = crate::app::settings::AppSettings::default();
        let base = crate::render::adjustment_utils::default_adjustments(&source_path);
        let (image, _) = crate::decode::image_loader::load_and_prepare(
            &bytes,
            &source_path_str,
            &base,
            false,
            &settings,
            None,
        )
        .unwrap();
        let preview = crate::decode::image_loader::downscale_for_analysis(&image, 900);
        let baseline = super::auto_baseline_for_image(
            &preview,
            true,
            &base,
            crate::decode::as_shot::as_shot(&source_path_str),
            &settings,
        );
        println!("auto baseline for DSCF5001: {baseline}");
        assert!(baseline["exposure"].as_f64().unwrap() > 0.0);
        assert!(baseline["shadows"].as_f64().unwrap() > 0.0);
    }

    #[test]
    fn auto_baseline_cache_key_tracks_path_and_render_settings() {
        let dir = std::env::temp_dir().join(format!("rr-baseline-cache-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = dir.join("first.raw");
        let second = dir.join("second.raw");
        std::fs::write(&first, b"first").unwrap();
        std::fs::write(&second, b"second").unwrap();
        let settings = crate::app::settings::AppSettings::default();

        let first_key = super::auto_baseline_cache_key(&first, &settings).unwrap();
        let second_key = super::auto_baseline_cache_key(&second, &settings).unwrap();
        assert_ne!(first_key, second_key);

        let mut changed = settings.clone();
        changed.baseline_exposure += 0.25;
        let changed_key = super::auto_baseline_cache_key(&first, &changed).unwrap();
        assert_ne!(
            first_key, changed_key,
            "a baseline exposure change must invalidate the cached lift"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scene_analysis_detects_concert_and_performer() {
        let tags = vec![
            "concert".to_string(),
            "stage lighting".to_string(),
            "guitarist".to_string(),
            "person".to_string(),
        ];
        let exif: Option<HashMap<String, String>> = None;
        let scene = super::analyze_scene(&tags, None, &exif);
        assert_eq!(scene.scene, "concert");
        assert!(scene.has_person);
        assert_eq!(scene.subject, "performer");
        assert!(scene.confidence > 0.3);
        assert!(
            scene
                .reasons
                .iter()
                .any(|reason| reason.contains("guitarist"))
        );
    }

    #[test]
    fn scene_analysis_detects_portrait_without_a_concert() {
        let tags = vec![
            "portrait".to_string(),
            "woman".to_string(),
            "soft light".to_string(),
        ];
        let exif: Option<HashMap<String, String>> = None;
        let scene = super::analyze_scene(&tags, None, &exif);
        assert_eq!(scene.scene, "portrait");
        assert!(scene.has_person);
        assert_eq!(scene.subject, "person");
    }

    #[test]
    fn suggestions_lead_with_colour_and_offer_different_families() {
        let profiles = super::builtin_style_profiles();
        let tags = vec![
            "concert".to_string(),
            "stage".to_string(),
            "low-key".to_string(),
            "person".to_string(),
        ];
        let exif: Option<HashMap<String, String>> = None;
        let scene = super::analyze_scene(&tags, None, &exif);
        let candidates = super::recommend_candidates(&tags, &scene, &profiles, 4);
        assert!(candidates.len() >= 3);
        assert!(
            !super::profile_is_monochrome(candidates[0].2),
            "a concert suggestion must start with colour: {}",
            candidates[0].2.name
        );
        let families: std::collections::HashSet<&str> = candidates
            .iter()
            .map(|(_, _, profile)| super::style_family(profile))
            .collect();
        assert!(
            families.len() >= 2,
            "suggestions must not all be the same family"
        );
        assert!(
            candidates
                .iter()
                .any(|(_, _, profile)| super::profile_is_monochrome(profile)),
            "monochrome should remain available as an alternative"
        );
    }

    #[test]
    fn portrait_suggestions_include_portrait_and_cinematic_colour() {
        let profiles = super::builtin_style_profiles();
        let tags = vec![
            "portrait".to_string(),
            "person".to_string(),
            "night".to_string(),
        ];
        let exif: Option<HashMap<String, String>> = None;
        let scene = super::analyze_scene(&tags, None, &exif);
        let candidates = super::recommend_candidates(&tags, &scene, &profiles, 4);
        let ids: Vec<&str> = candidates
            .iter()
            .map(|(_, _, profile)| profile.id.as_str())
            .collect();
        assert!(ids.iter().any(|id| id.contains("portrait")), "ids: {ids:?}");
        assert!(
            candidates
                .iter()
                .all(|(_, _, profile)| !super::profile_is_monochrome(profile)
                    || candidates.len() > 2)
        );
    }
}
