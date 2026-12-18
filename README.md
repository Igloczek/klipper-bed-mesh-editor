# Klipper Bed Mesh Editor

A local app for tuning a Klipper bed mesh by hand when the probe can't be trusted.

1. Print a one-layer test sheet (the app can generate the STL).
2. Photograph it: **backlit** (peeled off and held against a white screen; the app has a full-screen Backlight mode for this) or **on the bed**.
3. The app finds the sheet, rectifies it to the mesh grid, classifies every mesh point, and returns a corrected `[bed_mesh]` block.

It runs as a **local web UI** and as an **MCP server**, so an AI agent can run the same loop. Everything stays on your machine. Nothing is hosted.

**New in 1.1: the ladder test.** One print measures the Z error of every bed zone in millimetres, so a full tuning takes at most three prints (see [Ladder test](#ladder-test-three-print-workflow)). **1.2** adds a binding frame (on by default) so the ladder peels off in one piece. **1.4** makes the test prints fail-safe and adds a quick **coarse Z test** for when the global Z is off (see [Staged calibration](#staged-calibration-coarse--ladder--verify)). **1.4.1** links the coarse patches into one peelable sheet, prints them at 0.3 mm, and reads them from the smoothest patch (calibrated on the first real coarse print). **1.5** adds a **probe pre-step**: the printer's own nozzle probe sets the global Z and the coarse bed shape before the ladder, so the coarse print becomes a fallback (see [Probe pre-step](#probe-pre-step-15)). **1.5.1** makes the ladder's frame fail-safe: its band is cut into short staggered pieces, it keeps 5 mm off the bed edge, and fail-safe G-code lifts the frame's own travels (the first real 245 mm frame curled and was dragged). **1.5.2** removes the blobs and spikes the 1.5.1 frame left on every lattice node (the slicer printed a tiny loop there, each with its own retract, lift and prime), reads a ladder whose ribs were never printed or show only faintly (from the corners and the fiducial, at lower confidence), and refuses misshapen automatic outlines. **1.5.4** reads the ladder from its extrusion-line texture (the smoothest patch is right), not from brightness: on the first real 1.5.3 ladder the thin, over-squished −0.06 patches leaked light and the old reading said *nozzle too high, position_endstop +0.06* when it was too close. A smooth see-through patch, a zone with offsets missing but nothing measured, or a one-sided ladder can no longer give a correction in the wrong direction, and new ladders need at least 3 offsets.

## What the classifier looks for

| Class | Appearance | Correction |
|---|---|---|
| OK | thin, uniform, slightly translucent (grey on the bed) | none |
| too close | thick, opaque, cream ridges; wavy grooves (ploughing). Backlit: darker periodic wavy bands | raise (positive delta) |
| too high | gaps between lines, light leaking through, unfused strands, peeling. Backlit: bright or iridescent speckles | lower (negative delta) |

Orientation: mesh row 0 is the bed **front** (the edge with the logo) and column 0 is the **left**. A positive delta raises the nozzle. Take photos with the bed front at the bottom; if you didn't, use rotate or flip.

Corrections are conservative by default: 0.02 mm per unit of badness, smoothed across neighbouring points, clamped to ±0.10 mm per iteration, and rounded to 0.005 mm. With a **session** name, every iteration is saved: input mesh, photo, classification and deltas. The next run then compares each cell against the change that was actually applied and calibrates mm per unit of badness.

## Install

### Option A: download a binary

Get the file for your platform from [Releases](https://github.com/Igloczek/klipper-bed-mesh-editor/releases/latest):

| Platform | File |
|---|---|
| macOS, Apple Silicon | `klipper-bed-mesh-darwin-arm64` |
| macOS, Intel | `klipper-bed-mesh-darwin-x64` |
| Linux x64 | `klipper-bed-mesh-linux-x64` |
| Windows x64 | `klipper-bed-mesh-windows-x64.exe` |

```sh
chmod +x klipper-bed-mesh-darwin-arm64
xattr -d com.apple.quarantine klipper-bed-mesh-darwin-arm64   # macOS only: the binary is unsigned
./klipper-bed-mesh-darwin-arm64            # web UI at http://127.0.0.1:3737
./klipper-bed-mesh-darwin-arm64 --open     # ...and open the browser
```

### Option B: run from the repo

Requires [Bun](https://bun.sh) 1.2 or later.

```sh
git clone https://github.com/Igloczek/klipper-bed-mesh-editor
cd klipper-bed-mesh-editor
bun install
bun run start          # builds the UI, serves http://127.0.0.1:3737
```

## Web UI

Open the app and click **Photo fix** (or *Analyse a Test Print Photo*), then:

1. Paste the `#*# [bed_mesh auto]` block. A whole `printer.cfg` works too.
2. Choose **Backlit** or **On bed** and pick the photo.
3. Check the detected corners. Drag them if needed; the amber edge marks the bed front.
4. Click **Analyse photo** and review the annotated image (orange = raise, blue = lower).
5. Edit any delta, then **Copy** or download the corrected mesh, or open it in the grid editor.

The existing grid editor, image overlay, Backlight mode and STL generator are all still there.

## Staged calibration (probe → ladder → verify)

At most two prints after a few minutes of probing. Each print finishes, at least partly, and gives a reference point even when the printer's global Z is badly off.

| Step | Test | Time (245 mm bed, Vyper profile) | Use it when | Result |
|---|---|---|---|---|
| 0 | **Probe pre-step** (`plan_probe` → the agent sends the commands → `merge_probe`) | ~3 min, no print | Always first, when the probe passes its gate (clean, cold nozzle). | The global Z error as a `position_endstop` change, plus a smooth (plane/quadratic) shape correction of the mesh, so the ladder starts within ~±0.06 mm |
| 1 | **Coarse Z test** (`generate_coarse_test`), *fallback* | ~2.5 min | The probe gate fails (or there is no probe) and the global Z may be off: print head re-mounted or re-tightened, nozzle changed, a print that did not stick. | The global Z error (−0.20…+0.20 mm by default) and what to change: `position_endstop` or a uniform mesh shift |
| 2 | **Ladder** (`generate_ladder_test`) | ~43 min | The global Z is within about ±0.05 mm. | Z error per bed zone → corrected mesh |
| 3 | **Verify**: a uniform sheet (Photo fix) or a second ladder | 10–43 min | After applying the ladder's mesh. | The remaining small errors |

Why: on 2026-12-17 a v1.3 ladder was printed right after the print head had been re-tightened. The nozzle sat more than 0.06 mm too high, so the high-offset patches did not stick, peeled, and were dragged around until the print turned to spaghetti and had to be cancelled at 49%. That print gave no data at all.

### Probe pre-step (1.5)

The Vyper's probe is a strain gauge on the nozzle: it measures where the nozzle itself touches the bed, so it catches what a re-mounted head does to the endstop-to-nozzle distance (0.12 mm on 2026-12-17). It cannot replace the ladder (it agreed with the hand-tuned mesh to ±0.04 mm, the ladder resolves 0.02–0.04), but it removes the big errors before the first print.

1. **`plan_probe(bed_x, bed_y, mesh_text | mesh_min+mesh_max, count_x?, count_y?, inset?, keep_out?, bed_temp?)`** returns probe points (default 5×5, 10 mm inside the mesh bounds, moved off `keep_out` rectangles) and the exact commands for the **agent** to send: `M190` (only with `bed_temp`, before homing), `G28`, `BED_MESH_CLEAR`, the **gate** `PROBE_ACCURACY SAMPLES=10` at the centre, then `G1 X… Y…` / `PROBE` / `G1 Z5` per point, and `BED_MESH_PROFILE LOAD=<profile>` (default `auto`; send it even when the gate fails). The tool sends nothing. It assumes a **nozzle probe** (no probe x/y offset), so the commanded X/Y is where the bed is measured.
2. **Gate.** Stop when `PROBE_ACCURACY` gives a range over 0.045 mm or a standard deviation over 0.015 mm: clean the nozzle (plastic on it gave a 2.37 mm range) and repeat; if it keeps failing, use the coarse test print. With 10 samples the range is about 3 standard deviations, so the two limits agree; the clean run of 2026-12-17 had 0.0375 / 0.011. Both limits can be passed (`max_range`, `max_stdev`).
3. **`merge_probe(mesh_text, probe_log | points+gate, offset?, session?)`** takes the console replies (`probe at X,Y is z=Z`, `probe accuracy results: …`), refuses if the gate failed or had fewer than 10 samples, and compares each reading with the current mesh through the printer's **probe↔mesh offset** (probe − mesh; the gauge triggers after a little overtravel: −0.309 mm on the Vyper, ±0.04 over 6 points). It returns:
   - the **global correction** = the mean difference, as a `position_endstop` change (raising `position_endstop` lowers the nozzle);
   - a **smooth shape correction**: constant, plane or quadratic, each step kept only when an F-test at 1% says it explains more than noise (a flat bed with noise gets no shape), evaluated only inside the probed area and clamped to ±0.10 mm per point; one reading far off the others (a blob) is left out;
   - residual statistics, and the corrected mesh (`mesh` with the `position_endstop` change, or `mesh_with_global` when `position_endstop` stays).

   Log rules: the gate's own samples are never points; only readings after the **last** gate count (an earlier failed attempt and its points are dropped, the reply says how many); a newest-first console copy (Mainsail) is read in reverse; repeated readings at one X,Y are merged by their median; an unfinished gate run is refused. An explicit `gate` must match the log's last gate. A global correction beyond **±0.25 mm** is refused (a wrong offset or sign, or a crash: use the coarse test). When `session` has a calibrated offset, an explicit `offset` more than 0.03 mm from it is refused. With a quadrant of the probed box empty (keep-outs), the shape stops at a plane. `apply_mesh` checks |Δ| against `max_delta` (default 0.10) relative to printer.cfg, so a `mesh_with_global` that shifts every point by more than that is refused there: change `position_endstop` instead. If printer.cfg sets `zero_reference_position`, Klipper re-zeroes the mesh at that point and a mesh-wide shift has no effect: use `position_endstop`.
4. **`calibrate_probe_offset(session, points | probe_log, mesh_text?)`** records the offset from probe points on a **trusted** mesh (right after a ladder pass, same conditions), or a known value (`offset`). Points need a passing gate (`gate` or a `probe_log` with one); without one nothing is recorded. The history lives in `~/.klipper-bed-mesh/sessions/<printer>/session.json` (written atomically); a new value more than 0.03 mm from the history's median is flagged, and `merge_probe` warns while the history spans more than 0.03 mm. Seed a Vyper with `calibrate_probe_offset({session: "vyper", offset: -0.309})` or with the 6 points and their gate in `tests/fixtures/probe-vyper-20261217.json`.

Not verified yet: whether the offset holds between sessions (it was measured once). The earlier "random" probe results were most likely a dirty or hot nozzle; the gate exists for that.

### Coarse Z test

- **Layout:** 9 patches of 18 mm, 5 mm apart, in a 3×3 grid in the bed centre where the mesh error is smallest. Each is printed at one offset: −0.20, −0.15, … +0.20 mm, relative to the current Z (`offsets` changes them, up to ±0.30).
- **One peelable sheet:** neighbouring patches are joined by one 4 mm tab. The tab is part of the *higher* patch, which prints later, and it crosses the gap onto the lower patch's edge by 0.8 mm. So the test peels off in one piece and can be held against a screen. The tab lands on top of the lower patch (its nozzle is higher by the offset difference), never below printed plastic. Tabs are only laid where the two offsets differ by 0.03 mm up to the layer height − 0.1 mm: closer, the nozzle would plough through the lower patch; further apart, the tab would not reach it. The default 3×3 layout stays one connected sheet (9 tabs), and a custom layout that would not is refused. The fail-safe is the ascending print order and the lifted travels; a higher patch that fails can still pull at a neighbour's edge through its tab. OrcaSlicer warns that the objects' paths conflict; that is the tab landing on its neighbour, as intended. `links: false` gives the 1.4.0 loose patches (photograph those on the bed only).
- **Print order:** from the lowest offset (most squish, most likely to stick) to the highest, each patch whole before the next. A late failure can't destroy earlier data. The four corner patches are the four lowest offsets, so the outline the photo is registered on survives a nozzle that is too high. The front-left patch (the lowest) is missing its inner corner, which is the orientation fiducial.
- **0.3 mm layer:** the lowest patch is commanded at layer + lowest offset, which must stay ≥ 0.08 mm. 1.4.0 used a 0.4 mm layer (−0.30…+0.20); on the first real print, with the nozzle ~0.12 mm too high, every patch up to +0.15 still stuck, i.e. 0.27 mm too high on a 0.4 mm layer. A thick layer forgives too much. At 0.3 mm a 0.05 mm step is 17% of the layer instead of 12%, and −0.20 is still 0.10 mm above the bed. If the result is at the end of the range ("at least"), apply it and run the coarse test again.
- **Slicing (OrcaSlicer, project-only settings, revert afterwards, never save presets):** First layer height 0.3, *Others → Special mode → Intra-layer order* = **As object list**. The 3MF lists the patches in print order and turns brims off. On the Vyper profile the slice takes **2 min 22 s** and 1.2 g (1.4.0's 11 patches at 0.4 mm: 2 min 47 s). The travel hop adds a few seconds.
- **`prepare_ladder_gcode`** is always fail-safe for the coarse test. It refuses a slice in another order or at another first-layer height.
- **Photo**, one of:
  - **on the bed:** a sharp photo straight from above, close enough that the extrusion lines show: at least 7 px per mm on the patches. A phone filling the frame with the block is fine (the first real one had 12 px/mm); a printer camera snapshot (~2.4 px/mm on the block) is too coarse and is refused. Use diffuse light, no flash: glare washes out the lines, and glared patches are not read. Pass the corners of the block (the outer corners of the four corner patches); a few px off is fine, corners several mm off are refused.
  - **backlit:** peel the sheet in one piece and hold it flat against a bright screen (Backlight mode), front edge down. Corners are found automatically, and a photo rotated 180° or mirrored is corrected by the fiducial.
- **`analyze_coarse_test`** reads the offset from the **smoothest patch**:
  - too high shows separated extrusion lines (and wavy, pulled-in edges); too close shows squish ridges or grooves; the right one is smooth and uniform;
  - the line texture is measured across the lines (they run along X), each profile averaged along 3 mm of line, against the same along the lines. Bed sparkle and JPEG noise look the same both ways; real lines don't;
  - a unimodal fit over the offsets finds the minimum; a parabola through its neighbours refines it;
  - **missing** (under 30% left) or **torn** (under 75%) patches above the smoothest one count as rougher than any; below it they are left out (a too-close patch can weld to the bed and tear).

  It returns the action:
  - `[stepper_z] position_endstop` by −correction (raising `position_endstop` lowers the nozzle);
  - or the mesh shifted by +correction (pass `mesh_text`; apply with `apply_mesh`);
  - or `SET_GCODE_OFFSET Z_ADJUST` for a quick check.

  Under ±0.025 mm: no change, go on with the ladder. If the smoothest patch is at the end of the range, the result is `out_of_range` with a bound: apply it and repeat the coarse test.
- **It refuses rather than guess** (*uncertain*, no action): when the lines are not resolved (under 7 px/mm), when the texture is not line-shaped (anisotropy under 1.6), when fewer than three patches can be read, when automatic corners can't be trusted (a corner patch or the fiducial missing, the outline not the block's shape, a photo rotated 90° without `rotation`), and when the photo or corners look wrong:
  - two or more patch windows show an edge (corners off) or glare;
  - a patch is missing between printed patches of lower and higher offset;
  - the answer hangs on one patch: leaving any one out reverses it, or moves it by more than 1.5 steps;
  - a "too high" answer rests on a smoothest patch that isn't solid plastic (a thin film from a nozzle far too close also looks smooth).

  The `resolution` field and the notes say which. Blur over two neighbouring patches can still read as "no change" (an under-correction, never the wrong direction); the fine ladder catches it. 1.4.0 read brightness "ridges" as "too close"; on the first real camera snapshot that was PEI sparkle, and it answered *too close by 0.17* when the nozzle was too *high* by ~0.12. That reading is gone; the real photos are now regression tests.
- **If the nozzle may already be too low:** the −0.20 patch is commanded 0.10 mm above the bed, so a nozzle that is already more than 0.10 mm too low scrapes the bed on that first patch. Shift the range up in that case, e.g. `offsets: [-0.1, -0.05, …, 0.3]`.

### Fail-safe ladder (1.4)

- **Print order:** the 3MF lists the ladder's objects in ascending offset (all −0.06 patches, then −0.02, the frame at 0, then +0.02, then +0.06; zones in a serpentine within each offset). With *Intra-layer order = As object list* the patches most likely to stick print first. The Latin squares, and with them the de-confounding of tilt and offset, are unchanged: only the order of printing changed, not where each offset sits. The order is global, not just per zone, which is stronger: every low patch on the bed is done before any high one starts.
- **Travel hop:** `prepare_ladder_gcode` with `fail_safe` (on by default) runs every travel between objects 1 mm (`hop`) above the highest offset, so a patch that peeled and curled up isn't caught and dragged. The Vyper profile's own z-hop is 0. Travels are lifted, not routed around printed patches: a patch curled up by more than the hop can still be hit (`hop` goes up to 3 mm). Since 1.5.1 this includes the frame's own travels on layer 2, which used to run as sliced because they clear every patch: a curled band stands far higher than that. It refuses a slice that isn't in ascending order. A 3MF from v1.3 or older lists the objects in another order, so generate it again. `fail_safe: false` restores the v1.3 behaviour.
- **Web UI:** the browser ladder page still prepares G-code without the fail-safe hop or order check, and has no coarse test. Use the MCP tools for the staged workflow.
- **Print time:** Orca estimates 41 min 32 s (v1.3: 40 min 42 s). The hop adds about 616 mm of Z travel in ~580 short moves, roughly 1.5–2.5 min depending on `max_z_velocity`, so about 43–44 min in total. **1.5.1** (cut band, 5 mm margin, same 144 patches): Orca estimates **48 min 33 s**, 17.3 g; fail-safe preparation inserts 2,555 offset lines with about 2.7 m of Z movement in total (0.1 m without fail-safe), roughly 6–9 min more on the printer depending on `max_z_velocity`.
- **Missing patches:** a patch that is gone (peeled, never stuck) shows the bare screen. It is read as *too high* only when no other patch of the same offset in that zone could be read (a patch read directly is better evidence than one that was lost), and no higher patch in the zone reads right or too close. A very thin too-close patch is see-through and looks missing, and on the real photo #12 two do; those must not count as too high. If the fiducial patch is missing, automatic corners cannot orient the sheet, so every zone is uncertain: pass the corners, which are then trusted as given. Zones that can be read still give a correction (tested with 40% of the patches missing).
- **Per-print cap:** every mesh point moves by at most ±0.02 mm per ladder print (zones read beyond that are listed as capped; apply, print another ladder, analyse again). Blending never carries a neighbouring zone's sign into a zone, and an uncertain zone's points get 0.
- **Known limits** (each costs at most the cap): a see-through film at the lowest offset that tore or is perforated can pass as the rough over-squished patch a lowering needs; too-high patches that barely roughen can make a raise read about one step too far; a defect smaller than a zone (~82 mm) gets its zone's value. A smoothest offset of exactly 0 gives no correction. Follow-ups: [#16](https://github.com/Igloczek/klipper-bed-mesh-editor/issues/16), [#17](https://github.com/Igloczek/klipper-bed-mesh-editor/issues/17), [#18](https://github.com/Igloczek/klipper-bed-mesh-editor/issues/18).
- **No lowering from the low end:** a zone whose smoothest offsets reach the ladder's lowest offset, with nothing rougher below, is uncertain: a see-through film (nozzle too close) is smooth too, so the ladder lowers the nozzle only when it sees rougher too-close patches below the answer.
- **Global shift:** if every zone (at least two) is readable and beyond the ladder on the same side, with no patch missing, the patches of each offset agreeing within 3× in texture and every patch at the end offset smoother than the neighbouring offset, the analysis returns `globalShift` as a diagnosis ("too close everywhere, beyond +0.02 mm" on the default ladder: the nearest offset that read rougher), with **no** `position_endstop` value (a defect smaller than a zone can look the same; measure the global Z with the coarse test) and **no** local mesh: deltas are 0 and the mesh is unchanged. When every readable zone is beyond the same end but these conditions fail (some zones unreadable, torn or inconsistent), there is no global shift and no local correction either: run the coarse Z test. A mesh clamped at the ladder's end would be distorted. Fix the global Z (coarse test), then print the ladder again.

## Ladder test (three-print workflow)

The uniform sheet tells you *which way* each point is off, not *by how much*. The ladder test measures the amount:

1. **Ladder print.** The bed is split into zones (about 80 mm each, fitted to the bed: 3×3 on a bed of about 205-285 mm). Each zone is one solid square of touching patches (about 20 mm), a 4×4 [Latin square](https://en.wikipedia.org/wiki/Latin_square) of Z offsets `-0.06, -0.02, +0.02, +0.06` mm: every offset appears once in every row and every column, so a tilt inside the zone cancels out, and every zone uses a different square. Zones touch each other too, so the whole ladder prints and peels as **one solid sheet**; on a non-square bed each axis gets its own zone count and the block is centred. In each zone some patches come out too close (a thin over-squished film with ridges, which leaks light too), some too high (unmerged lines with gaps), and the right offset is the smoothest one (since 1.5.4; earlier versions read brightness, which a thin too-close patch fakes). One value per zone; neighbouring zones are blended. The zone planes are blended continuously onto the mesh points (each point moves by at most ±0.02 mm per print, see Per-print cap) to give the corrected mesh. A zone that can't be read (too little contrast) gets no correction and is reported.
2. **Uniform sheet** with that mesh, analysed with **Photo fix** for the remaining small errors. The ladder's own patches also calibrate mm per badness unit for this step when you use the same session (backlit photos only).
3. **Final uniform sheet** to confirm.

**Binding frame (default on).** A sheet of 0.2 mm patches at different heights tears easily when you peel it. The frame holds it together and is printed entirely at offset 0:

- **Layer 1:** a 3.5 mm band around the ladder (it is also the photo's border), plus 0.4 mm strips (one first-layer line) between neighbouring patches. Patches are 19 mm on a 245 mm bed (19.75 mm before 1.5.1, with a 0.5 mm margin).
- **Cut band (1.5.1, `band_cut`, default 0.8 mm):** the band is cut across its whole width once per patch cell on each layer; the layer-1 cuts sit at 30% of each cell and the layer-2 cuts at 70%, so the two layers overlap like bricks. On the first real 245 mm frame (1.5.0 and earlier) Orca printed the band as 8 concentric 243 mm loops on layer 1 (3 more on layer 2); they shrank, the band edges curled, the back-right corner peeled and folded, and layer 2 dragged it around (the patches themselves were fine). Cut, no band line is longer than about 25 mm (measured on a real slice; the longest frame lines left are the single 0.4 mm seam strips between patches). Every point of the outline still has at least one layer, so corner detection is unchanged, and the layers overlap at every cut, so the sheet still peels in one piece. `band_cut: 0` gives the continuous band. With cuts the band must be at least 3.5 mm (on a 3 mm band the one-layer cuts let a whole-patch registration error pass the band check in synthetic tests), and the cuts must stay 0.3 mm clear of the ribs. The default **margin** is now 5 mm (was 0.5): the band lay on the outermost 4 mm of the bed, outside the probed mesh.
- **Layer 2:** a 1.2 mm lattice over every seam and over the band, lying 0.4 mm on each patch's edge (v1.2: 1.8 mm ribs on 0.9 mm strips, 0.45 mm). Each patch keeps about 18.5 mm of clear interior on a 245 mm bed; the layout requires at least 7 mm. It is one extra object, `L_frame`, two layers high. Each rib stands on a layer-1 strip, so nothing floats: Orca prints the ribs as walls, with no bridges.
- **No grooves between patches:** the 3MF sets elephant-foot compensation to 0 on every ladder object. It is a per-object setting stored in the 3MF, so your saved profile is not changed. With a profile value of 0.15 mm, Orca shrank each object's first layer by 0.15 mm per side, which left a 0.3 mm groove between neighbouring patches (seen on a real v1.1 print). With the override the beads touch, checked on a real slice. The override is read by OrcaSlicer and Bambu Studio; in other slicers (PrusaSlicer, SuperSlicer), set elephant-foot compensation to 0 for this print yourself.
- **Analysis** scores only the clear interior of each patch, 2 mm inside the ribs. It also locates the ribs in the photo, which are dark runs near every seam that are at least 10% darker than the brighter patches around them (their centre counts, so wide ribs work too), and moves the scoring windows to match. That corrects corner misregistration of up to `min(4.5, patch/2 − rib/2 − 0.3)` mm (4.5 mm on a 245 mm bed, about 3.4 mm with 9 mm patches). Every zone is reported uncertain and nothing is corrected, rather than reading the ribs as ridges, in two cases:
  - fewer than 85% of either axis's ribs are found;
  - the fitted shift is larger than that range;
  - the non-repeating outer band is not where the fit puts it, which catches a whole-patch error. The band must be at least 3 mm and at least rib/2 + 1.5 mm wide for this check (the defaults: 3.5 mm band, 1.2 mm rib); the band's cuts (one layer thick) are left out of it. The fiducial notch is left open.

  Exception (1.5.2): the windows may be placed from the corners alone, at zone confidence × 0.6, when the fiducial is clearly found where the corners put them (not merely trusted because its patch is missing) and either
  - the ribs are **absent** (a print cancelled during the frame's second layer) and the corners were given by hand: a search across the whole cell finds no displaced lattice on either axis, fewer than half of each axis's seams show a rib, and those found sit within 1.5 mm of where the corners put them; or
  - the ribs are **faint** (a sheet also lit from the front: the ribs' lit top edge cancels the dark line, so too few are found to register): none is found displaced, each axis shows ribs at ≥ 15% of its seams with a median offset ≤ 1.5 mm, and in every zone the ribs found on both axes sit within 1.5 mm of the grid, with at least one axis showing a rib at half the zone's seams. Automatic corners are allowed here: the ribs found confirm them.

  The reading is then repeated with the corners moved by 3 mm (the whole sheet along each axis, and each corner outward); zones that change sign, move by more than half an offset step, or stop being readable are reported uncertain, as are out-of-range zones, and no global shift is inferred. Corners that are off while the ribs are there are still refused. Zones where every offset reads right are reported as such ("no clear defect at any offset") and get no correction. Automatic corners whose outline is not the sheet's shape (not convex, or opposite sides or aspect more than 30% off, the aspect checked either way round: a torn edge or strings pulled a corner away) are refused rather than rotated into a reading.

  Each offset's score in a zone is the median of its patches, so one odd patch does not move the zone. A zone gets an in-zone slope only when it shows both too-close and too-high patches, and that slope is limited to one offset step beyond the ladder's range. A zone that is all on one side is read as flat at the ladder's end and flagged for a wider ladder; it is not extrapolated. On the first real framed print, v1.2 extrapolated such a zone to +0.14 mm where the visual error was about +0.03..0.04 mm; v1.3 reads +0.05. Automatic corners also work when the sheet stands on a dark monitor bezel in front of a warm-white screen.

  The fiducial is read after the windows are moved. If you give the corners yourself and the fiducial is not clearly where they put it (rotated, mirrored or shifted corners), every zone is reported uncertain too. Zones reported uncertain this way get no wider-ladder advice.
- **Limit:** layer 2 is printed at twice the layer height, so with the frame the highest offset must be at most the layer height − 0.1 mm (+0.10 at 0.2 mm layers). A wider ladder suggested by the analysis respects that limit. To test higher offsets, use `frame: false` or a thicker layer.
- **Print time (v1.3):** the 3MF also carries per-object slicer settings (checked on real OrcaSlicer slices; Bambu Studio reads the same file but was not tested; your saved profiles are not changed). Patches get one wall and solid infill along X. The frame gets no overhang detection or overhang slow-down: its ribs rest on the patches, which are other objects, so v1.2's ribs were sliced as overhangs and crawled. It also gets enough wall loops that ribs and band are all walls, concentric top/bottom, and wall lines rib/2 wide, so two 0.6 mm lines fill a 1.2 mm rib. These widths assume a 0.4 mm nozzle; for another nozzle pass `strip`/`rib` to match (the frame keeps the profile's line widths when rib/2 is outside 0.42–0.65 mm). Measured in Orca on a 245×245 bed (Anycubic Vyper profile, 75/150 mm/s first layer, 2000 mm/s² first-layer acceleration): v1.2 default (400 patches) 1 h 29 min; v1.3 default (144 patches) **40 min 42 s**, 17.5 g, 692 retractions instead of 2,884. First-layer infill on short lines is acceleration-bound, so the patch count matters most: with 4×4 zones of 4×4 (256 patches) the same settings give 48 min, and 3×3 zones of 5×5 give 45 min. Orca warns that "L_frame is too close to others"; that check is for printing object by object, and it does not matter for a normal layer-by-layer print.
- **Turning it off:** `frame: false` (MCP), or untick *Binding frame* in the web UI: touching patches only (the v1.1 geometry), no band.

Slice with the layer height in the layout (`layer_height`, 0.2 mm by default) for both layers.

How the offsets get into the print: every patch is a separate named object (`L_z<zx>_<zy>_r<i>c<j>_<offset>`, e.g. `L_z1_2_r3c0_p04`). You slice the 3MF with your normal OrcaSlicer profiles (no saved profile changes, no post-processing scripts), and `prepare_ladder_gcode` inserts `SET_GCODE_OFFSET Z_ADJUST=<delta> MOVE=1` lines around each object's G-code:

- **Patch:** set to the patch's offset just before its first extrusion, after the travel to it. The slicer's wipe right after a patch stays at that height.
- **Travel:** once a patch exists, every travel outside the patch being printed runs at `max(0, largest offset)`, including patch → brim ear → patch. The nozzle never drags through a patch that was printed higher. This matters when z-hop is off in the profile.
- **Other extrusions** (brim ears, skirt, purge): at 0, set after the travel to them.
- **Other commands** (macros between patches): at the lift, so the nozzle is never lowered in place over a fresh patch. Firmware retraction, fan, acceleration and pressure-advance commands are left alone, and relative and absolute extrusion are both tracked.
- **Frame (`L_frame`):** at 0 like the other extrusions, with the same travel and command rules on layer 1. On layer 2 the nozzle is at twice the layer height. When the layer height ≥ lift + `max(lift, 0.1 mm)` (true for the defaults: 0.2 ≥ 0.08 + 0.1), that clears every patch by the margin, so travels and commands there run as sliced, without lifts, except in fail-safe mode (the default since 1.4), which since 1.5.1 lifts those travels and commands too. Otherwise they are lifted as on layer 1. This applies to any travel that clears every patch by that margin along its whole path and is not below anything else printed. A move that changes X/Y and Z together (slope lift, a layer-change travel, a spiral lift `G2 Z… I… J…`) is judged by its lower end, because it climbs at a slant. A travel after an object's label never skips the lift, because if that object is excluded, Klipper drops its moves, including its z-hop. A command never skips the lift while the offset is negative. The lift for a travel or command that follows an object's label (with no extrusion since) goes before the first such label, so it happens even when that object is excluded. A wipe after an object's end label is an ordinary travel and runs at the lift; it ends over the patch just printed, so it never counts as moving away before a lower patch.
- **Bed clearance:** refuses if the lowest patch would print less than 0.08 mm above the bed (first-layer height from the G-code plus the most negative offset).

`Z_ADJUST` is relative, so a base offset from you or a macro is kept. The cumulative adjustment ends at exactly 0: right before the end G-code's first command the nozzle is lifted in place (upward only) and the final reset follows without `MOVE=1`, so the nozzle stays lifted until the end G-code's first absolute Z move and `PRINT_END` runs at your own offset (a macro that sets an absolute `SET_GCODE_OFFSET Z=` works as usual). Without `MOVE`, Klipper applies the change only on the next absolute Z move; if the file has one after that point that goes below the highest patch's Z + the lift, the reset stays at the end of the file instead and the tool warns you. Moves inside macros such as `PRINT_END` can't be seen in the file; they start with the nozzle at the ladder's top, so only a macro that drops to an absolute Z below that before lifting would be a problem. Every original line is kept byte for byte, and a second line-by-line pass over the output re-checks every extrusion, travel and command before the file is written (it shares the line classifier with the planner; the tests add a third, separate check). The tool refuses extra copies or duplicates of a patch and any `SET_GCODE_OFFSET`, `RESTORE_GCODE_STATE`, `M290` or `G92` after the first patch. The lift before the next patch goes before that patch's label, so the lift happens on a move the nozzle really makes even if that object is cancelled with `EXCLUDE_OBJECT` (Klipper drops an excluded object's moves; the offset commands inside it still run).

Because patches touch, the nozzle overlaps the edge of the neighbouring patch by a fraction of a line width, so the seams between patches are smeared; the analysis reads the patch centres, away from the seams. The bed-clearance check uses the slicer's first-layer Z; a base offset you set yourself (for example in `PRINT_START`) is assumed to be your calibrated zero.

**If you cancel a ladder print,** the adjustment in effect stays active in Klipper: run `SET_GCODE_OFFSET Z=<your usual offset>` (normally 0) or `FIRMWARE_RESTART` before the next print. The prepared file starts with a comment saying so.

Labels can be Klipper `EXCLUDE_OBJECT_START/END` (Orca "Exclude objects") or Orca's `; printing object …` comments (Orca "Label objects", on by default for Klipper printers). If the G-code uses `EXCLUDE_OBJECT_*` but your `printer.cfg` has no `[exclude_object]` section, Klipper reports `Unknown command` for those lines. The messages are harmless: the print and the offsets are not affected. Add an empty `[exclude_object]` section to `printer.cfg` to silence them; it also lets you cancel single patches. The `prepare_ladder_gcode` summary reminds you of this.

Practicality of the default (144 patches + the frame), checked with OrcaSlicer on a 245×245 bed:

- **Slicing:** 2 layers; estimated print 40 min 42 s, 17.5 g (v1.2's 400 patches: 1 h 29 min, 19.9 g).
- **G-code:** about 0.9 MB.
- **Offset lines:** `prepare_ladder_gcode` takes about 0.1 s and adds 573 `SET_GCODE_OFFSET` lines (one apply line per patch, travel lifts and base-height resets on layer 1, and 2 lines at the end); on layer 2 only the lift into its first travel and the base height before its first extrusion.

Each of those lines is a small Z move, so the result depends on your Z axis repeating 0.04 mm steps. Choose the offsets to match: a wider ladder (e.g. `[-0.119, -0.046, 0.027, 0.1]` with the frame at 0.2 mm layers, or `[-0.12, -0.06, 0, 0.06, 0.12]` with `frame: false`) needs coarser steps, and analysis suggests one when a zone is out of range.

**Photo:** peel the sheet and photograph it **backlit** (Backlight mode), front edge at the bottom if possible. Rotation and mirroring are found from the fiducial, a missing back corner of one patch in the front-left zone.

**Sign convention:** if the patch printed at offset `o` looks right, the nozzle there is too close by `o`, so the mesh delta is `+o` (a positive delta raises the nozzle).

In the web UI: **Photo fix → Ladder test**, then (1) download the 3MF and layout, (2) choose the sliced G-code to get the prepared file, (3) analyse the photo.

## MCP server

```sh
klipper-bed-mesh mcp          # or, from the repo: bun run mcp
```

Claude Code:

```sh
claude mcp add bed-mesh -- /path/to/klipper-bed-mesh-darwin-arm64 mcp
# from the repo:
claude mcp add bed-mesh -- bun /path/to/klipper-bed-mesh-editor/server/main.ts mcp
```

Claude Desktop, Cursor, or any client with a JSON config:

```json
{
  "mcpServers": {
    "bed-mesh": {
      "command": "/path/to/klipper-bed-mesh-darwin-arm64",
      "args": ["mcp"],
      "env": { "MOONRAKER_URL": "http://printer.local" }
    }
  }
}
```

### Tools

| Tool | What it does |
|---|---|
| `correct_mesh(mesh_text, image_path \| image_base64, mode, corners?, rotation?, flip?, session?, max_delta?, mm_per_unit?)` | Corrected `[bed_mesh]` block, delta grid, per-cell class and confidence, and the path of an annotated PNG (also attached as an image) |
| `get_history(session)` | Stored iterations (and ladder analyses) of a session |
| `generate_ladder_test(bed_x, bed_y, zones_x?, zones_y?, offsets?, patch_size?, layer_height?, gap?, margin?, frame?, band?, strip?, rib?, band_cut?, out_dir?)` | Writes the ladder 3MF (one named object per patch, plus the binding frame `L_frame` unless `frame: false`) and its layout JSON |
| `generate_coarse_test(bed_x, bed_y, offsets?, layer_height?, patch_size?, gap?, links?, out_dir?)` | Writes the coarse Z test 3MF (one object per offset, in print order, linked by tabs into one peelable sheet) and its layout JSON |
| `analyze_coarse_test(image_path \| image_base64, layout, mode, mesh_text?, corners?, rotation?, flip?)` | Global Z correction (best offset, status, confidence), the `position_endstop` change, the shifted mesh, per-patch state and an annotated PNG |
| `plan_probe(bed_x, bed_y, mesh_text? \| mesh_min+mesh_max, count_x?, count_y?, inset?, keep_out?, bed_temp?, profile?, lift_z?)` | Probe points and the Klipper commands for the agent (gate first, `BED_MESH_CLEAR`, `PROBE` per point). Sends nothing |
| `merge_probe(mesh_text, probe_log? \| points+gate, offset?, session?, max_range?, max_stdev?, max_model?)` | Refuses on a failed gate; otherwise the global correction (`position_endstop` change), the smooth shape correction (≤ ±0.10 mm), the corrected meshes and residual statistics |
| `calibrate_probe_offset(session, points? \| probe_log?, mesh_text?, offset?, note?)` | Records the probe↔mesh offset in the printer's history; flags a drift > 0.03 mm |
| `prepare_ladder_gcode(gcode_path, layout, out_path?, fail_safe?, hop?)` | Writes a **new** G-code file with per-patch `SET_GCODE_OFFSET Z_ADJUST=… MOVE=1` lines, for the ladder or the coarse test. `fail_safe` (default true, always on for the coarse test): travel hop (default 1 mm) above the highest offset, and ascending print order required. Fails and writes nothing when labels are missing, an object is unknown, the layout does not match, the order is wrong in fail-safe mode, the offsets would not return to 0, or any \|offset\| exceeds 0.20 mm (0.30 for the coarse test). Does not upload or start anything |
| `analyze_ladder(image_path \| image_base64, layout, mesh_text, corners?, max_delta?, session?)` | Per-zone error (plane fit, confidence, out-of-range direction), mesh delta grid, corrected mesh and annotated PNG; every point moves by at most ±0.02 mm per print (and ±`max_delta`, default 0.15, max 0.20). Missing patches are read as too high; a global shift is reported instead of a local mesh |
| `printer_status` * | Read-only Klipper state, print state and loaded mesh profile |
| `get_mesh(profile?)` * | Read-only: the `[bed_mesh]` block from `printer.cfg` via the Moonraker file API |
| `capture_bed` * | Only when idle. Runs `G28`, `G90`, `G1 Z150 F600`, `G1 X-3 Y135 F6000`, `M400`, then saves a webcam snapshot |
| `apply_mesh(mesh_text, max_delta?)` * | Only when idle, only `[bed_mesh auto]`, and no point may move more than ±`max_delta` (default 0.10 mm, hard cap 0.20 mm; pass more only for a ladder correction) from the mesh in `printer.cfg`. Backs up `printer.cfg`, replaces **only** the point rows of `[bed_mesh auto]` (every other line is kept from the printer copy), uploads it, runs `FIRMWARE_RESTART`, then `G28` (so `idle_timeout` keeps working), and verifies the stored `auto` profile. The active profile is reported separately, since Klipper may not load one until a print starts |

\* Available only when `MOONRAKER_URL` is set. No tool can start a print, send arbitrary G-code, or change anything in `printer.cfg` outside the point rows of `[bed_mesh auto]`.

**Reliability.** Backlit photos (peeled sheet on a white screen, see Backlight mode) are what the classifier is tuned and tested on. On-bed photos work for strong defects but are less reliable, and low-resolution printer-webcam shots taken by `capture_bed` are the least reliable: treat their result as a hint and confirm with a backlit photo before applying.

### Environment

| Variable | Default | |
|---|---|---|
| `PORT` | `3737` | web UI port (or `--port`) |
| `BED_MESH_HOME` | `~/.klipper-bed-mesh` | session history: `sessions/<name>/session.json` plus photos |
| `MOONRAKER_URL` | – | enables the printer tools |
| `MOONRAKER_SNAPSHOT_URL` | `$MOONRAKER_URL/webcam/?action=snapshot` | webcam snapshot URL |

## Development

```sh
bun install
bun test                      # unit tests, including classifier vs. labelled fixtures
bun run typecheck             # vue-tsc -b (app + server + tests)
bun run dev:server & bun run dev   # Vite UI with /api proxied to the local server
bun scripts/mcp-smoke.ts      # spawn the MCP server, call correct_mesh and the three ladder tools on fixtures
bun run compile               # binary for this machine -> release/
bun run compile:all           # darwin-arm64, darwin-x64, linux-x64, windows-x64
```

### Release

1. Bump `version` in `package.json`, then run `bun test`, `bun run typecheck` and `bun scripts/mcp-smoke.ts`.
2. Empty `release/`, run `bun run compile:all` (it also writes `release/SHA256SUMS.txt`), then run `bun scripts/mcp-smoke.ts ./release/klipper-bed-mesh-darwin-arm64`.
3. `gh release create vX.Y.Z release/* --title vX.Y.Z --notes "..."`. This uploads the binaries and `SHA256SUMS.txt`.

The Vercel project only serves `redirect/index.html`, a static redirect to the releases page. See `vercel.json`.
