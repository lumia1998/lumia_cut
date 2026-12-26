import numpy as np
from app.vision import SECOND, compute_reframe_trajectory, inpaint_array, track_template_frames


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


def test_inpaint_array_cleanly_erases_watermark_patch():
    bg = np.full((64, 64, 3), [40, 120, 200], dtype=np.uint8)
    corrupted = bg.copy()
    corrupted[24:36, 24:36] = [255, 255, 255]
    mask = np.zeros((64, 64), dtype=bool)
    mask[24:36, 24:36] = True
    repaired = inpaint_array(corrupted, mask, iterations=40)
    err = np.abs(repaired[mask].astype(float) - bg[mask].astype(float)).mean()
    assert err < 5.0
