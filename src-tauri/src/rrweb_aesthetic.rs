//! rapidraw-web: optional CLIP taste score for culling (`cull_images` with `aesthetic`, MCP `rapidraw_rank`).
//!
//! Zero-shot: per criterion of a scene, how much closer a frame is to the good caption than to the bad one. This tells
//! an obstructed, empty, dark or back-of-head frame from a clean one, but not two good expressions from each other. So
//! it only nudges the technical score, and a technical failure (soft, closed eyes) can never gain from it.
//!
//! Upstream's culling.rs only calls `prepare`, `AestheticScorer::score` and `blend`; everything else stays here.
//! The measurements behind the prompts, SCALE and WEIGHT are repeated with culling_eval in rrweb_aesthetic_eval.rs.

use crate::ai::models::{ClipModels, get_or_init_clip_models};
use crate::app::state::AppState;
use crate::library::culling::ImageAnalysisResult;
use crate::library::tagging::clip_embeddings;
use image::{DynamicImage, GenericImageView, Rgb, RgbImage, imageops};
use serde::Deserialize;
use std::sync::{Arc, Mutex, PoisonError};
use tauri::AppHandle;

/// Most a perfect or hopeless aesthetic score moves the technical score (about 0 to 1).
/// On 240 Creative Commons concert photos of KonIQ-10k (73 labelled good and 53 poor by eye, without seeing scores) the
/// frames not flagged soft were ordered right in 63 % of good/poor pairs by the technical score, 87 % by the aesthetic
/// score and 79 % blended with 0.15. More helped a little further there, but no real bursts were measured, and with
/// more a clearly less sharp frame of a burst could win.
const WEIGHT: f64 = 0.15;
const LOGIT_SCALE: f32 = 100.0;
const CLIP_SIDE: u32 = 224;
/// CLIP's mean colour, so the bars around a frame are neutral to it.
const PAD: Rgb<u8> = Rgb([122, 117, 104]);

type Pair = (&'static str, &'static str);

const GENERAL: &[Pair] = &[
    ("a good photo", "a bad photo"),
    (
        "an award-winning photograph",
        "a failed, badly taken snapshot",
    ),
    (
        "a beautiful, professional photo",
        "an ugly, amateur snapshot",
    ),
    (
        "a photo with a clear subject",
        "a cluttered, confusing photo with no subject",
    ),
    (
        "a well lit photo",
        "a dark, murky photo where nothing is recognizable",
    ),
    (
        "a well composed photo",
        "a badly framed photo with the subject cut off",
    ),
];

const CONCERT: &[Pair] = &[
    (
        "an award-winning concert photograph",
        "a failed, badly taken concert snapshot",
    ),
    (
        "a well lit performer under beautiful stage lights",
        "a dark, murky photo of a stage where nothing is recognizable",
    ),
    (
        "a performer singing or playing with intense emotion",
        "a performer turned away from the camera",
    ),
    (
        "a performer facing the camera",
        "the back of a person's head",
    ),
    (
        "a performer standing out against a clean background",
        "a messy stage full of cables, speakers and equipment",
    ),
    (
        "a clear view of a musician",
        "a musician hidden behind raised hands, phones and heads in the crowd",
    ),
    (
        "a close view of a singer's face and gesture",
        "a torso with the head cut off by the edge of the photo",
    ),
    (
        "a band performing on stage",
        "an empty stage with no performers",
    ),
];

const PORTRAIT: &[Pair] = &[
    (
        "a beautiful professional portrait",
        "a failed, badly taken snapshot of people",
    ),
    (
        "a portrait with flattering light",
        "a dark, murky photo of a person",
    ),
    (
        "a person with a genuine, happy expression",
        "a person turned away from the camera",
    ),
    (
        "a couple or person as the clear subject",
        "a cluttered photo of a crowd with no clear subject",
    ),
    (
        "a well composed portrait",
        "a badly framed photo with the head cut off",
    ),
    (
        "a face in clear view",
        "a person hidden behind someone else",
    ),
];

const SPORT: &[Pair] = &[
    (
        "an award-winning sports photograph",
        "a failed, badly taken sports snapshot",
    ),
    (
        "an athlete at the peak of the action",
        "players standing around doing nothing",
    ),
    ("an athlete facing the camera", "the backs of players"),
    (
        "a well composed action photo",
        "a badly framed photo with the athlete's head cut off",
    ),
];

const LANDSCAPE: &[Pair] = &[
    (
        "an award-winning landscape photograph",
        "a failed, badly taken snapshot of scenery",
    ),
    (
        "a landscape in beautiful golden light",
        "a landscape in flat, dull light",
    ),
    (
        "a well composed landscape with depth",
        "a messy view with no clear subject",
    ),
    ("a breathtaking view", "a boring view"),
    (
        "an unspoiled view of nature",
        "a view spoiled by power lines, cars and clutter",
    ),
    (
        "a landscape with a dramatic sky",
        "a landscape with an empty, washed out sky",
    ),
];

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AestheticScene {
    Concert,
    /// Portraits and weddings
    Portrait,
    Sport,
    Landscape,
    #[serde(other)]
    General,
}

impl AestheticScene {
    fn pairs(self) -> &'static [Pair] {
        match self {
            AestheticScene::General => GENERAL,
            AestheticScene::Concert => CONCERT,
            AestheticScene::Portrait => PORTRAIT,
            AestheticScene::Sport => SPORT,
            AestheticScene::Landscape => LANDSCAPE,
        }
    }

    /// Mean and spread of the raw margin over real photos of the scene: CLIP leans towards some captions whatever the
    /// photo, so 0 is not the middle.
    fn scale(self) -> (f32, f32) {
        match self {
            AestheticScene::General => (-0.2, 0.8),
            AestheticScene::Concert => (1.0, 1.5),
            AestheticScene::Portrait => (-1.0, 1.4),
            AestheticScene::Sport => (0.4, 1.4),
            AestheticScene::Landscape => (0.6, 1.2),
        }
    }
}

struct Ready {
    clip: Arc<ClipModels>,
    scene: AestheticScene,
    /// Good and bad caption embeddings of each criterion, computed once per run
    pairs: Vec<(Vec<f32>, Vec<f32>)>,
}

/// Scores the photos of one culling run. A failure is remembered, stops further CLIP work and is reported by `blend`.
pub struct AestheticScorer {
    ready: Option<Ready>,
    failure: Mutex<Option<String>>,
}

/// Loads CLIP (once, shared with keyword suggestions; downloaded on first use like every other model) when asked for.
pub async fn prepare(
    scene: Option<AestheticScene>,
    app_handle: &AppHandle,
    state: &AppState,
) -> Option<AestheticScorer> {
    let scene = scene?;
    let ready =
        match get_or_init_clip_models(app_handle, &state.ai_state, &state.ai_init_lock).await {
            Ok(clip) => tauri::async_runtime::spawn_blocking(move || Ready::new(clip, scene))
                .await
                .map_err(|e| e.to_string())
                .and_then(|ready| ready),
            Err(e) => Err(e.to_string()),
        };
    Some(AestheticScorer::new(ready))
}

impl Ready {
    pub(crate) fn new(clip: Arc<ClipModels>, scene: AestheticScene) -> Result<Self, String> {
        let texts: Vec<String> = scene
            .pairs()
            .iter()
            .flat_map(|(good, bad)| [good.to_string(), bad.to_string()])
            .collect();
        let (_, embeds) = clip_embeddings(&clip, None, &texts).map_err(|e| e.to_string())?;
        let mut embeds = embeds.into_iter();
        let pairs = std::iter::from_fn(|| Some((embeds.next()?, embeds.next()?))).collect();
        Ok(Self { clip, scene, pairs })
    }

    fn score(&self, image: &DynamicImage) -> Result<f64, String> {
        // the CLIP session sits behind one mutex, so however many culling workers run, one photo is embedded at a time
        let (embed, _) = clip_embeddings(&self.clip, Some(&whole_frame(image)), &[])
            .map_err(|e| e.to_string())?;
        let score = aesthetic_score(raw_margin(&embed, &self.pairs), self.scene);
        if score.is_finite() {
            Ok(score)
        } else {
            Err("CLIP returned invalid values".to_string())
        }
    }
}

impl AestheticScorer {
    fn new(ready: Result<Ready, String>) -> Self {
        let (ready, failure) = match ready {
            Ok(ready) => (Some(ready), None),
            Err(e) => {
                log::warn!("Aesthetic scoring unavailable: {}", e);
                (None, Some(e))
            }
        };
        Self {
            ready,
            failure: Mutex::new(failure),
        }
    }

    fn failure(&self) -> Option<String> {
        self.failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// 0 (bad) to 1 (good) for the already decoded analysis image.
    pub fn score(&self, image: &DynamicImage) -> Option<f64> {
        if self.failure().is_some() {
            return None;
        }
        self.ready
            .as_ref()?
            .score(image)
            .map_err(|e| {
                log::warn!("Aesthetic scoring stopped: {}", e);
                *self.failure.lock().unwrap_or_else(PoisonError::into_inner) = Some(e);
            })
            .ok()
    }
}

/// CLIP preprocessing keeps the middle square; the whole frame on neutral bars is needed to see its edges (cut-off
/// heads, hands) and separated good from poor frames better in every scene measured.
fn whole_frame(image: &DynamicImage) -> DynamicImage {
    let small = image.resize(CLIP_SIDE, CLIP_SIDE, imageops::FilterType::Triangle);
    let (width, height) = small.dimensions();
    let mut canvas = RgbImage::from_pixel(CLIP_SIDE, CLIP_SIDE, PAD);
    imageops::replace(
        &mut canvas,
        &small.to_rgb8(),
        i64::from((CLIP_SIDE - width) / 2),
        i64::from((CLIP_SIDE - height) / 2),
    );
    DynamicImage::ImageRgb8(canvas)
}

fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(a, b)| a * b).sum()
}

fn raw_margin(embed: &[f32], pairs: &[(Vec<f32>, Vec<f32>)]) -> f32 {
    let sum: f32 = pairs
        .iter()
        .map(|(good, bad)| dot(embed, good) - dot(embed, bad))
        .sum();
    LOGIT_SCALE * sum / pairs.len() as f32
}

fn aesthetic_score(margin: f32, scene: AestheticScene) -> f64 {
    let (mean, spread) = scene.scale();
    1.0 / (1.0 + f64::from((mean - margin) / spread).exp())
}

/// Folds the aesthetic score into `quality_score`, which upstream uses to pick the best frame of a burst and callers use
/// for the overall order. `rows` are the photos and whether each one is soft. Soft and closed-eyes frames get the largest
/// deduction whatever they look like, so the aesthetic score never moves one ahead of a frame that beat it technically.
/// When CLIP failed anywhere the whole run keeps the technical ranking (half a run with a bonus would not be
/// comparable), and the reason is returned.
pub fn blend<'a>(
    rows: impl Iterator<Item = (&'a mut ImageAnalysisResult, bool)>,
    scorer: Option<&AestheticScorer>,
) -> Option<String> {
    let failure = scorer?.failure();
    for (result, soft) in rows {
        if failure.is_some() {
            result.aesthetic = None;
        }
        let Some(aesthetic) = result.aesthetic else {
            continue;
        };
        result.technical_score = Some(result.quality_score);
        result.quality_score += if soft || result.eyes_closed {
            -WEIGHT
        } else {
            WEIGHT * (2.0 * aesthetic - 1.0)
        };
    }
    failure.map(|e| format!("Aesthetic scoring failed, ranked by technical quality only: {e}"))
}

#[cfg(test)]
impl AestheticScorer {
    pub(crate) fn from_clip(clip: Arc<ClipModels>, scene: AestheticScene) -> Self {
        Self::new(Ready::new(clip, scene))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::culling::CullingSettings;
    use serde_json::json;

    fn photo(path: &str, quality: f64, aesthetic: f64, eyes_closed: bool) -> ImageAnalysisResult {
        ImageAnalysisResult::for_test(path, quality, Some(aesthetic), eyes_closed)
    }

    fn scorer(failure: Option<&str>) -> AestheticScorer {
        AestheticScorer {
            ready: None,
            failure: Mutex::new(failure.map(str::to_string)),
        }
    }

    fn blended(
        mut photos: Vec<(ImageAnalysisResult, bool)>,
        scorer: Option<&AestheticScorer>,
    ) -> (Vec<ImageAnalysisResult>, Option<String>) {
        let note = blend(photos.iter_mut().map(|(p, soft)| (p, *soft)), scorer);
        (photos.into_iter().map(|(p, _)| p).collect(), note)
    }

    #[test]
    fn old_settings_still_parse_and_scenes_are_optional() {
        let mut settings = json!({"groupSimilar": true, "similarity": "medium", "filterBlurry": true,
            "blur": "medium", "detectClosedEyes": false});
        let parse = |v: &serde_json::Value| {
            serde_json::from_value::<CullingSettings>(v.clone())
                .unwrap()
                .aesthetic
        };
        assert_eq!(parse(&settings), None);
        settings["aesthetic"] = json!("concert");
        assert_eq!(parse(&settings), Some(AestheticScene::Concert));
        settings["aesthetic"] = json!("somethingNew");
        assert_eq!(parse(&settings), Some(AestheticScene::General));
    }

    #[test]
    fn the_nicer_of_two_equally_sharp_frames_wins() {
        let (out, note) = blended(
            vec![
                (photo("hand", 0.81, 0.3, false), false),
                (photo("clean", 0.80, 0.8, false), false),
            ],
            Some(&scorer(None)),
        );
        assert_eq!(note, None);
        assert!(out[1].quality_score > out[0].quality_score);
        assert_eq!(out[0].technical_score, Some(0.81));
    }

    #[test]
    fn a_technical_failure_never_overtakes_through_taste() {
        for (soft, eyes_closed) in [(true, false), (false, true)] {
            let (out, _) = blended(
                vec![
                    (photo("failed", 0.60, 1.0, eyes_closed), soft),
                    (photo("dull", 0.61, 0.0, false), false),
                ],
                Some(&scorer(None)),
            );
            assert!(out[0].quality_score < out[1].quality_score);
        }
    }

    #[test]
    fn a_clip_failure_keeps_the_technical_ranking_of_every_photo() {
        let (out, note) = blended(
            vec![
                (photo("a", 0.7, 0.9, false), false),
                (photo("b", 0.6, 0.1, false), true),
            ],
            Some(&scorer(Some("no network"))),
        );
        assert!(note.unwrap().contains("no network"));
        assert_eq!(
            out.iter().map(|r| r.quality_score).collect::<Vec<_>>(),
            [0.7, 0.6]
        );
        assert!(
            out.iter()
                .all(|r| r.aesthetic.is_none() && r.technical_score.is_none())
        );
        assert_eq!(scorer(Some("x")).score(&DynamicImage::new_rgb8(8, 8)), None);
    }

    #[test]
    fn without_the_option_nothing_changes_or_appears_in_the_answer() {
        let mut plain = ImageAnalysisResult::for_test("a", 0.7, None, false);
        assert_eq!(blend([(&mut plain, false)].into_iter(), None), None);
        assert_eq!(plain.quality_score, 0.7);
        let json = serde_json::to_value(&plain).unwrap();
        assert!(json.get("aesthetic").is_none() && json.get("technicalScore").is_none());
    }

    #[test]
    fn the_whole_frame_is_kept_on_neutral_bars() {
        for (width, height) in [(720, 480), (480, 720), (3000, 100), (30, 20)] {
            let white = DynamicImage::ImageRgb8(RgbImage::from_pixel(width, height, Rgb([255; 3])));
            let framed = whole_frame(&white).to_rgb8();
            assert_eq!(framed.dimensions(), (CLIP_SIDE, CLIP_SIDE));
            let is_white = |x, y| framed.get_pixel(x, y)[0] > 250;
            assert!(is_white(112, 112));
            assert_eq!(is_white(0, 112), width > height);
            assert_eq!(is_white(112, 0), height > width);
        }
    }

    #[test]
    fn margins_map_to_a_rising_score_centred_on_the_scene() {
        for scene in [
            AestheticScene::General,
            AestheticScene::Concert,
            AestheticScene::Portrait,
            AestheticScene::Sport,
            AestheticScene::Landscape,
        ] {
            let (mean, spread) = scene.scale();
            assert!((aesthetic_score(mean, scene) - 0.5).abs() < 1e-6);
            assert!(aesthetic_score(mean + spread, scene) > 0.7);
            assert!(aesthetic_score(mean - spread, scene) < 0.3);
        }
        let pairs = [
            (vec![1.0, 0.0], vec![0.0, 1.0]),
            (vec![1.0, 0.0], vec![1.0, 0.0]),
        ];
        assert_eq!(raw_margin(&[1.0, 0.0], &pairs), 50.0);
    }
}
