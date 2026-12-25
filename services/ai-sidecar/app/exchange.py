"""Local, single-scene timeline adapters. Media probing stays in the editor."""

import json
import sys
from pathlib import Path
from fractions import Fraction
from urllib.parse import urlsplit, unquote
from xml.etree import ElementTree as ET
from defusedxml import ElementTree as safe_xml

SECOND = 120000


def local(url):
    if url.startswith("file:"):
        parts = urlsplit(url)
        if parts.netloc not in ("", "localhost"):
            raise ValueError("请重新链接为本地文件")
        return unquote(parts.path).removeprefix("/")
    return url


def write_otio(data, path):
    import opentimelineio as ot

    rate = data["rate"]

    def time(t):
        return ot.opentime.RationalTime(t * rate / SECOND, rate)

    def span(t, length):
        return ot.opentime.TimeRange(time(t), time(length))

    timeline = ot.schema.Timeline(name=data["name"], global_start_time=time(0))
    timeline.metadata["LumiaCut"] = {"height": data["height"]}
    for i, lane in enumerate(data["tracks"]):
        track = ot.schema.Track(
            name=str(i + 1), kind="Audio" if lane["kind"] == "audio" else "Video"
        )
        track.enabled = not lane["hidden"]
        track.metadata["muted"] = lane["muted"]
        cursor = 0
        for c in lane["clips"]:
            if c["start"] > cursor:
                track.append(ot.schema.Gap(source_range=span(0, c["start"] - cursor)))
            ref = ot.schema.ExternalReference(
                target_url=Path(c["path"]).as_uri(),
                available_range=span(0, max(c["length"], c["in"] + c["duration"])),
            )
            item = ot.schema.Clip(
                name=Path(c["path"]).name,
                media_reference=ref,
                source_range=span(c["in"], c["duration"]),
            )
            item.metadata["LumiaCut"] = c["transform"]
            track.append(item)
            cursor = c["start"] + c["duration"]
        timeline.tracks.append(track)
    for mark in data["marks"]:
        timeline.tracks.markers.append(
            ot.schema.Marker(
                name=mark["note"],
                marked_range=span(mark["at"], mark.get("duration", 0)),
            )
        )
    path.write_text(
        ot.adapters.write_to_string(timeline, adapter_name="otio_json"), encoding="utf8"
    )


def read_otio(text):
    import opentimelineio as ot

    timeline = ot.core.deserialize_json_from_string(text)

    def ticks(t):
        return round(t.to_seconds() * SECOND)

    tracks = []
    for track in timeline.tracks:
        if not isinstance(track, ot.schema.Track) or track.source_range:
            raise ValueError("请先展开嵌套或裁剪的轨道")
        clips = []
        for item in track:
            if isinstance(item, ot.schema.Gap):
                continue
            if (
                not isinstance(item, ot.schema.Clip)
                or not isinstance(item.media_reference, ot.schema.ExternalReference)
                or item.effects
                or not item.enabled
            ):
                raise ValueError("仅支持普通外部媒体片段，请先展开转场与特效")
            span = item.trimmed_range()
            origin = item.media_reference.available_range
            clips.append(
                {
                    "start": ticks(item.range_in_parent().start_time),
                    "duration": ticks(span.duration),
                    "in": ticks(span.start_time)
                    - (ticks(origin.start_time) if origin else 0),
                    "path": local(item.media_reference.target_url),
                    "transform": dict(item.metadata.get("LumiaCut", {})),
                }
            )
        tracks.append(
            dict(
                kind=track.kind.lower(),
                hidden=not track.enabled,
                muted=track.metadata.get("muted", False),
                clips=clips,
            )
        )
    marks = [
        dict(
            at=ticks(m.marked_range.start_time),
            duration=ticks(m.marked_range.duration),
            note=m.name,
        )
        for m in timeline.tracks.markers
    ]
    return dict(
        name=timeline.name,
        tracks=tracks,
        marks=marks,
        rate=(timeline.global_start_time or timeline.duration()).rate,
        height=timeline.metadata.get("LumiaCut", {}).get("height", 1080),
    )


def sec(t):
    return str(Fraction(t, SECOND)) + "s"


def write_xml(data, path):
    root = ET.Element("fcpxml", version="1.10")
    resources = ET.SubElement(root, "resources")
    ET.SubElement(
        resources,
        "format",
        id="r1",
        width=str(data["height"] * 16 // 9),
        height=str(data["height"]),
        frameDuration=sec(round(SECOND / data["rate"])),
    )
    project = ET.SubElement(root, "project", name=data["name"])
    sequence = ET.SubElement(
        project, "sequence", format="r1", duration=sec(data["duration"]), tcStart="0s"
    )
    spine = ET.SubElement(sequence, "spine")
    base = ET.SubElement(
        spine, "gap", offset="0s", start="0s", duration=sec(data["duration"])
    )
    refs = {}
    for i, lane in enumerate(data["tracks"], 1):
        for c in lane["clips"]:
            file = Path(c["path"])
            if file not in refs:
                ref = "r" + str(len(refs) + 2)
                refs[file] = ref
                asset = ET.SubElement(
                    resources,
                    "asset",
                    id=ref,
                    name=file.name,
                    start="0s",
                    duration=sec(c["length"]),
                    hasVideo=str(int(lane["kind"] == "video")),
                    hasAudio=str(int(c["audio"])),
                )
                ET.SubElement(
                    asset, "media-rep", kind="original-media", src=file.as_uri()
                )
            item = ET.SubElement(
                base,
                "asset-clip",
                ref=refs[file],
                name=file.name,
                lane=str(-i if lane["kind"] == "audio" else i),
                offset=sec(c["start"]),
                start=sec(c["in"]),
                duration=sec(c["duration"]),
                enabled="0" if lane["hidden"] else "1",
            )
            if lane["muted"] and c["audio"]:
                ET.SubElement(item, "adjust-volume", amount="-96dB")
    for mark in data["marks"]:
        ET.SubElement(
            base,
            "marker",
            start=sec(mark["at"]),
            value=mark["note"],
            duration=sec(mark.get("duration") or round(SECOND / data["rate"])),
        )
    ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)


def read_xml(text):
    def ticks(value):
        return round(Fraction(value.removesuffix("s")) * SECOND)

    root = safe_xml.fromstring(text)
    projects = root.findall(".//project")
    if len(projects) != 1:
        raise ValueError("请选择只含一个项目的 FCPXML")
    seq = projects[0].find("sequence")
    resources = {node.get("id"): node for node in root.find("resources")}
    fmt = resources[seq.get("format")]
    lanes = {}
    marks = []

    def visit(parent, origin):
        cursor = 0
        for item in parent:
            start = (
                ticks(item.get("offset")) + origin
                if "offset" in item.attrib
                else cursor
            )
            if item.tag == "marker":
                marks.append(
                    dict(
                        at=origin + ticks(item.get("start", "0s")),
                        note=item.get("value", ""),
                        duration=ticks(item.get("duration", "0s")),
                    )
                )
                continue
            if item.tag in ("adjust-volume", "metadata", "note"):
                continue
            if item.tag not in ("gap", "asset-clip", "video", "audio"):
                raise ValueError("请先展开或移除不支持的 FCPXML 元素 " + item.tag)
            length = ticks(item.get("duration"))
            source = ticks(item.get("start", "0s"))
            lane = int(item.get("lane", 0))
            if not lane:
                cursor = start + length
            if item.tag != "gap":
                asset = resources[item.get("ref")]
                url = asset.get("src") or asset.find("media-rep").get("src")
                kind = (
                    "audio"
                    if item.tag == "audio" or asset.get("hasVideo") == "0"
                    else "video"
                )
                muted = item.find("adjust-volume[@amount='-96dB']") is not None
                key = (kind, abs(lane), item.get("enabled") == "0", muted)
                lanes.setdefault(key, []).append(
                    {
                        "start": start,
                        "duration": length,
                        "in": source - ticks(asset.get("start", "0s")),
                        "path": local(url),
                    }
                )
            visit(item, start - source)

    visit(seq.find("spine"), -ticks(seq.get("tcStart", "0s")))
    tracks = [
        dict(kind=k[0], hidden=k[2], muted=k[3], clips=lanes[k])
        for k in sorted(lanes, key=lambda k: k[1])
    ]
    return dict(
        name=projects[0].get("name", ""),
        height=int(fmt.get("height", 1080)),
        rate=SECOND / ticks(fmt.get("frameDuration")),
        tracks=tracks,
        marks=marks,
    )


def write_draft(data, path):
    import pyJianYingDraft as draft

    def us(t):
        return round(t * 1000000 / SECOND)

    script = draft.DraftFolder(str(path.parent)).create_draft(
        path.name,
        data["height"] * 16 // 9,
        data["height"],
        round(data["rate"]),
        maintrack_adsorb=False,
    )
    for i, lane in enumerate(data["tracks"]):
        audio = lane["kind"] == "audio"
        name = "Lumia" + str(i)
        track = script.append_track(
            draft.TrackSpec(
                draft.TrackType.audio if audio else draft.TrackType.video,
                name,
                mute=lane["muted"],
            )
        )
        for c in lane["clips"]:
            length = us(c["start"] + c["duration"]) - us(c["start"])
            segment = draft.AudioSegment if audio else draft.VideoSegment
            script.add_segment(
                segment(
                    c["path"],
                    draft.Timerange(us(c["start"]), length),
                    source_timerange=draft.Timerange(us(c["in"]), length),
                    volume=c["transform"]["volume"],
                ),
                track,
            )
    script.save()


def read_draft(text):
    data = json.loads(text)
    sources = {
        m["id"]: m["path"]
        for group in ("videos", "audios")
        for m in data["materials"].get(group, [])
    }
    tracks = []
    for lane in data["tracks"]:
        clips = []
        for c in lane["segments"]:
            if (
                c.get("reverse")
                or c.get("speed", 1) != 1
                or lane["type"] not in ("video", "audio")
            ):
                raise ValueError("仅支持普通音视频及图片轨道，请先移除变速和特殊图层")
            target = c["target_timerange"]
            clips.append(
                {
                    "path": sources[c["material_id"]],
                    "start": round(target["start"] * 0.12),
                    "duration": round(target["duration"] * 0.12),
                    "in": round(
                        (c.get("source_timerange") or {}).get("start", 0) * 0.12
                    ),
                    "transform": {"volume": c.get("volume", 1)},
                }
            )
        tracks.append(
            dict(
                kind=lane["type"], muted=bool(lane.get("attribute", 0) & 1), clips=clips
            )
        )
    return dict(
        name=data.get("name", ""),
        height=data["canvas_config"]["height"],
        rate=data["fps"],
        tracks=tracks,
        marks=[],
    )


if __name__ == "__main__":
    mode, fmt, filename = sys.argv[1:]
    path = Path(filename)
    try:
        if mode == "write":
            data = json.load(sys.stdin)
            {"otio": write_otio, "fcpxml": write_xml, "jianying": write_draft}[fmt](
                data, path
            )
        else:
            text = path.read_text("utf-8-sig")
            result = {"otio": read_otio, "fcpxml": read_xml, "jianying": read_draft}[
                fmt
            ](text)
            print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        sys.exit("时间线转换失败，请检查格式和源素材。" + str(error)[:240])
