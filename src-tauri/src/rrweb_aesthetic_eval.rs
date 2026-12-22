//! rapidraw-web: measures the CLIP taste score on real photos through the same code culling runs (child of culling.rs,
//! so it can call `analyze_image`). Needs the CLIP model of ai/models.rs, so it is ignored by default:
//!
//! ORT_DYLIB_PATH=$PWD/resources/libonnxruntime.so RR_CLIP_DIR=<clip_model.onnx and clip_tokenizer.json> \
//!   RR_EVAL_LIST=<file with one photo path per line> RR_EVAL_SCENE=concert \
//!   cargo test --lib culling_eval -- --ignored --nocapture
//!
//! Prints one tab-separated row per photo. Faces are not detected here (their models need the running app), so the
//! technical score is the one culling gives a photo without a main face.

use super::*;
use crate::ai::models::{ClipModels, prepared_session};
use std::path::Path;
use std::sync::{Arc, Mutex};

impl ImageAnalysisResult {
    /// `focus` is private to culling, so the tests of rrweb_aesthetic.rs build results here
    pub(crate) fn for_test(
        path: &str,
        quality_score: f64,
        aesthetic: Option<f64>,
        eyes_closed: bool,
    ) -> Self {
        Self {
            path: path.to_string(),
            quality_score,
            sharpness: 60.0,
            exposure: 0.9,
            eyes_closed,
            aesthetic,
            technical_score: None,
            focus: 2000.0,
        }
    }
}

fn clip_from(dir: &Path) -> Arc<ClipModels> {
    let session = prepared_session(&dir.join("clip_model.onnx"), false).expect("CLIP model");
    let tokenizer =
        tokenizers::Tokenizer::from_file(dir.join("clip_tokenizer.json")).expect("CLIP tokenizer");
    Arc::new(ClipModels {
        model: Mutex::new(session),
        tokenizer,
    })
}

#[test]
#[ignore]
fn culling_eval() {
    let env = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("set {name}"));
    let scene: AestheticScene =
        serde_json::from_value(serde_json::Value::String(env("RR_EVAL_SCENE"))).unwrap();
    let paths: Vec<String> = std::fs::read_to_string(env("RR_EVAL_LIST"))
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    let scorer = AestheticScorer::from_clip(clip_from(Path::new(&env("RR_CLIP_DIR"))), scene);
    let hasher = HasherConfig::new()
        .hash_alg(HashAlg::DoubleGradient)
        .hash_size(16, 16)
        .to_hasher();
    let settings = AppSettings::default();
    let total = paths.len();

    for with_clip in [false, true] {
        let started = std::time::Instant::now();
        let analyses = Mutex::new(Vec::new());
        run_batch_workers(paths.iter(), |path| {
            let scorer = with_clip.then_some(&scorer);
            let analysis = analyze_image(path, &hasher, &settings, None, scorer).unwrap();
            analyses.lock().unwrap().push(analysis);
        });
        let seconds = started.elapsed().as_secs_f64();
        println!("# clip={with_clip} photos={total} seconds={seconds:.1}");
        if !with_clip {
            continue;
        }
        let mut analyses = analyses.into_inner().unwrap();
        let soft_below = Sensitivity::Medium.blur_focus();
        let note = rrweb_aesthetic::blend(
            analyses.iter_mut().map(|a| {
                let soft = a.result.focus < soft_below;
                (&mut a.result, soft)
            }),
            Some(&scorer),
        );
        assert_eq!(note, None);
        println!("path\ttechnical\taesthetic\tblended\tfocus\texposure");
        for Analysis { result: r, .. } in &analyses {
            println!(
                "{}\t{:.4}\t{:.4}\t{:.4}\t{:.1}\t{:.3}",
                r.path,
                r.technical_score.unwrap(),
                r.aesthetic.unwrap(),
                r.quality_score,
                r.focus,
                r.exposure
            );
        }
    }
}
