//! rapidraw-web: Quick Erase without an open editor, for the MCP server (`rapidraw_erase`).
//!
//! Upstream's `invoke_generative_replace_with_mask_def` works on the photo that is open in the editor. This does
//! the same for any photo and its saved edit: it finds the object in a box (or takes a box or polygon as it is),
//! fills it, and returns the patch the way the editor stores it, so it can be changed or removed there later.
use std::sync::Arc;

use image::{DynamicImage, GenericImageView, GrayImage};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::Manager;

use crate::ai::commands::{MaskTransform, ai_cache_key, generate_subject_mask, to_json};
use crate::ai::models::{self, AiMaskModel, get_or_init_ai_models};
use crate::app::settings::load_settings;
use crate::app::state::{AppState, LoadedImage};
use crate::library::sidecars::parse_virtual_path;
use crate::masks::generation::{
    MaskContent, MaskDefinition, build_mask_source, generate_mask_bitmap,
};
use crate::render::geometry::inverse_transform_mask;
use crate::render::gpu::context::get_or_init_gpu_context;
use crate::render::image_processing::{apply_linear_to_srgb, apply_working_display_to_srgb};
use crate::render::preview::prepared_base;
use crate::render::source::SourceTransform;
use crate::retouch::inpainting::{
    encode_generated_patch, generation_masks, remove_object, retouched_base,
};
use crate::retouch::live::patches_of;

/// Same as the editor's Quick Eraser (createSubMask in maskUtils.ts)
const DEFAULT_GROW: f64 = 150.0;
const DEFAULT_FEATHER: f64 = 75.0;
/// A box that covers more than this is a mistake, not an object to erase
const MAX_COVERAGE: f64 = 0.4;
/// An object mask smaller than this share of its box means that no object was recognised there
const MIN_OBJECT_SHARE: f64 = 0.02;

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum EraseMode {
    /// find the object inside the box and erase all of it
    #[default]
    Object,
    /// erase exactly the given area
    Area,
}

/// An area in fractions (0..1) of the photo as it is shown: rotated and cropped by its edit
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct EraseArea {
    /// left, top, right, bottom
    rect: Option<[f64; 4]>,
    polygon: Option<Vec<[f64; 2]>>,
    #[serde(default)]
    mode: EraseMode,
    grow: Option<f64>,
}

/// Where the shown (cropped) photo lies in the frame masks are drawn in
#[derive(Clone, Copy, Debug)]
struct Shown {
    offset: (f64, f64),
    size: (f64, f64),
}

impl Shown {
    fn new(transform: &SourceTransform, source: (u32, u32)) -> Self {
        let (width, height) = transform.output_size(source);
        let offset = transform
            .frame
            .crop
            .map_or((0.0, 0.0), |crop| (crop.x, crop.y));
        Self {
            offset,
            size: (width as f64, height as f64),
        }
    }

    fn point(&self, [x, y]: [f64; 2]) -> (f64, f64) {
        (
            self.offset.0 + x * self.size.0,
            self.offset.1 + y * self.size.1,
        )
    }
}

fn check_fraction(value: f64) -> Result<(), String> {
    if (0.0..=1.0).contains(&value) {
        return Ok(());
    }
    Err(format!(
        "{value} is outside 0..1: areas are fractions of the shown photo"
    ))
}

impl EraseArea {
    fn validate(&self) -> Result<(), String> {
        match (&self.rect, &self.polygon) {
            (Some([x0, y0, x1, y1]), None) => {
                [x0, y0, x1, y1]
                    .into_iter()
                    .try_for_each(|v| check_fraction(*v))?;
                if x1 <= x0 || y1 <= y0 {
                    return Err("rect must be [left, top, right, bottom]".into());
                }
                if (x1 - x0) * (y1 - y0) > MAX_COVERAGE {
                    return Err("The area is too large to erase (over 40 % of the photo)".into());
                }
                Ok(())
            }
            (None, Some(points)) => {
                if points.len() < 3 {
                    return Err("polygon needs at least 3 points".into());
                }
                points
                    .iter()
                    .flatten()
                    .try_for_each(|v| check_fraction(*v))?;
                if polygon_area(points) > MAX_COVERAGE {
                    return Err("The area is too large to erase (over 40 % of the photo)".into());
                }
                Ok(())
            }
            _ => Err("Give either rect or polygon".into()),
        }
    }

    /// The area itself as a mask of the editor (rectangle or pen)
    fn shape(&self, shown: Shown) -> (&'static str, Value) {
        if let Some([x0, y0, x1, y1]) = self.rect {
            let (left, top) = shown.point([x0, y0]);
            let (right, bottom) = shown.point([x1, y1]);
            return (
                "rectangle",
                json!({
                    "centerX": (left + right) / 2.0, "centerY": (top + bottom) / 2.0,
                    "width": right - left, "height": bottom - top,
                    "rotation": 0.0, "roundness": 0.0, "feather": 0.0,
                }),
            );
        }
        let points: Vec<Value> = self
            .polygon
            .iter()
            .flatten()
            .map(|point| {
                let (x, y) = shown.point(*point);
                json!({ "x": x, "y": y, "inX": 0.0, "inY": 0.0, "outX": 0.0, "outY": 0.0 })
            })
            .collect();
        (
            "pen",
            json!({ "points": points, "closed": true, "feather": 0.0 }),
        )
    }
}

fn polygon_area(points: &[[f64; 2]]) -> f64 {
    points
        .iter()
        .zip(points.iter().cycle().skip(1))
        .map(|(a, b)| a[0] * b[1] - b[0] * a[1])
        .sum::<f64>()
        .abs()
        / 2.0
}

fn sub_mask(kind: &str, parameters: Value) -> Value {
    json!({
        "id": uuid::Uuid::new_v4().to_string(), "name": "", "type": kind, "visible": true, "invert": false,
        "opacity": 100, "mode": "additive", "parameters": parameters,
    })
}

fn draw(
    path: &str,
    adjustments: &Value,
    frame: (u32, u32),
    sub_mask: &Value,
) -> Result<GrayImage, String> {
    let definition = MaskDefinition {
        id: String::new(),
        name: String::new(),
        visible: true,
        invert: false,
        opacity: 100.0,
        adjustments: Value::Null,
        sub_masks: vec![serde_json::from_value(sub_mask.clone()).map_err(|e| e.to_string())?],
    };
    let bitmap = generate_mask_bitmap(
        &definition,
        frame.0,
        frame.1,
        1.0,
        (0.0, 0.0),
        MaskContent::default(),
    )
    .ok_or("The area could not be drawn")?;
    Ok(inverse_transform_mask(bitmap, path, adjustments))
}

fn covered(mask: &GrayImage) -> f64 {
    mask.iter().filter(|v| **v >= 128).count() as f64
}

struct Prepared {
    path: String,
    adjustments: Value,
    loaded: LoadedImage,
    /// the photo with the patches it already has, sRGB encoded
    source: DynamicImage,
    is_raw: bool,
}

fn prepare(
    app_handle: &tauri::AppHandle,
    path: &str,
    mut adjustments: Value,
) -> Result<Prepared, String> {
    let state = app_handle.state::<AppState>();
    let settings = load_settings(app_handle.clone()).unwrap_or_default();
    let (source_path, _) = parse_virtual_path(path);
    let source_path_str = source_path.to_string_lossy().to_string();
    let (image, _) =
        crate::decode::image_loader::get_or_decode_pristine(&state, &source_path, &settings, None)?;
    adjustments["aiUpscaleEnabled"] = json!(false);
    let loaded = LoadedImage {
        path: path.to_string(),
        image,
        is_raw: crate::decode::formats::is_raw_file(&source_path_str),
        as_shot: crate::decode::as_shot::as_shot(&source_path_str),
        has_gain_map: false,
        source_time: None,
        footage: false,
        lens_source: None,
    };
    crate::masks::anchor::resolve_loaded(&mut adjustments, &loaded, None);
    let is_raw =
        crate::adjustments::negative_conversion::effective_is_raw(loaded.is_raw, &adjustments);
    let mut base = prepared_base(&loaded, &adjustments);
    if !patches_of(&adjustments).is_empty() {
        let context = get_or_init_gpu_context(&state, app_handle)?;
        if let Some(retouched) = retouched_base(
            &context,
            &base,
            loaded.lens_path(),
            &adjustments,
            loaded.is_raw,
        )? {
            base = Arc::new(retouched);
        }
    }
    let mut source = Arc::unwrap_or_clone(base);
    if is_raw {
        source = apply_linear_to_srgb(source);
    }
    apply_working_display_to_srgb(&mut source, false);
    Ok(Prepared {
        path: path.to_string(),
        adjustments,
        loaded,
        source,
        is_raw,
    })
}

/// Erases one area of a photo and returns `{ patch, object, note }`: the patch in the editor's format (to append
/// to the edit's `aiPatches`) and whether the object in the box was recognised.
#[tauri::command]
pub async fn rrweb_erase(
    path: String,
    js_adjustments: Value,
    area: EraseArea,
    name: Option<String>,
    app_handle: tauri::AppHandle,
) -> Result<Value, String> {
    area.validate()?;
    let state = app_handle.state::<AppState>();
    let settings = load_settings(app_handle.clone()).unwrap_or_default();
    let source_path = parse_virtual_path(&path).0.to_string_lossy().to_string();
    let _memory = state.memory_budget.reserve(
        crate::export::tasks::estimate_export_memory(
            &source_path,
            crate::decode::formats::is_raw_file(&source_path),
            None,
            1,
            1,
            "jpeg",
            95,
        ),
        None,
    );

    let prepared = tokio::task::spawn_blocking({
        let (app_handle, path) = (app_handle.clone(), path.clone());
        move || prepare(&app_handle, &path, js_adjustments)
    })
    .await
    .map_err(|e| e.to_string())??;

    let object_box = area.rect.filter(|_| area.mode == EraseMode::Object);
    let segmenter = match object_box {
        Some(_) => Some(
            get_or_init_ai_models(
                &app_handle,
                &state.ai_state,
                &state.ai_init_lock,
                AiMaskModel::Subject,
            )
            .await
            .map_err(|e| e.to_string())?,
        ),
        None => None,
    };

    let (prepared, sub_mask, mask, object) = tokio::task::spawn_blocking({
        let app_handle = app_handle.clone();
        let area = area.clone();
        move || -> Result<_, String> {
            let state = app_handle.state::<AppState>();
            let source_size = prepared.source.dimensions();
            let transform =
                SourceTransform::from_adjustments(&prepared.path, &prepared.adjustments);
            let shown = Shown::new(&transform, source_size);
            let mask_transform = MaskTransform::from_adjustments(&prepared.adjustments);
            let frame = mask_transform.box_space(source_size);
            let anchor = crate::masks::anchor::snapshot(&prepared.adjustments);
            let draw =
                |sub_mask: &Value| draw(&prepared.path, &prepared.adjustments, frame, sub_mask);

            let (kind, mut parameters) = area.shape(shown);
            parameters["anchor"] = anchor.clone();
            let shape = sub_mask(kind, parameters);
            let shape_mask = draw(&shape)?;

            if let (Some([x0, y0, x1, y1]), Some(models)) = (object_box, segmenter) {
                let warped = build_mask_source(
                    &prepared_base(&prepared.loaded, &prepared.adjustments),
                    1.0,
                    prepared.loaded.is_raw,
                    &prepared.path,
                    &prepared.adjustments,
                );
                let found = generate_subject_mask(
                    &state.ai_state,
                    &models,
                    &ai_cache_key(&prepared.path, &prepared.adjustments),
                    &warped,
                    shown.point([x0, y0]),
                    shown.point([x1, y1]),
                    true,
                    mask_transform,
                    crate::ai::jobs::source_id_for(&prepared.path),
                )
                .and_then(to_json);
                match found {
                    Ok(mut parameters) => {
                        parameters["grow"] = json!(0);
                        parameters["feather"] = json!(0);
                        parameters["anchor"] = anchor;
                        let share = covered(&draw(&sub_mask("quick-eraser", parameters.clone()))?)
                            / covered(&shape_mask).max(1.0);
                        if share >= MIN_OBJECT_SHARE {
                            parameters["grow"] = json!(area.grow.unwrap_or(DEFAULT_GROW));
                            parameters["feather"] = json!(DEFAULT_FEATHER);
                            let object = sub_mask("quick-eraser", parameters);
                            let mask = draw(&object)?;
                            return Ok((prepared, object, mask, true));
                        }
                    }
                    Err(e) => log::info!("Quick Erase: no object in the box ({e})"),
                }
            }
            Ok((prepared, shape, shape_mask, false))
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    let (fill_mask, mut blend_mask) = generation_masks(&mask)?;
    let removed = if settings.ai_object_removal && settings.ai_gpu_acceleration {
        remove_object(
            &prepared.source,
            &mask,
            &fill_mask,
            false,
            &app_handle,
            None,
        )
        .await?
    } else {
        None
    };
    let (fill, offset) = match removed {
        Some(removal) => {
            blend_mask = removal.blend_mask;
            (removal.patch, removal.offset)
        }
        None => {
            let (fill, x, y) = models::with_lama(&app_handle, &state.ai_init_lock, |lama| {
                crate::ai::lama::run_lama_inpainting(&prepared.source, &fill_mask, lama)
                    .map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| e.to_string())??;
            (fill, (x, y))
        }
    };
    let patch_data = encode_generated_patch(
        &prepared.source,
        &fill,
        offset,
        &blend_mask,
        prepared.is_raw,
        true,
    )?;
    let note = (object_box.is_some() && !object)
        .then_some("No distinct object was recognised in the box, so the whole box was erased");
    Ok(json!({
        "object": object,
        "note": note,
        "patch": {
            "id": uuid::Uuid::new_v4().to_string(),
            "name": name.unwrap_or_else(|| "Quick Erase".into()),
            "visible": true, "invert": false, "isLoading": false, "prompt": "",
            "subMasks": [sub_mask],
            "patchData": patch_data,
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area(value: Value) -> EraseArea {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn areas_are_checked() {
        assert!(
            area(json!({ "rect": [0.1, 0.1, 0.2, 0.3] }))
                .validate()
                .is_ok()
        );
        assert!(
            area(json!({ "polygon": [[0.1, 0.1], [0.2, 0.1], [0.2, 0.3]] }))
                .validate()
                .is_ok()
        );
        for bad in [
            json!({}),
            json!({ "rect": [0.2, 0.1, 0.1, 0.3] }),
            json!({ "rect": [100, 100, 200, 200] }),
            json!({ "rect": [0.0, 0.0, 1.0, 1.0] }),
            json!({ "polygon": [[0.1, 0.1], [0.2, 0.1]] }),
            json!({ "rect": [0.1, 0.1, 0.2, 0.3], "polygon": [[0.1, 0.1], [0.2, 0.1], [0.2, 0.3]] }),
        ] {
            assert!(area(bad.clone()).validate().is_err(), "{bad}");
        }
    }

    #[test]
    fn areas_follow_crop_and_orientation() {
        let adjustments = json!({
            "orientationSteps": 1,
            "crop": { "unit": "px", "x": 100.0, "y": 200.0, "width": 400.0, "height": 600.0 },
        });
        let transform = SourceTransform::from_adjustments("photo.jpg", &adjustments);
        let shown = Shown::new(&transform, (1000, 600));
        assert_eq!(shown.point([0.0, 0.0]), (100.0, 200.0));
        assert_eq!(shown.point([0.5, 1.0]), (300.0, 800.0));

        let frame = MaskTransform::from_adjustments(&adjustments).box_space((1000, 600));
        assert_eq!(frame, (600, 1000));
        let (kind, parameters) = area(json!({ "rect": [0.25, 0.5, 0.5, 0.75] })).shape(shown);
        let mask = draw(
            "photo.jpg",
            &adjustments,
            frame,
            &sub_mask(kind, parameters),
        )
        .unwrap();
        assert_eq!(mask.dimensions(), (1000, 600));
        let share = covered(&mask) / (100.0 * 150.0);
        assert!((0.97..1.03).contains(&share), "{share}");
    }
}
