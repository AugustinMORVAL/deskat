//! Hit-testing the cursor against the cat's current frame mask (PLAN.md §2 rule 4).
//! Mask encoding: src/types/assets.ts `FrameSprite.mask` (1 bit/px, row-major, MSB first, base64).

use std::collections::HashMap;

use base64::Engine;
use serde::Deserialize;

/// Mirror of `HitRegion` in src/types/ipc.ts.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HitRegion {
    pub id: String,
    pub x: f64,
    pub y: f64,
    /// Logical points per art pixel (float, e.g. 0.5 on Retina at native size).
    pub scale: f64,
    pub mirrored: bool,
    pub mask_w: u32,
    pub mask_h: u32,
    /// Omitted when only the position/scale/mirroring changed: the previous mask is kept.
    pub mask: Option<String>,
}

/// A `HitRegion` with its mask decoded once, so the 60 Hz test never allocates.
#[derive(Debug)]
pub struct Mask {
    x: f64,
    y: f64,
    scale: f64,
    mirrored: bool,
    w: u32,
    h: u32,
    bits: Vec<u8>,
}

impl Mask {
    /// Builds the new region, reusing `prev`'s decoded bits when `r.mask` is omitted.
    pub fn update(prev: Option<&Mask>, r: &HitRegion) -> Result<Self, String> {
        if !(r.scale.is_finite() && r.scale > 0.0) {
            return Err(format!("invalid scale {}", r.scale));
        }
        let bits = match (&r.mask, prev) {
            (Some(m), _) => base64::engine::general_purpose::STANDARD
                .decode(m)
                .map_err(|e| format!("mask is not base64: {e}"))?,
            (None, Some(p)) if p.w == r.mask_w && p.h == r.mask_h => p.bits.clone(),
            (None, _) => return Err("mask omitted but no previous mask of that size".into()),
        };
        let need = (r.mask_w as usize * r.mask_h as usize).div_ceil(8);
        if bits.len() < need {
            return Err(format!("mask has {} bytes, {}x{} needs {need}", bits.len(), r.mask_w, r.mask_h));
        }
        Ok(Mask { x: r.x, y: r.y, scale: r.scale, mirrored: r.mirrored, w: r.mask_w, h: r.mask_h, bits })
    }

    /// Global logical points. True = opaque pixel under the cursor.
    pub fn hit(&self, lx: f64, ly: f64) -> bool {
        let fx = ((lx - self.x) / self.scale).floor();
        let fy = ((ly - self.y) / self.scale).floor();
        if fx < 0.0 || fy < 0.0 || fx >= self.w as f64 || fy >= self.h as f64 {
            return false;
        }
        let (mut px, py) = (fx as usize, fy as usize);
        if self.mirrored {
            px = self.w as usize - 1 - px;
        }
        let i = py * self.w as usize + px;
        (self.bits[i >> 3] >> (7 - (i & 7))) & 1 == 1
    }
}

/// The whole set of hit regions (cat, toys, ...), keyed by `HitRegion.id`.
#[derive(Debug, Default)]
pub struct Regions(HashMap<String, Mask>);

impl Regions {
    /// Replaces the whole set. A region without `mask` keeps that id's previous bits. All or
    /// nothing: on error the previous set is left untouched.
    pub fn replace(&mut self, regions: &[HitRegion]) -> Result<(), String> {
        let next = regions
            .iter()
            .map(|r| Mask::update(self.0.get(&r.id), r).map(|m| (r.id.clone(), m)).map_err(|e| format!("{}: {e}", r.id)))
            .collect::<Result<HashMap<_, _>, _>>()?;
        self.0 = next;
        Ok(())
    }

    /// Global logical point over an opaque pixel of any region. No allocation.
    pub fn hit(&self, x: f64, y: f64) -> bool {
        self.0.values().any(|m| m.hit(x, y))
    }

    /// Point within `art` art pixels (at the region's scale, at least `min` points) of some
    /// region's cell box. Empty set: false.
    pub fn near(&self, x: f64, y: f64, art: f64, min: f64) -> bool {
        self.0.values().any(|m| {
            let (w, h, r) = (m.w as f64 * m.scale, m.h as f64 * m.scale, (art * m.scale).max(min));
            x > m.x - r && x < m.x + w + r && y > m.y - r && y < m.y + h + r
        })
    }

    /// Centre of region `id`'s cell box (perf harness).
    pub fn centre(&self, id: &str) -> Option<(f64, f64)> {
        self.0.get(id).map(|m| (m.x + m.w as f64 * m.scale / 2.0, m.y + m.h as f64 * m.scale / 2.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builds a mask from rows of '#' (opaque) and '.' (transparent).
    fn mask(rows: &[&str], x: f64, y: f64, scale: f64, mirrored: bool) -> Mask {
        let (w, h) = (rows[0].len() as u32, rows.len() as u32);
        let mut bytes = vec![0u8; (w as usize * h as usize).div_ceil(8)];
        for (py, row) in rows.iter().enumerate() {
            for (px, c) in row.chars().enumerate() {
                if c == '#' {
                    let i = py * w as usize + px;
                    bytes[i >> 3] |= 1 << (7 - (i & 7));
                }
            }
        }
        let mask = base64::engine::general_purpose::STANDARD.encode(bytes);
        Mask::update(None, &HitRegion { id: "t".into(), x, y, scale, mirrored, mask_w: w, mask_h: h, mask: Some(mask) }).unwrap()
    }

    // 5x3, opaque pixels at (0,0), (4,0) and (2,1): exercises bit order across a byte boundary
    // (i = 0, 4, 7) and the last bit of the first byte.
    const ROWS: &[&str] = &["#...#", "..#..", "....."];

    #[test]
    fn decodes_msb_first_and_edges() {
        let m = mask(ROWS, 0.0, 0.0, 1.0, false);
        assert!(m.hit(0.0, 0.0));
        assert!(m.hit(0.99, 0.99));
        assert!(!m.hit(1.0, 0.0));
        assert!(m.hit(4.5, 0.5)); // last column
        assert!(m.hit(2.5, 1.5));
        assert!(!m.hit(2.5, 2.5)); // last row, empty
        assert!(!m.hit(-0.01, 0.0)); // just outside left
        assert!(!m.hit(5.0, 0.0)); // just outside right
        assert!(!m.hit(0.0, 3.0)); // just outside bottom
    }

    #[test]
    fn honours_offset_and_scale() {
        let m = mask(ROWS, 100.0, 50.0, 3.0, false);
        // Art pixel (2,1) covers logical [106,109) x [53,56).
        assert!(m.hit(106.0, 53.0));
        assert!(m.hit(108.99, 55.99));
        assert!(!m.hit(109.0, 54.0));
        assert!(!m.hit(105.99, 54.0));
        // 2 px outside the silhouette is click-through.
        assert!(!m.hit(104.0, 54.0));
        assert!(!m.hit(111.0, 54.0));
        assert!(!m.hit(107.0, 51.0)); // (2,0) is transparent
    }

    #[test]
    fn honours_fractional_scale() {
        // Retina at native size: 0.5 logical points per art pixel.
        let m = mask(ROWS, 10.0, 10.0, 0.5, false);
        // Art pixel (2,1) covers logical [11.0,11.5) x [10.5,11.0).
        assert!(m.hit(11.0, 10.5));
        assert!(m.hit(11.49, 10.99));
        assert!(!m.hit(11.5, 10.5));
        assert!(!m.hit(10.99, 10.5));
        // 2 px outside the 2.5 x 1.5 pt cell is click-through.
        assert!(!m.hit(8.0, 10.5));
        assert!(!m.hit(14.5, 10.5));
        let mm = mask(ROWS, 10.0, 10.0, 0.5, true);
        assert!(mm.hit(11.0, 10.5)); // centre column is symmetric
        assert!(mm.hit(10.0, 10.0)); // (4,0) mirrored to (0,0)
    }

    #[test]
    fn honours_mirroring() {
        let rows = &["##...", ".....", "....."];
        let m = mask(rows, 0.0, 0.0, 2.0, true);
        // Mirrored: art column 0,1 appear at drawn columns 4,3 => logical x in [6,10).
        assert!(m.hit(6.0, 0.0));
        assert!(m.hit(9.99, 1.99));
        assert!(!m.hit(5.99, 0.0));
        assert!(!m.hit(0.0, 0.0));
    }

    #[test]
    fn rejects_short_or_bad_masks() {
        let bad = |mask: &str, scale| {
            Mask::update(None, &HitRegion { id: "t".into(), x: 0.0, y: 0.0, scale, mirrored: false, mask_w: 181, mask_h: 181, mask: Some(mask.into()) })
        };
        assert!(bad("AAAA", 1.0).is_err());
        assert!(bad("!!", 1.0).is_err());
        assert!(bad("AAAA", 0.0).is_err());
    }
}

#[cfg(test)]
mod update_tests {
    use super::*;

    #[test]
    fn omitted_mask_reuses_previous_bits() {
        let r = |mask: Option<&str>, x| HitRegion { id: "cat".into(), x, y: 0.0, scale: 1.0, mirrored: false, mask_w: 8, mask_h: 1, mask: mask.map(Into::into) };
        let first = Mask::update(None, &r(Some("gA=="), 0.0)).unwrap(); // 0b1000_0000: pixel 0 opaque
        let moved = Mask::update(Some(&first), &r(None, 10.0)).unwrap();
        assert!(moved.hit(10.5, 0.5));
        assert!(!moved.hit(0.5, 0.5));
        assert!(Mask::update(None, &r(None, 0.0)).is_err());
    }
}

#[cfg(test)]
mod regions_tests {
    use super::*;

    // 8x1 masks: "gA==" = pixel 0 opaque, "AQ==" = pixel 7 opaque.
    fn r(id: &str, x: f64, mask: Option<&str>) -> HitRegion {
        HitRegion { id: id.into(), x, y: 0.0, scale: 1.0, mirrored: false, mask_w: 8, mask_h: 1, mask: mask.map(Into::into) }
    }

    #[test]
    fn near_scales_with_the_region() {
        let mut rs = Regions::default();
        rs.replace(&[r("cat", 100.0, Some("gA=="))]).unwrap(); // 8x1 cell at (100, 0), scale 1
        assert!(rs.near(150.0, 1.0, 50.0, 0.0) && !rs.near(160.0, 1.0, 50.0, 0.0));
        assert!(rs.near(160.0, 1.0, 50.0, 60.0)); // the floor in points wins
        assert!(!Regions::default().near(0.0, 0.0, 1e9, 1e9));
    }

    #[test]
    fn any_region_hits() {
        let mut rs = Regions::default();
        rs.replace(&[r("cat", 0.0, Some("gA==")), r("yarn", 100.0, Some("AQ=="))]).unwrap();
        assert!(rs.hit(0.5, 0.5)); // cat pixel 0
        assert!(rs.hit(107.5, 0.5)); // yarn pixel 7
        assert!(!rs.hit(100.5, 0.5)); // yarn pixel 0 is transparent
        assert!(!rs.hit(50.0, 0.5));
    }

    #[test]
    fn replace_keeps_masks_per_id_and_drops_missing_ids() {
        let mut rs = Regions::default();
        rs.replace(&[r("cat", 0.0, Some("gA==")), r("yarn", 100.0, Some("AQ=="))]).unwrap();
        // Cat moves without resending its mask; yarn is gone.
        rs.replace(&[r("cat", 10.0, None)]).unwrap();
        assert!(rs.hit(10.5, 0.5));
        assert!(!rs.hit(0.5, 0.5));
        assert!(!rs.hit(107.5, 0.5));
        // A new id must send its mask.
        assert!(rs.replace(&[r("box", 0.0, None)]).is_err());
    }

    #[test]
    fn failed_replace_leaves_previous_set() {
        let mut rs = Regions::default();
        rs.replace(&[r("cat", 0.0, Some("gA=="))]).unwrap();
        assert!(rs.replace(&[r("cat", 50.0, None), r("bad", 0.0, Some("!!"))]).is_err());
        assert!(rs.hit(0.5, 0.5));
        assert!(!rs.hit(50.5, 0.5));
    }
}
