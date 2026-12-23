//! rapidraw-web: additions to upstream's burst denoise, for concert photos.
//!
//! - `match_light`: stage lights change from frame to frame. Upstream averages small changes and rejects large ones, and
//!   the border between both shows as a dark shape or a blotch. Every frame first gets the light of the reference.
//! - `moving_areas`: upstream compares frames pixel by pixel. At a high ISO a moving arm of nearly the same
//!   brightness as what is behind it stays below the noise there and leaves a ghost. Over a wider area the noise
//!   averages out and the movement does not.
//! - `embed_camera_jpeg`: gives the merged DNG the camera's own JPEG of the reference frame, so that "Match camera"
//!   finds the same colours as for the single RAWs.
use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use rayon::prelude::*;

use crate::decode::image_loader::embedded_raw_preview;
use crate::merge::noise::{NoiseModel, lookup};
use crate::merge::raster::{Raster, gaussian_blur};
use crate::render::image_processing::smoothstep;

/// The comparison runs on blocks of this many pixels
const CELL: usize = 4;
/// Sigmas below are in cells: 6, 8 and 40 pixels
const MOTION_SIGMA: f32 = 1.5;
const SHARE_SIGMA: f32 = 2.0;
const SURROUNDING_SIGMA: f32 = 10.0;
/// What the noise of upstream's low band (sigma 1.5 px) is multiplied with by a cell and `MOTION_SIGMA`
const NOISE_LEFT: f32 = 0.24;
const CLAMP: f32 = 8.0;
const ACCEPT: f32 = 3.0;
const REJECT: f32 = 5.0;
/// Real noise is coarser than white noise; at most this much more is taken for noise
const MAX_COARSE_NOISE: f32 = 3.0;
/// Share of rejected pixels around a pixel from which it counts as moving too
const SHARE_FROM: f32 = 0.15;
const SHARE_FULL: f32 = 0.45;

/// In cells: changes of the light over more than 6 pixels are evened out, the noise is finer and averaged as before
const LIGHT_SIGMA: f32 = 1.5;
const LIGHT_FLOOR: f32 = 0.002;
const MAX_LIGHT_GAIN: f32 = 2.0;

const JPEG_EDGE: u32 = 1600;
const JPEG_MIN_EDGE: u32 = 480;
const JPEG_QUALITY: u8 = 92;

fn cell_position(pixel: usize) -> f32 {
    (pixel as f32 + 0.5) / CELL as f32 - 0.5
}

fn cells(data: &[f32], width: usize, height: usize, channels: usize) -> Raster {
    let (columns, rows) = (width.div_ceil(CELL), height.div_ceil(CELL));
    let mut out = Raster::new(columns, rows, channels);
    out.data
        .par_chunks_mut(columns * channels)
        .enumerate()
        .for_each(|(row, line)| {
            let lines = row * CELL..((row + 1) * CELL).min(height);
            for (column, cell) in line.chunks_mut(channels).enumerate() {
                let span = column * CELL..((column + 1) * CELL).min(width);
                let count = (lines.len() * span.len()) as f32;
                for y in lines.clone() {
                    for x in span.clone() {
                        for (c, sum) in cell.iter_mut().enumerate() {
                            *sum += data[(y * width + x) * channels + c];
                        }
                    }
                }
                cell.iter_mut().for_each(|v| *v /= count);
            }
        });
    out
}

/// The aligned frame (and which of its pixels are valid) with the local brightness and colour of the reference
pub fn match_light(
    reference: &Raster,
    (mut aligned, valid): (Raster, Vec<f32>),
) -> (Raster, Vec<f32>) {
    let (width, height) = (aligned.width, aligned.height);
    let weighted = |image: &Raster| {
        let data: Vec<f32> = image
            .data
            .par_chunks(3)
            .zip(valid.par_iter())
            .flat_map_iter(|(p, &v)| [p[0] * v, p[1] * v, p[2] * v])
            .collect();
        gaussian_blur(&cells(&data, width, height, 3), LIGHT_SIGMA)
    };
    let (own, wanted) = (weighted(&aligned), weighted(reference));
    let weight = gaussian_blur(&cells(&valid, width, height, 1), LIGHT_SIGMA);
    // a gain for lit surfaces, an offset for what it does not reach (a beam in the haze, deep black)
    let mut change = Raster::new(own.width, own.height, 6);
    change
        .data
        .par_chunks_mut(6)
        .enumerate()
        .for_each(|(i, out)| {
            let w = weight.data[i].max(1e-3);
            for c in 0..3 {
                let (own, wanted) = (own.data[i * 3 + c] / w, wanted.data[i * 3 + c] / w);
                let gain = ((wanted + LIGHT_FLOOR) / (own + LIGHT_FLOOR))
                    .clamp(1.0 / MAX_LIGHT_GAIN, MAX_LIGHT_GAIN);
                out[c] = gain;
                out[3 + c] = wanted - gain * own;
            }
        });
    aligned
        .data
        .par_chunks_mut(width * 3)
        .enumerate()
        .for_each(|(y, row)| {
            let mut at = [0.0f32; 6];
            for (x, pixel) in row.chunks_mut(3).enumerate() {
                change.bilinear(cell_position(x), cell_position(y), &mut at);
                for c in 0..3 {
                    pixel[c] = pixel[c] * at[c] + at[3 + c];
                }
            }
        });
    (aligned, valid)
}

/// The spread of the differences where nothing moves, 1 for white noise
fn coarse_noise(band: &Raster, channel: usize) -> f32 {
    let mut values: Vec<f32> = band
        .data
        .iter()
        .skip(channel)
        .step_by(3)
        .map(|v| v.abs())
        .collect();
    let quarter = values.len() / 4;
    let (_, value, _) = values.select_nth_unstable_by(quarter, |a, b| a.total_cmp(b));
    (*value / 0.3186).clamp(1.0, MAX_COARSE_NOISE)
}

/// Raises `rejection` (0 = the pixel of this frame is used, 1 = it is not) where something moved.
/// `low` is the smoothed difference between the frame and the reference.
pub fn moving_areas(
    model: &NoiseModel,
    reference: &Raster,
    low: &[f32],
    mut rejection: Vec<f32>,
) -> Vec<f32> {
    let (width, height) = (reference.width, reference.height);
    let level = cells(&reference.data, width, height, 3);
    let mut difference = cells(low, width, height, 3);
    difference
        .data
        .par_iter_mut()
        .zip(level.data.par_iter())
        .enumerate()
        .for_each(|(i, (d, &value))| {
            *d = (*d / lookup(&model.low, i % 3, value)).clamp(-CLAMP, CLAMP);
        });
    // a change of the stage light covers a wide area: only what differs from its surroundings is movement
    let surrounding = gaussian_blur(&difference, SURROUNDING_SIGMA);
    let mut band = gaussian_blur(&difference, MOTION_SIGMA);
    band.data
        .par_iter_mut()
        .zip(surrounding.data.par_iter())
        .for_each(|(b, s)| *b = (*b - s) / NOISE_LEFT);
    let spread: [f32; 3] = std::array::from_fn(|c| coarse_noise(&band, c));

    let mut moving = cells(&rejection, width, height, 1);
    moving
        .data
        .par_iter_mut()
        .zip(band.data.par_chunks(3))
        .for_each(|(m, b)| {
            let distance = (0..3).fold(0.0f32, |d, c| d.max(b[c].abs() / spread[c]));
            *m = m.max(smoothstep(ACCEPT, REJECT, distance));
        });
    // no patchwork of pixels from one and from all frames inside something that moves
    let share = gaussian_blur(&moving, SHARE_SIGMA);
    moving
        .data
        .par_iter_mut()
        .zip(share.data.par_iter())
        .for_each(|(m, &s)| *m = m.max(smoothstep(SHARE_FROM, SHARE_FULL, s)));
    rejection
        .par_chunks_mut(width)
        .enumerate()
        .for_each(|(y, row)| {
            let mut value = [0.0f32];
            for (x, r) in row.iter_mut().enumerate() {
                moving.bilinear(cell_position(x), cell_position(y), &mut value);
                *r = r.max(value[0]);
            }
        });
    rejection
}

/// `size` with a long side of `edge`. The short side is rounded down: upstream compares both pictures at a size it works
/// out with whole numbers from their proportions, and finds no match when the preview is a pixel narrower than the photo.
fn preview_size(edge: u32, size: (usize, usize)) -> (u32, u32) {
    let (long, short) = (size.0.max(size.1), size.0.min(size.1));
    let side = (edge as usize * short / long).max(1) as u32;
    if size.0 >= size.1 {
        (edge, side)
    } else {
        (side, edge)
    }
}

/// The camera's JPEG in `raw`, upright, for a photo of `size`
fn camera_jpeg(raw: &[u8], size: (usize, usize)) -> Option<(Vec<u8>, u32, u32)> {
    let preview = embedded_raw_preview(raw, "", JPEG_MIN_EDGE)?;
    let ratio = |w: f64, h: f64| w / h;
    let wanted = ratio(size.0 as f64, size.1 as f64);
    let found = ratio(preview.width() as f64, preview.height() as f64);
    if (found / wanted - 1.0).abs() > 0.03 {
        return None; // another crop or orientation than the merged photo
    }
    let edge = preview.width().max(preview.height()).min(JPEG_EDGE);
    let (width, height) = preview_size(edge, size);
    let rgb = preview
        .resize_exact(width, height, FilterType::Triangle)
        .into_rgb8();
    let mut out = Cursor::new(Vec::new());
    JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY)
        .encode_image(&rgb)
        .ok()?;
    Some((out.into_inner(), width, height))
}

/// Adds the preview as a second directory to a little-endian TIFF/DNG with one directory
fn append_preview(mut dng: Vec<u8>, (jpeg, width, height): &(Vec<u8>, u32, u32)) -> Vec<u8> {
    // encode_linear_dng ends its only directory with an empty link to the next one
    let word = |at: usize| u32::from_le_bytes(dng[at..at + 4].try_into().unwrap());
    let ifd = word(4) as usize;
    let count = u16::from_le_bytes([dng[ifd], dng[ifd + 1]]) as usize;
    let next = ifd + 2 + count * 12;
    if word(next) != 0 || dng.len() + jpeg.len() + 256 > u32::MAX as usize {
        return dng;
    }
    let align = |out: &mut Vec<u8>| out.resize(out.len().next_multiple_of(2), 0);
    align(&mut dng);
    let bits = dng.len() as u32;
    dng.extend([8u16; 3].iter().flat_map(|v| v.to_le_bytes()));
    let strip = dng.len() as u32;
    dng.extend_from_slice(jpeg);
    align(&mut dng);
    let directory = dng.len() as u32;
    const SHORT: u16 = 3;
    const LONG: u16 = 4;
    let entries = [
        (254u16, LONG, 1u32, 1u32), // a reduced version of the photo
        (256, LONG, 1, *width),
        (257, LONG, 1, *height),
        (258, SHORT, 3, bits),
        (259, SHORT, 1, 7), // JPEG
        (262, SHORT, 1, 6), // YCbCr
        (273, LONG, 1, strip),
        (277, SHORT, 1, 3),
        (278, LONG, 1, *height),
        (279, LONG, 1, jpeg.len() as u32),
        (284, SHORT, 1, 1),
    ];
    dng.extend((entries.len() as u16).to_le_bytes());
    for (tag, kind, count, value) in entries {
        dng.extend(tag.to_le_bytes());
        dng.extend(kind.to_le_bytes());
        dng.extend(count.to_le_bytes());
        dng.extend(value.to_le_bytes());
    }
    dng.extend(0u32.to_le_bytes());
    dng[next..next + 4].copy_from_slice(&directory.to_le_bytes());
    dng
}

/// `dng` with the camera's JPEG of `reference`, or unchanged when there is none that fits
pub fn embed_camera_jpeg(dng: Vec<u8>, reference: &str, size: (usize, usize)) -> Vec<u8> {
    let Some(jpeg) = std::fs::read(reference)
        .ok()
        .and_then(|raw| camera_jpeg(&raw, size))
    else {
        log::info!(
            "merge: no camera JPEG in '{}' for the merged photo",
            reference
        );
        return dng;
    };
    append_preview(dng, &jpeg)
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 480;
    const H: usize = 320;

    /// Noise with a sigma of 0.02, the same on every run
    fn noise(seed: u64) -> impl FnMut() -> f32 {
        let mut state = seed;
        move || {
            let mut sum = 0.0f32;
            for _ in 0..12 {
                state = state
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                sum += (state >> 40) as f32 / (1u64 << 24) as f32;
            }
            (sum - 6.0) * 0.02
        }
    }

    fn frame(seed: u64, light: f32, object: Option<usize>) -> Raster {
        let mut noise = noise(seed);
        let mut image = Raster::new(W, H, 3);
        for y in 0..H {
            for x in 0..W {
                let inside =
                    object.is_some_and(|x0| (x0..x0 + 60).contains(&x)) && (100..220).contains(&y);
                for c in 0..3 {
                    image.data[(y * W + x) * 3 + c] =
                        0.2 * light + if inside { 0.012 } else { 0.0 } + noise();
                }
            }
        }
        image
    }

    fn share(rejection: &[f32], columns: std::ops::Range<usize>) -> f32 {
        let mut sum = 0.0;
        for y in 110..210 {
            for x in columns.clone() {
                sum += rejection[y * W + x];
            }
        }
        sum / (100 * columns.len()) as f32
    }

    fn run(reference: &Raster, other: &Raster) -> Vec<f32> {
        let still = frame(9, 1.0, None);
        let model = NoiseModel::estimate(&frame(8, 1.0, None), &still, &vec![1.0; W * H]).unwrap();
        let mut difference = Raster::new(W, H, 3);
        for (d, (a, r)) in difference
            .data
            .iter_mut()
            .zip(other.data.iter().zip(&reference.data))
        {
            *d = a - r;
        }
        let low = gaussian_blur(&difference, 1.5);
        moving_areas(&model, reference, &low.data, vec![0.0; W * H])
    }

    #[test]
    fn faint_movement_is_found_and_still_areas_are_kept() {
        // the object differs by 0.6 sigma of the noise of one pixel, below what upstream rejects
        let moved = run(&frame(1, 1.0, Some(100)), &frame(2, 1.0, Some(300)));
        assert!(share(&moved, 110..150) > 0.8, "{}", share(&moved, 110..150));
        assert!(share(&moved, 310..350) > 0.8, "{}", share(&moved, 310..350));
        assert!(share(&moved, 200..260) < 0.1, "{}", share(&moved, 200..260));
    }

    #[test]
    fn noise_and_a_change_of_the_light_are_no_movement() {
        let still = run(&frame(3, 1.0, None), &frame(4, 1.0, None));
        assert!(share(&still, 20..460) < 0.02, "{}", share(&still, 20..460));
        let light = run(&frame(5, 1.0, None), &frame(6, 1.03, None));
        assert!(share(&light, 20..460) < 0.05, "{}", share(&light, 20..460));
    }

    #[test]
    fn a_frame_gets_the_light_of_the_reference() {
        let pattern = |x: usize, y: usize| {
            if (x / 2 + y / 2).is_multiple_of(2) {
                0.1
            } else {
                0.12
            }
        };
        let mut reference = Raster::new(W, H, 3);
        let mut lit = Raster::new(W, H, 3);
        for y in 0..H {
            for x in 0..W {
                // a brighter wash everywhere and a beam with a soft edge that is off in the reference
                let beam = smoothstep(200.0, 260.0, x as f32) * 0.05;
                for c in 0..3 {
                    let i = (y * W + x) * 3 + c;
                    reference.data[i] = pattern(x, y);
                    lit.data[i] = pattern(x, y) * 1.4 + beam;
                }
            }
        }
        // outside of the frame there is nothing to compare with
        let mut valid = vec![1.0; W * H];
        for y in 0..H {
            for x in 0..20 {
                valid[y * W + x] = 0.0;
                lit.data[(y * W + x) * 3..][..3].fill(0.0);
            }
        }
        let (matched, _) = match_light(&reference, (lit, valid));
        let mut worst = 0.0f32;
        for y in 0..H {
            for x in 21..W {
                let i = (y * W + x) * 3;
                worst = worst.max((matched.data[i] - reference.data[i]).abs());
            }
        }
        assert!(worst < 0.005, "{worst}");
    }

    #[test]
    fn the_preview_is_never_compared_smaller_than_the_photo() {
        // the long side in PROXY_SHORT_SIDE and shrink of camera_match.rs
        let compared = |w: usize, h: usize| 112 * w.max(h) / w.min(h);
        for size in [
            (5616, 3744),
            (3744, 5616),
            (6000, 4000),
            (6032, 4028),
            (8256, 5504),
            (4000, 3000),
            (5184, 2916),
        ] {
            for edge in [480, 1200, 1600] {
                let (w, h) = preview_size(edge, size);
                assert!(compared(w as usize, h as usize) >= compared(size.0, size.1));
            }
        }
    }

    #[test]
    fn the_camera_jpeg_is_found_again_in_the_merged_dng() {
        use crate::merge::dng::{DngDescription, encode_linear_dng};
        let photo = frame(7, 1.0, Some(100));
        let description = DngDescription {
            make: "Canon",
            model: "Test",
            baseline_exposure: 0.0,
        };
        let dng = encode_linear_dng(&photo, &description).unwrap();
        assert!(embedded_raw_preview(&dng, "", 100).is_none());
        let picture = image::RgbImage::from_pixel(600, 400, image::Rgb([200, 40, 40]));
        let mut jpeg = Cursor::new(Vec::new());
        JpegEncoder::new_with_quality(&mut jpeg, 95)
            .encode_image(&picture)
            .unwrap();
        let with = append_preview(dng.clone(), &(jpeg.into_inner(), 600, 400));
        let found = embedded_raw_preview(&with, "", 480).unwrap().into_rgb8();
        assert_eq!(found.dimensions(), (600, 400));
        assert!(found.get_pixel(300, 200)[0] > 190);
        // the photo itself is still what a RAW reader opens
        let open = |bytes: &[u8]| {
            crate::decode::raw_processing::develop_raw_image(
                bytes, false, 0.0, 0.0, false, false, None,
            )
            .unwrap()
            .image
            .into_rgb32f()
        };
        assert_eq!(open(&with), open(&dng));
    }
}
