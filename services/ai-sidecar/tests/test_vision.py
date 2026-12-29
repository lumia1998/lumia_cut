import numpy as np
from app.vision import SECOND, _ncc_score_map, compute_reframe_trajectory, inpaint_array, track_template_frames


def test_auto_reframe_tracks_subject_moving_left_to_right():
    frames = []
    for i in range(6):
        img = np.full((90, 160, 3), 25, dtype=np.uint8)
        cx = int(28 + i * 20)
        # Bright high-contrast warm skin-like portrait block moving across the horizontal frame
        img[20:65, max(0, cx - 12) : min(160, cx + 12)] = [225, 175, 145]
        frames.append(img)
    kfs = compute_reframe_trajectory(frames, 16 / 9, 9 / 16, 2.0, 3 * SECOND)
    assert len(kfs) >= 2
    # Subject moves left -> right, so layer pan x shifts positive -> negative to keep subject centered
    assert kfs[0]['pose']['x'] > kfs[-1]['pose']['x']
    assert kfs[0]['pose']['scale'] > 1.5


def test_reframe_holds_still_portrait_shots_until_a_cut_and_obeys_trim():
    def portrait(y, background):
        img = np.full((160, 90, 3), background, dtype=np.uint8)
        img[y - 10:y + 10, 25:65] = [225, 175, 145]
        return img
    frames = [portrait(40, 25)] * 4 + [portrait(120, 110)] * 5
    keys = compute_reframe_trajectory(iter(frames), 9 / 16, 16 / 9, 4, 2 * SECOND)
    assert [k['at'] for k in keys] == [0, 3 * SECOND // 4, SECOND, 7 * SECOND // 4]
    assert keys[1]['easing'] == 'hold'
    assert keys[0]['pose'] == keys[1]['pose']
    assert keys[2]['pose'] == keys[3]['pose']
    assert keys[1]['pose']['y'] > 0.5 and keys[2]['pose']['y'] < -0.5
    assert all(k['pose']['x'] == 0 and 3.16 < k['pose']['scale'] < 3.17 for k in keys)
    assert len(compute_reframe_trajectory(frames, 9 / 16, 16 / 9, 4, 1000)) == 1


def test_reframe_long_cut_sequence_fits_project_limit_and_preserves_endpoints():
    frames = (np.full((16, 32, 3), 30 + (i % 2) * 150, dtype=np.uint8) for i in range(240))
    keys = compute_reframe_trajectory(frames, 16 / 9, 9 / 16, 4, 60 * SECOND)
    times = [k['at'] for k in keys]
    assert len(keys) <= 128
    assert times == sorted(set(times))
    assert times[0] == 0 and times[-1] == 239 * SECOND // 4


def test_track_object_follows_moving_patch():
    frames = []
    for i in range(6):
        g = np.full((120, 160), 0.15, dtype=np.float32)
        x = 30 + i * 14
        y = 36 + i * 6
        g[y : y + 20, x : x + 20] = 0.92
        g[y + 6 : y + 14, x + 6 : x + 14] = 0.25
        frames.append(g)
    box = {'x': 30 / 160, 'y': 36 / 120, 'w': 20 / 160, 'h': 20 / 120}
    kfs = track_template_frames(frames, box, 5.0, SECOND)
    assert len(kfs) >= 2
    assert kfs[-1]['pose']['x'] > kfs[0]['pose']['x'] + 0.25
    assert kfs[-1]['pose']['y'] > kfs[0]['pose']['y'] + 0.12
    short = track_template_frames(frames, box, 5.0, SECOND // 60)
    assert [key['at'] for key in short] == [0]


def test_inpaint_array_cleanly_erases_watermark_patch():
    bg = np.full((64, 64, 3), [40, 120, 200], dtype=np.uint8)
    corrupted = bg.copy()
    corrupted[24:36, 24:36] = [255, 255, 255]
    mask = np.zeros((64, 64), dtype=bool)
    mask[24:36, 24:36] = True
    repaired = inpaint_array(corrupted, mask, iterations=40)
    err = np.abs(repaired[mask].astype(float) - bg[mask].astype(float)).mean()
    assert err < 5.0


def test_ncc_score_map_matches_naive_zero_mean_ncc():
    rng = np.random.default_rng(7)
    region = rng.uniform(0.0, 255.0, size=(45, 53)).astype(np.float32)
    template = region[11:27, 17:35].copy() + rng.normal(0, 3.0, size=(16, 18)).astype(np.float32)
    t_zero = template - template.mean()
    t_norm = float(np.linalg.norm(t_zero)) + 1e-6
    fast = _ncc_score_map(region, t_zero, t_norm)
    th, tw = template.shape
    naive = np.empty_like(fast)
    for dy in range(fast.shape[0]):
        for dx in range(fast.shape[1]):
            cand = region[dy : dy + th, dx : dx + tw]
            cz = cand - cand.mean()
            denom = float(np.linalg.norm(cz)) * t_norm
            naive[dy, dx] = float((cz * t_zero).sum() / denom) if denom > 1e-5 else -1.0
    assert np.allclose(fast, naive, atol=1e-4)
