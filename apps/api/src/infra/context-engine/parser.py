"""本地只读文档解析器。每个进程只接收一份原件，不接受路径或远程地址。"""

import csv
import json
import logging
import os
import re
import sys
from bisect import bisect
from collections import Counter
from functools import lru_cache
from io import BytesIO, StringIO
from math import ceil, floor
from pathlib import Path, PurePosixPath
from statistics import median
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

MIB = 1024 * 1024
MAX_BYTES = 16 * MIB
MAX_PIXELS = 16_000_000
MAX_REGIONS = 65_536
MAX_PAGES = 256
THREADS = (
    "OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
    "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS",
)


def require(condition):
    if not condition:
        raise ValueError("文件无效、不可读或超过资源限制")


def isolate():
    # 除进程外层时限外，在支持的平台独立施加资源约束。部署侧仍应隔离文件系统和网络。
    import resource

    for key in THREADS:
        os.environ[key] = "1"
    # 1DS 会在原生模块初始化时创建上传器，Python 的套接字审计钩子无法拦截原生传输。
    os.environ["ORT_DISABLE_TELEMETRY"] = "1"
    logging.disable(logging.CRITICAL)

    def limit(kind, ceiling):
        hard = resource.getrlimit(kind)[1]
        value = ceiling if hard == resource.RLIM_INFINITY else min(ceiling, hard)
        resource.setrlimit(kind, (value, value))

    limit(resource.RLIMIT_CORE, 0)
    limit(resource.RLIMIT_CPU, 90)
    limit(resource.RLIMIT_FSIZE, 0)
    if sys.platform == "linux":
        limit(resource.RLIMIT_AS, 2560 * MIB)
    elif sys.platform == "darwin":
        # macOS 使用独立的大地址空间映射系统框架。按峰值驻留内存限制。
        import atexit
        import signal

        def check_memory(_signal, _frame):
            if resource.getrusage(resource.RUSAGE_SELF).ru_maxrss > 1280 * MIB:
                os._exit(3)

        signal.signal(signal.SIGALRM, check_memory)
        atexit.register(signal.setitimer, signal.ITIMER_REAL, 0)
        signal.setitimer(signal.ITIMER_REAL, 0.25, 0.25)

    def audit(event, args):
        if event.startswith("socket.") or event in {"subprocess.Popen", "os.system", "os.exec", "os.posix_spawn"}:
            raise PermissionError("解析器禁止网络及外部命令")
        if event == "open" and args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC):
            raise PermissionError("解析器禁止写入文件")

    sys.addaudithook(audit)


class Document:
    def __init__(self, kind):
        self.kind = kind
        self.parts = []
        self.regions = []
        self.review = kind in {"png", "jpeg"}
        self.line = 1
        self.size = 0

    def add(self, text, **region):
        text = text.replace("\r\n", "\n").replace("\r", "\n").strip("\n")
        if not text.strip():
            return
        require("\0" not in text and len(self.regions) < MAX_REGIONS)
        self.size += len(text.encode()) + bool(self.parts)
        require(self.size <= MAX_BYTES)
        last = self.line + text.count("\n")
        require(last <= 500_000)
        self.parts.append(text)
        self.regions.append({"firstLine": self.line, "lastLine": last, **region})
        self.line = last + 1

    def result(self):
        require(self.parts)
        return {
            "body": "\n".join(self.parts),
            "sourceMap": {
                "version": 1,
                "format": self.kind,
                "parserVersion": "local-" + self.kind + ("-v3" if self.kind in {"docx", "pdf"} else "-v1"),
                "reviewRequired": self.review,
                "regions": self.regions,
            },
        }


def table_row(cells):
    # 用制表符串行化边界，单元格内的换行、引号与制表符按 CSV 规则转义。
    if not any(cell and cell.strip() for cell in cells):
        return ""
    out = StringIO(newline="")
    csv.writer(out, delimiter="\t", lineterminator="\n").writerow(cells)
    return out.getvalue().removesuffix("\n")


def role_of(text):
    if re.match(r"^(?:注[:：\d]|(?:备注|附注)(?:\s|[:：]|$)|单位[：:]|[*†‡]|notes?:|units?:)", text.strip(), re.I):
        return "footnote"
    if re.match(r"^(?:图|表|figure|table)\s*[一二三四五六七八九十\d]", text.strip(), re.I):
        return "caption"
    return "paragraph"


def normalize(box, width, height):
    coords = [min(1, max(0, round(q / d, 6))) for q, d in zip(box, [width, height] * 2)]
    require(coords[0] < coords[2] and coords[1] < coords[3])
    return coords


@lru_cache(maxsize=1)
def engine():
    import cv2
    import rapidocr

    cv2.setNumThreads(1)
    models = Path(rapidocr.__file__).parent / "models"
    paths = {
        "Det.model_path": models / "PP-OCRv6_det_small.onnx",
        "Rec.model_path": models / "PP-OCRv6_rec_small.onnx",
        "Cls.model_path": models / "ch_ppocr_mobile_v2.0_cls_mobile.onnx",
    }
    require(all(p.is_file() for p in paths.values()))
    return rapidocr.RapidOCR(params={
        "Global.log_level": "error",
        "Global.text_score": 0.25,
        "EngineConfig.onnxruntime.intra_op_num_threads": 1,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        **{name: str(path) for name, path in paths.items()},
    })


def same_line(line, word):
    def aligned(ref):
        overlap = min(word[3], ref[3]) - max(word[1], ref[1])
        return overlap > 0.55 * max(word[3] - word[1], ref[3] - ref[1])

    # 首框可能是纵向偏移的双语品名。再取至多四个列框，须另有两列同意且横向互斥。
    return aligned(line[0]) or (
        len(line) >= 3 and sum(map(aligned, line[1:5])) >= 2
        and all(word[0] >= ref[2] or word[2] <= ref[0] for ref in line[:5])
    )


def repair_split(previous, following, start, height):
    # 识别框横向重复覆盖同一单元格边缘时，只有下一行同一列横跨这两框才允许组合。
    if len(previous) == len(following) + 1:
        for i in range(1, len(previous) - 2):
            a, b = previous[i:i + 2]
            if (0 < a[2] - b[0] < height / 4 and abs(a[0] - start) <= height * 0.4
                    and abs(a[1] - b[1]) <= height / 4 and abs(a[3] - b[3]) <= height / 4
                    and abs(following[i][2] - b[2]) < height / 2):
                pair = (a[0], min(a[1], b[1]), b[2], max(a[3], b[3]),
                        a[4] + "\t" + b[4], min(a[5], b[5]))
                return previous[:i] + [pair] + previous[i + 2:]
    return previous


def table_lines(lines):
    # 只在前后两条记录具有相同列布局时，把贴近上行且完全位于该列内的单框视作续行。
    # 保留原有换行和最低置信度。独立段落、脚注、边界列、列数不一致时不推断。
    ordered = [sorted(row) for row in lines]
    result = []
    for i, line in enumerate(ordered):
        previous = ordered[i - 1] if i else []
        following = ordered[i + 1] if i + 1 < len(ordered) else []
        if (len(line) != 1 or len(previous) < 3 or len(following) < 3
                or role_of(line[0][4]) != "paragraph"):
            result.append(line)
            continue
        x0, y0, x1, y1, text, score = line[0]
        height = y1 - y0
        previous = repair_split(previous, following, x0, height)
        if (len(previous) != len(following)
                or abs(previous[0][0] - following[0][0]) > height / 2
                or abs(previous[-1][2] - following[-1][2]) > height / 2
                or not -height * 0.15 <= min(c[1] for c in following) - y1 <= height * 0.75):
            result.append(line)
            continue
        matches = []
        for index in range(1, len(previous) - 1):
            left, top, right, bottom, original, confidence = previous[index]
            if (abs(left - x0) <= height * 0.4 and x1 <= right + height * 0.2
                    and abs(following[index][0] - left) <= height * 0.5
                    and top + (bottom - top) * 0.45 < y0 <= bottom + height * 0.15
                    and previous[index - 1][2] < x0 and x1 < previous[index + 1][0]):
                matches.append((index, (min(left, x0), top, max(right, x1), max(bottom, y1),
                                        original + "\n" + text, min(confidence, score))))
        if len(matches) == 1:
            index, joined = matches[0]
            previous[index] = joined
            result[-1] = previous
        else:
            result.append(line)
    return result


def ocr_blocks(image, area=(0, 0, 1, 1)):
    result = engine()(image)
    if result.boxes is None or result.txts is None or result.scores is None:
        return []
    require(len(result.boxes) <= 4096)
    rows = []
    for points, text, score in zip(result.boxes, result.txts, result.scores, strict=True):
        if not text.strip():
            continue
        left, top = points.min(axis=0)
        right, bottom = points.max(axis=0)
        if left < right and top < bottom:
            rows.append((float(left), float(top), float(right), float(bottom), text, float(score)))
    # 同行识别框合并为一行。整行置信度取最小值，禁止将高置信度当成复核通过。
    lines = []
    for word in sorted(rows, key=lambda r: (r[1], r[0])):
        if lines and same_line(lines[-1], word):
            lines[-1].append(word)
        else:
            lines.append([word])
    blocks = []
    for line in table_lines(lines):
        text = "\t".join(w[4] for w in line)
        x0, y0 = min(w[0] for w in line), min(w[1] for w in line)
        x1, y1 = max(w[2] for w in line), max(w[3] for w in line)
        local = normalize((x0, y0, x1, y1), image.width, image.height)
        box = [area[j % 2] + v * (area[j % 2 + 2] - area[j % 2]) for j, v in enumerate(local)]
        blocks.append((text, {
            "box": [round(v, 6) for v in box],
            "method": "ocr", "confidence": min(w[5] for w in line),
            "role": "table" if len(line) >= 3 else role_of(text),
        }))
    return blocks


def parse_image(raw, doc):
    from PIL import Image, ImageOps

    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    expected = {"png": "PNG", "jpeg": "JPEG"}[doc.kind]
    with Image.open(BytesIO(raw), formats=[expected]) as image:
        require(image.n_frames == 1 if hasattr(image, "n_frames") else True)
        require(image.width * image.height <= MAX_PIXELS and max(image.size) <= 12_000)
        oriented = ImageOps.exif_transpose(image).convert("RGBA")
        # 以白底合成，禁止把全透明像素里不可见的文字交给 OCR。
        visible = Image.new("RGB", oriented.size, "white")
        visible.paste(oriented, mask=oriented.getchannel("A"))
        for text, region in ocr_blocks(visible):
            doc.add(text, kind="page", page=1, **region)


def rect(obj):
    return obj["x0"], obj["top"], obj["x1"], obj["bottom"]


def contains(box, char):
    x = (char["x0"] + char["x1"]) / 2
    y = (char["top"] + char["bottom"]) / 2
    return box[0] <= x < box[2] and box[1] <= y < box[3]


def glyphs(text):
    return Counter(c for c in text if not c.isspace())


def grid_candidates(page):
    from pdfplumber.table import Table

    tables = page.find_tables()
    yield from ((table, False) for table in tables)
    # 隔行着色时常只检测出有底色的行。只在两侧网格列边界一致时沿用列坐标。
    for previous, following in zip(tables, tables[1:]):
        a, b = previous.rows[-1], following.rows[0]
        if None in a.cells or None in b.cells or len(a.cells) < 3 or len(a.cells) != len(b.cells):
            continue
        if any(abs(x[i] - y[i]) > 1 for x, y in zip(a.cells, b.cells) for i in (0, 2)):
            continue
        top, bottom = a.bbox[3], b.bbox[1]
        height = max(a.bbox[3] - a.bbox[1], b.bbox[3] - b.bbox[1])
        if height * 0.45 < bottom - top < height * 2:
            yield Table(page, [(c[0], top, c[2], bottom) for c in a.cells]), True
        if following is tables[-1] and len(following.rows) == 1:
            # 表尾必须另有一条与整行同宽的横线，禁止向正文无条件延伸。
            ends = [line["top"] for line in page.lines if
                    abs(line["x0"] - b.bbox[0]) < 2 and abs(line["x1"] - b.bbox[2]) < 2
                    and height * 0.45 < line["top"] - b.bbox[3] < height * 2]
            if ends:
                yield Table(page, [(c[0], b.bbox[3], c[2], min(ends)) for c in b.cells]), True


def native_tables(page):
    # 只采纳能逐字符核对的网格。装饰性底色、稀疏边框与缺字网格回退到普通文字。
    if not page.lines and not page.rects:
        return [], []
    if len(page.edges) > 1800 or len(page.chars) > 12_000:
        return [], []
    boxes = []
    blocks = []
    for table, inferred in grid_candidates(page):
        if len(table.cells) > 2000 or len(boxes) >= 128:
            break
        left, top, right, bottom = table.bbox
        if any(left < x1 and x0 < right and top < y1 and y0 < bottom for x0, y0, x1, y1 in boxes):
            continue
        data = table.extract()
        if not any(sum(bool(value) for value in row) >= 2 for row in data):
            continue
        if inferred and (not data[0][0] or not data[0][-1] or sum(map(bool, data[0])) * 2 < len(data[0])):
            continue
        original = "".join(c["text"] for c in page.chars if contains(table.bbox, c))
        if glyphs(original) != glyphs("".join(value or "" for row in data for value in row)):
            continue
        boxes.append(table.bbox)
        for row, cells in zip(table.rows, data, strict=True):
            text = table_row(cells)
            if text:
                blocks.append((text, {
                    "box": normalize(row.bbox, page.width, page.height),
                    "method": "native", "role": "table",
                }))
    return boxes, blocks


def native_lines(page, tables, images):
    from pdfplumber.utils import extract_text

    exclude = tables + images
    filtered = page.filter(lambda obj: obj["object_type"] != "char" or not any(contains(b, obj) for b in exclude))
    lines = filtered.extract_text_lines(x_tolerance=1.4)
    if not lines:
        return []
    size = median(c["size"] for c in filtered.chars)
    middle = page.width / 2

    blocks = []

    def append(text, chars):
        if not text.strip():
            return
        bounds = (
            min(c["x0"] for c in chars), min(c["top"] for c in chars),
            max(c["x1"] for c in chars), max(c["bottom"] for c in chars),
        )
        if bounds[0] >= bounds[2] or bounds[1] >= bounds[3]:
            return
        scale = median(c["size"] for c in chars) / max(size, 0.1)
        role = role_of(text)
        extra = {}
        emphasized = sum(bool(re.search(r"(?:bold|medi|demi)", c["fontname"], re.I)) for c in chars)
        if (role == "paragraph" and len(text) <= 200
                and (scale >= 1.25 or (scale >= 0.98 and emphasized >= 0.8 * len(chars)))):
            role = "heading"
            extra["depth"] = 1 if scale >= 1.7 or re.match(r"^(?:[0-9]+|[A-Z])\s", text) else 2
        blocks.append((text, {
            "box": normalize(bounds, page.width, page.height),
            "method": "native", "role": role, **extra,
        }))

    # 不同字号的两栏通常不共用基线。分段检查栏间隙，整栏复读，横跨整页的表格与题注保持行序。
    full_rules = sorted(line["top"] for line in page.lines if line["width"] >= page.width * 0.65)
    band = []
    left_column = []
    right_column = []

    def flush():
        if (not tables and not images and min(len(left_column), len(right_column)) >= 6
                and all(sum(c["text"].isalpha() for row in col for c in row) >= 96
                        for col in (left_column, right_column))):
            for column in (left_column, right_column):
                for chars in column:
                    append(extract_text(chars, x_tolerance=1.4), chars)
        else:
            for row in band:
                append(row["text"], row["chars"])
        band.clear()
        left_column.clear()
        right_column.clear()

    for line in sorted(lines, key=lambda row: (row["top"], row["x0"])):
        # 库为多字符字形的每个字符重复返回同一对象。再次排版时每个原始字形只能使用一次。
        chars = list({id(c): c for c in line["chars"]}.values())
        k = bisect(full_rules, line["top"])
        ruled = 0 < k < len(full_rules) and full_rules[k] - full_rules[k - 1] <= 14 * size
        if ruled or any(c["x0"] < middle + 3 and c["x1"] > middle - 3 for c in chars):
            flush()
            append(line["text"], chars)
            continue
        band.append(line)
        left = [ch for ch in chars if ch["x1"] <= middle]
        right = [ch for ch in chars if ch["x0"] >= middle]
        if left:
            left_column.append(left)
        if right:
            right_column.append(right)
    flush()
    return blocks


def raster_page(page):
    width, height = page.get_size()
    require(min(width, height) > 0 and max(width, height) <= 14_400)
    scale = min(2.5, 2400 / max(width, height))
    bitmap = page.render(scale=scale, may_draw_forms=False)
    try:
        return bitmap.to_pil().convert("RGB").copy()
    finally:
        bitmap.close()


def visible_native(source, page, doc):
    import pypdfium2.raw as ffi

    # 未应用的涂销注释可能仍保留待删正文，不能直接取文字层或交给 OCR。
    count = ffi.FPDFPage_GetAnnotCount(source)
    require(0 <= count <= 2048)
    for index in range(count):
        annot = ffi.FPDFPage_GetAnnot(source, index)
        require(annot)
        try:
            subtype = ffi.FPDFAnnot_GetSubtype(annot)
            require(subtype != ffi.FPDF_ANNOT_REDACT)
            # 印章、签注等也可能存放在注释层，无法从正文确认其含义。
            if subtype != ffi.FPDF_ANNOT_LINK:
                doc.review = True
        finally:
            ffi.FPDFPage_CloseAnnot(annot)
    if not page.chars or (page.cropbox and page.cropbox != page.bbox):
        return False
    modes = {ffi.FPDF_TEXTRENDERMODE_FILL, ffi.FPDF_TEXTRENDERMODE_STROKE, ffi.FPDF_TEXTRENDERMODE_FILL_STROKE}
    if any(ffi.FPDFTextObj_GetTextRenderMode(obj) not in modes
           for obj in source.get_objects(filter=[ffi.FPDF_PAGEOBJ_TEXT])):
        return False
    # 自定义字体、涂黑矩形和白色透明字等无法仅凭文字层判断。空白字框转全页 OCR。
    scale = min(1.5, 1800 / max(page.width, page.height))
    bitmap = source.render(scale=scale, may_draw_forms=False)
    try:
        image = bitmap.to_pil().convert("L")
    finally:
        bitmap.close()
    remaining = 6 * image.width * image.height
    for char in page.chars:
        if not char["text"].isalnum():
            continue
        x0, y0, x1, y1 = rect(char)
        left, top = max(0, floor(x0 * scale)), max(0, floor(y0 * scale))
        right, bottom = min(image.width, ceil(x1 * scale)), min(image.height, ceil(y1 * scale))
        remaining -= (right - left) * (bottom - top)
        if remaining < 0 or left >= right or top >= bottom:
            return False
        lo, hi = image.crop((left, top, right, bottom)).getextrema()
        if hi - lo < 3:
            return False
    return True


def rounded_panel(curve):
    # 常见的圆角底板有四条直边。只认沿外框的边和连接相邻两边的圆角，不凭颜色或面积放行。
    path = curve["path"]
    if not 9 <= len(path) <= 10 or path[0][0] != "m" or path[-1][0] != "h":
        return False
    left, top, right, bottom = rect(curve)

    def side(a, b):
        if not all(left <= x <= right and top <= y <= bottom for x, y in (a, b)):
            return None
        if a[0] == b[0] and a[0] in (left, right):
            return ("x", a[0])
        if a[1] == b[1] and a[1] in (top, bottom):
            return ("y", a[1])
        return None

    edges = set()
    corners = 0
    previous = path[0][1]
    for step in path[1:]:
        point = path[0][1] if step[0] == "h" else step[-1]
        if step[0] == "c":
            a, b = side(previous, step[1]), side(step[2], point)
            if not a or not b or a[0] == b[0]:
                return False
            corners += 1
        elif step[0] not in {"l", "h"}:
            return False
        elif previous != point:
            edges.add(side(previous, point))
        previous = point
    return corners == 4 and len(edges) == 4 and None not in edges


def vector_marks(page):
    # 路径不在文字层中。斜线、轮廓字、签注等不推断含义，保留原生字框并要求对照整件。
    # 贝塞尔曲线的端点可能共线，不能用库给出的包围盒面积排除。
    horizontal, vertical = set(), set()
    boxes = list(page.rects)
    for shape in page.lines + page.curves:
        path = shape["path"]
        if len(path) > 10:
            return True
        xs, ys = zip(*(p for step in path for p in step[1:]))
        pad = abs(shape["linewidth"] or 0)
        if max(xs) < -pad or max(ys) < -pad or min(xs) > page.width + pad or min(ys) > page.height + pad:
            continue
        if shape["object_type"] == "curve":
            if rounded_panel(shape):
                boxes.append(shape)
                continue
            # 分段画的边框也会归入曲线。只继续检查短的纯直线折线。
            if shape["fill"] or len(path) > 5 or any(s[0] not in {"m", "l", "h"} for s in path):
                return True
        if not shape["stroke"]:
            continue
        for (x0, y0), (x1, y1) in zip(shape["pts"], shape["pts"][1:]):
            if y0 == y1:
                horizontal.add((y0, min(x0, x1), max(x0, x1)))
            elif x0 == x1:
                vertical.add((x0, min(y0, y1), max(y0, y1)))
            else:
                return True
    strokes = ({(*line, 0) for line in horizontal}, {(*line, 0) for line in vertical})
    for box in boxes:
        x0, y0, x1, y1 = rect(box)
        horizontal.update(((y0, x0, x1), (y1, x0, x1)))
        vertical.update(((x0, y0, y1), (x1, y0, y1)))
        # 实心长条也能组成字形。按中线检查交点，排除长条自己的两条短边。
        if box["fill"]:
            if x1 - x0 > 2 * (y1 - y0):
                strokes[0].add(((y0 + y1) / 2, x0, x1, y1 - y0))
            elif y1 - y0 > 2 * (x1 - x0):
                strokes[1].add(((x0 + x1) / 2, y0, y1, x1 - x0))

    # 网格、页框和分隔线通常不穿过字心。按垂直于线的坐标检索，密集重叠超限时转复核。
    remaining = 200_000
    axes = (sorted(horizontal), sorted(vertical))
    for axis, rules in enumerate(axes):
        if not rules:
            continue
        for char in page.chars:
            if not char["text"].isalnum():
                continue
            x0, y0, x1, y1 = rect(char)
            if axis == 1:
                x0, y0, x1, y1 = y0, x0, y1, x1
            margin = (y1 - y0) / 8
            start = bisect(rules, (y0 + margin,))
            stop = bisect(rules, (y1 - margin,))
            remaining -= stop - start
            if remaining < 0 or any(a <= (x0 + x1) / 2 <= b for _, a, b in rules[start:stop]):
                return True

        # 多根笔画只在一端接到同一根线，可能是由横竖笔画组成的字形。完整格线两端均有交点。
        perpendicular = axes[1 - axis]
        branches = Counter()
        for pos, a, b, thickness in strokes[axis]:
            ends = []
            for edge in (a, b):
                start = bisect(perpendicular, (edge - 0.5,))
                stop = bisect(perpendicular, (edge + 0.5,))
                remaining -= stop - start
                if remaining < 0:
                    return True
                ends.append(next((r for r in perpendicular[start:stop]
                                  if r[2] - r[1] > thickness and r[1] - 0.5 <= pos <= r[2] + 0.5), None))
            if bool(ends[0]) != bool(ends[1]):
                stem = ends[0] or ends[1]
                branches[stem] += 1
                if branches[stem] >= 2:
                    return True
    return False


def parse_pdf(raw, doc):
    import pdfplumber
    import pypdfium2 as pdfium

    require(raw.startswith(b"%PDF-"))
    with pdfplumber.open(BytesIO(raw)) as pdf, pdfium.PdfDocument(raw) as rendered:
        require(not pdf.doc.encryption and 0 < len(pdf.pages) == len(rendered) <= MAX_PAGES)
        for page in pdf.pages:
            width, height = page.width, page.height
            require(0 < min(width, height) and max(width, height) <= 14_400)
            require(len(page.chars) <= 60_000 and len(page.images) <= 64)
            require(len(page.lines) + len(page.rects) + len(page.curves) <= 10_000)
            bounds = (0, 0, width, height)
            require(page.bbox == bounds)
            cropped = page.crop(page.cropbox or bounds)
            visible = cropped.filter(lambda o: o["object_type"] != "char" or contains(bounds, o))
            images = list(dict.fromkeys(rect(o) for o in visible.images if o["width"] > 0 and o["height"] > 0))
            # 小图也可能是作废章。面积只能决定是否另做局部识别，不能证明原生文字足够。
            if images:
                doc.review = True
            source = rendered[page.page_number - 1]
            unknown = sum(1 for c in visible.chars if "(cid:" in c["text"])
            # 整页扫描、未知字符映射和可选隐藏图层以实际显示像素为准，避免重复加入隐藏 OCR 文本层。
            scan = (
                not visible_native(source, page, doc) or "OCProperties" in pdf.doc.catalog
                or unknown > min(16, len(visible.chars) * 0.01)
                or any((x1 - x0) * (y1 - y0) >= width * height * 0.50 for x0, y0, x1, y1 in images)
                or any(contains(box, c) for box in images for c in visible.chars)
            )
            blocks = []
            if scan:
                blocks = ocr_blocks(raster_page(source))
                doc.review = True
            else:
                doc.review = doc.review or vector_marks(page)
                # 对已提取的表格区域去重，图文混排只识别实际显示的图片区。
                images = [box for box in images if (box[2] - box[0]) * (box[3] - box[1]) >= width * height * 0.02]
                clean = visible.dedupe_chars()
                tables, blocks = native_tables(clean)
                blocks += native_lines(clean, tables, images)
                if images:
                    bitmap = raster_page(source)
                    for image in images:
                        area = normalize(image, width, height)
                        crop = tuple(round(v * d) for v, d in zip(area, bitmap.size * 2))
                        blocks += ocr_blocks(bitmap.crop(crop), area)
                if tables or images:
                    blocks.sort(key=lambda b: (b[1]["box"][1], b[1]["box"][0]))
            if not blocks:
                doc.review = True
            for text, region in blocks:
                # 零星未映射的数学符号不应让整页正文丢失。显式占位、逐段复核，不猜测字形。
                if unknown and "(cid:" in text:
                    text = re.sub(r"\(cid:[0-9]+\)", "\uFFFD", text)
                    region["reviewRequired"] = True
                doc.add(text, kind="page", page=page.page_number, **region)
            source.close()
            page.close()


def office_preflight(raw, doc):
    from defusedxml.ElementTree import iterparse

    expected = {"xlsx": "xl/workbook.xml", "docx": "word/document.xml", "pptx": "ppt/presentation.xml"}
    require(raw.startswith(b"PK\x03\x04"))
    with ZipFile(BytesIO(raw)) as archive:
        items = archive.infolist()
        require(0 < len(items) <= 2048 and len({i.filename.casefold() for i in items}) == len(items))
        require(expected[doc.kind] in archive.namelist())
        require(sum(i.file_size for i in items) <= 64 * MIB)
        nodes = cells = 0
        for part in items:
            name = part.filename
            path = PurePosixPath(name)
            require(not path.is_absolute() and ".." not in path.parts and "\\" not in name)
            require(part.compress_type in {ZIP_STORED, ZIP_DEFLATED} and not part.flag_bits & 1)
            require(part.file_size <= 24 * MIB and part.file_size <= max(MIB, part.compress_size * 250))
            key = name.casefold()
            require(not any(p in key for p in ("vbaproject", "/embeddings/", "/activex/", "/externallinks/")))
            if "/media/" in key or "/charts/" in key or "/drawings/" in key:
                doc.review = True
            if not key.endswith((".xml", ".rels")):
                continue
            depth = tables = 0
            with archive.open(part) as stream:
                for event, element in iterparse(stream, events=("start", "end"), forbid_dtd=True):
                    tag = element.tag.rsplit("}", 1)[-1]
                    if event == "end":
                        if (doc.kind == "docx" and key.startswith(("word/header", "word/footer"))
                                and tag == "t" and (element.text or "").strip()):
                            doc.review = True
                        if tag == "tbl":
                            tables -= 1
                        element.clear()
                        depth -= 1
                        continue
                    depth += 1
                    nodes += 1
                    require(nodes <= 900_000 and depth <= 96)
                    if tag == "tbl":
                        tables += 1
                    # 表格定位不能表示子表、跨行格。非文字标记也不能从段落文字还原。
                    if key == "word/document.xml" and (tables > 1 or tag in {
                        "vMerge", "hMerge", "sym", "pict", "drawing", "object", "altChunk",
                        "footnoteReference", "endnoteReference", "oMath", "checkBox",
                    }):
                        doc.review = True
                    if tag == "Relationship" and element.get("TargetMode") == "External":
                        require(element.get("Type", "").endswith("/hyperlink"))
                    if tag in {"vanish", "webHidden"} and key.startswith("word/"):
                        require(False)
                    if tag == "mergeCell":
                        from openpyxl.utils.cell import range_boundaries

                        x, y, right, bottom = range_boundaries(element.attrib["ref"])
                        require(0 < x <= right <= 16_384 and 0 < y <= bottom <= 1_048_576)
                        cells += (right - x + 1) * (bottom - y + 1)
                    if tag in {"c", "tc"}:
                        cells += 1
                    require(cells <= 250_000)


def cell_text(cell):
    from datetime import date, time
    from decimal import Decimal

    if cell.value is None:
        return "", False
    # 不执行公式，不采用可能过期的缓存值。格式化为空、错误或公式的值都不作为证据。
    if cell.data_type in {"f", "e"} or cell.number_format.replace(" ", "") == ";;;":
        return "", True
    if isinstance(cell.value, (date, time)):
        return cell.value.isoformat(), False
    text = str(cell.value)
    if cell.data_type != "n" or cell.number_format in {"General", "0", "#,##0"}:
        return text, False
    if re.fullmatch(r"0(?:\.0+)?%", cell.number_format):
        return format(Decimal(text).scaleb(2), "f") + "%", False
    # 复杂自定义格式只能确认为底层值，不能据此推断货币、倍率或显示精度。
    return text, True


def parse_xlsx(raw, doc):
    from openpyxl import load_workbook

    book = load_workbook(BytesIO(raw), data_only=False, keep_links=False)
    try:
        require(len(book.worksheets) <= 128)
        area = 0
        for sheet in book.worksheets:
            if sheet.sheet_state != "visible" or sheet.sheet_format.zeroHeight:
                doc.review = True
                continue
            width = sheet.max_column
            area += sheet.max_row * width
            require(area <= 750_000 and width <= 16_384)
            # 首行明确横跨整表的文字作为题注，下一行列名仍随数据一同复读。
            merged_title = width > 1 and any(
                span.min_row == span.max_row == span.min_col == 1 and span.max_col == width
                for span in sheet.merged_cells.ranges
            )
            hidden = set()
            for column in sheet.column_dimensions.values():
                if column.hidden:
                    require(1 <= column.min <= column.max <= 16_384)
                    hidden.update(range(column.min, column.max + 1))
            if hidden:
                doc.review = True
            for number, row in enumerate(sheet.iter_rows(), start=1):
                dimensions = sheet.row_dimensions.get(number)
                if dimensions is not None and dimensions.hidden:
                    doc.review = True
                    continue
                values = []
                review = False
                for index, cell in enumerate(row, start=1):
                    text, uncertain = ("", False) if index in hidden else cell_text(cell)
                    review |= uncertain
                    values.append(text)
                if review:
                    doc.review = True
                line = table_row(values)
                if line:
                    first = next(value for value in values if value.strip())
                    footnote = role_of(first) == "footnote"
                    title = number == 1 and merged_title and isinstance(row[0].value, str)
                    doc.add(line, kind="cells", sheet=sheet.title,
                            startRow=number, endRow=number, startColumn=1, endColumn=len(values),
                            role="footnote" if footnote else "caption" if title else "table",
                            **({"reviewRequired": True} if footnote else {}))
    finally:
        book.close()


def parse_docx(raw, doc):
    from docx import Document as Word
    from docx.oxml.ns import qn
    from docx.table import Table

    word = Word(BytesIO(raw))
    body = word.element.body

    def enabled(mark):
        return mark is not None and mark.get(qn("w:val")) not in {"0", "off", "false"}

    if any(enabled(mark) for mark in body.iter(qn("w:strike"), qn("w:dstrike"))):
        doc.review = True
    # 只把控件的显示内容放回原位置，仍由库读取段落、超链接和单元格。
    # 占位符、控件属性和修订记录不作为正文。无法核实动态绑定，控件始终要求整件复核。
    for control in body.xpath(".//w:sdt"):
        doc.review = True
        contents = control.findall(qn("w:sdtContent"))
        if len(contents) != 1 or enabled(control.find(qn("w:sdtPr") + "/" + qn("w:showingPlcHdr"))):
            continue
        for child in list(contents[0]):
            control.addprevious(child)
        control.getparent().remove(control)

    # 核对高层遍历可达的文字节点数。只计数，不把其他包装中的修订、域或备选文字拼入正文。
    if not doc.review:
        paragraphs = "(w:p | w:tbl/w:tr/w:tc/w:p)"
        covered = body.xpath(f"count({paragraphs}/w:r/w:t) + count({paragraphs}/w:hyperlink/w:r/w:t)")
        doc.review = covered != body.xpath("count(.//w:t)")

    def rows(table):
        # 横向、纵向合并都可能让多个逻辑格引用同一物理格，保留空位，正文只读一次。
        seen = set()
        for row in table.rows:
            values = []
            for cell in row.cells:
                if cell._tc in seen:
                    values.append("")
                    continue
                seen.add(cell._tc)
                parts = []
                for child in cell.iter_inner_content():
                    if isinstance(child, Table):
                        # 契约只能定位到外层行，保留子表的显示顺序和换行，不能推断内层坐标。
                        doc.review = True
                        parts.extend("\t".join(inner) for inner in rows(child))
                    else:
                        parts.append(child.text)
                values.append("\n".join(parts))
            yield values

    # 只读取主文档可见的段落和表格，位置为正文顶层块序号。排除修订记录、批注、元数据与链接目标。
    for number, item in enumerate(word.iter_inner_content(), start=1):
        if isinstance(item, Table):
            for row_number, values in enumerate(rows(item), start=1):
                doc.add(table_row(values), kind="paragraph", paragraph=number, tableRow=row_number, role="table")
            continue
        text = item.text
        style = item.style.name if item.style else ""
        heading = re.fullmatch(r"Heading ([1-9])", style)
        if heading:
            doc.add(text, kind="paragraph", paragraph=number, role="heading", depth=int(heading[1]))
        else:
            doc.add(text, kind="paragraph", paragraph=number, role="caption" if style == "Caption" else role_of(text))


def parse_pptx(raw, doc):
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    slides = Presentation(BytesIO(raw)).slides
    require(len(slides) <= MAX_PAGES)

    def visit(shapes, number, title):
        for shape in shapes:
            hidden = shape.element.xpath(".//p:cNvPr[@hidden='1' or @hidden='true']")
            if hidden:
                doc.review = True
                continue
            if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                visit(shape.shapes, number, title)
            elif shape.has_table:
                for row_number, row in enumerate(shape.table.rows, start=1):
                    cells = ["" if cell.is_spanned else cell.text for cell in row.cells]
                    doc.add(table_row(cells), kind="slide", slide=number, shape=shape.shape_id,
                            role="table", tableRow=row_number)
            elif shape.has_text_frame:
                text = shape.text
                role = "heading" if shape.shape_id == title else role_of(text)
                doc.add(text, kind="slide", slide=number, shape=shape.shape_id, role=role)
            else:
                doc.review = True

    for number, slide in enumerate(slides, start=1):
        if slide.element.get("show") in {"0", "false"}:
            doc.review = True
            continue
        title = slide.shapes.title
        visit(slide.shapes, number, title.shape_id if title is not None else None)


def parse(kind, raw):
    require(0 < len(raw) <= MAX_BYTES)
    doc = Document(kind)
    if kind in {"docx", "pptx", "xlsx"}:
        office_preflight(raw, doc)
        {"docx": parse_docx, "pptx": parse_pptx, "xlsx": parse_xlsx}[kind](raw, doc)
    elif kind in {"png", "jpeg"}:
        parse_image(raw, doc)
    elif kind == "pdf":
        parse_pdf(raw, doc)
    else:
        raise ValueError("不支持的文件类型")
    return doc.result()


def check_runtime():
    # 在与实际解析相同的隔离环境中加载依赖和本地权重，不读取原件或发起远程请求。
    from defusedxml.ElementTree import iterparse
    from docx.document import Document as Word
    from docx.table import _Cell
    from openpyxl import load_workbook
    from pdfplumber import open as open_pdf
    from PIL import Image, JpegImagePlugin, PngImagePlugin
    from pptx import Presentation
    from pypdfium2 import PdfDocument

    require(all(callable(fn) for fn in (
        iterparse, Word.iter_inner_content, _Cell.iter_inner_content, load_workbook,
        open_pdf, PdfDocument, Presentation, JpegImagePlugin.JpegImageFile, PngImagePlugin.PngImageFile,
    )))
    require("PNG" in Image.OPEN and "JPEG" in Image.OPEN)
    engine()
    return {"version": 3, "formats": ["pdf", "xlsx", "png", "jpeg", "docx", "pptx"]}


def main():
    isolate()
    require(len(sys.argv) == 2)
    if sys.argv[1] == "--check":
        require(not sys.stdin.buffer.read(1))
        result = check_runtime()
    else:
        result = parse(sys.argv[1], sys.stdin.buffer.read(MAX_BYTES + 1))
    encoded = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    require(len(encoded) <= 32 * MIB)
    sys.stdout.buffer.write(encoded)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # 解析库错误可能包含原文。调用方只接收退出状态，不输出异常、路径或文件片段。
        sys.exit(2)
