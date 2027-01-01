"""独立进程验收与仓库合成打印样例对照。所有结果只写标准输出。"""

import hashlib
import json
import os
import re
import resource
import runpy
import subprocess
import sys
import time
import unicodedata
import unittest
import zlib
from decimal import Decimal
from io import BytesIO
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

SCRIPT = Path(__file__).with_name("parser.py").resolve()
MODULE = runpy.run_path(str(SCRIPT))
for env_name in MODULE["THREADS"]:
    os.environ[env_name] = "1"


def isolated(kind, content, success=True):
    result = subprocess.run(
        [sys.executable, "-I", "-B", str(SCRIPT), kind],
        env={}, input=content, capture_output=True, timeout=120, check=False,
    )
    if not success:
        if not result.returncode or result.stdout or result.stderr:
            raise AssertionError("错误文件必须失败且不得输出原文")
        return None
    if result.returncode or result.stderr:
        raise AssertionError(
            f"独立进程异常，格式 {kind}，状态 {result.returncode}，标准错误 {len(result.stderr)} 字节"
        )
    data = json.loads(result.stdout)
    source = data["sourceMap"]
    if source["format"] != kind:
        raise AssertionError("格式错配")
    line = 1
    for region in source["regions"]:
        if region["firstLine"] != line or region["lastLine"] < line:
            raise AssertionError("原文映射不连续")
        line = region["lastLine"] + 1
    if line != len(data["body"].split("\n")) + 1:
        raise AssertionError("正文和原件定位行数不符")
    return data


def serialize(file):
    data = BytesIO()
    file.save(data)
    return data.getvalue()


def digital_pdf(extra="", redaction=False):
    # 合成两栏原生文本，第二页承接段落。文本和页内位置已知，不依赖系统字体。
    lines = ["BT /F1 24 Tf 20 760 Td (SCOPE) Tj ET"]
    for i in range(8):
        for x, label in [(24, "LEFT"), (325, "RIGHT")]:
            lines.append(f"BT /F1 11 Tf {x} {700 - i*35} Td ({label} COLUMN TEXT {i}) Tj ET")
    if extra:
        lines.append(extra)
    contents = ["\n".join(lines).encode(), b"BT /F1 12 Tf 25 650 Td (EXCEPTION CONTINUED) Tj ET"]
    parts = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        *[b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 5 0 R >> >> /Contents %d 0 R >>" % n for n in (6, 7)],
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        *[b"<< /Length %d >>\nstream\n" % len(data) + data + b"\nendstream" for data in contents],
    ]
    if redaction:
        parts[2] = parts[2].replace(b"/MediaBox", b"/Annots [8 0 R] /MediaBox")
        parts.append(b"<< /Type /Annot /Subtype /Redact /Rect [12 738 175 790] >>")
    return pdf_bytes(parts)


def pdf_bytes(parts):
    pdf = bytearray(b"%PDF-1.7\n")
    offsets = []
    for i, part in enumerate(parts, start=1):
        offsets.append(len(pdf))
        pdf.extend(b"%d 0 obj\n" % i + part + b"\nendobj\n")
    offset = len(pdf)
    pdf.extend(b"xref\n0 %d\n0000000000 65535 f \n" % (len(parts) + 1))
    pdf.extend(b"".join(b"%010d 00000 n \n" % pos for pos in offsets))
    pdf.extend(b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n" % (len(parts) + 1, offset) + b"%%EOF\n")
    return bytes(pdf)


VOID_PATH = b"""q 1 0 0 RG 3 w 300 640 105 40 re S
307 671 m 316 648 l 325 671 l S
338 671 m 326 671 326 648 338 648 c 350 648 350 671 338 671 c S
352 671 m 364 671 l 358 671 m 358 648 l 352 648 m 364 648 l S
371 648 m 371 671 l 397 671 397 648 371 648 c S Q"""

GRID = b"""0.5 w 30 550 220 70 re S
30 585 m 250 585 l 140 550 m 140 620 l S
BT /F1 12 Tf 40 600 Td (ITEM) Tj 110 0 Td (LIMIT) Tj ET
BT /F1 12 Tf 40 565 Td (TAXI) Tj 110 0 Td (50) Tj ET"""

# 字形“非”只用横竖线绘制，外框与字形分离。
ORTHOGONAL_MARK = b"""3 w 301 642 49 34 re S
315 672 m 315 646 l 333 672 m 333 646 l
305 666 m 315 666 l 305 659 m 315 659 l 305 652 m 315 652 l
333 666 m 345 666 l 333 659 m 345 659 l 333 652 m 345 652 l S"""


def marked_pdf(marks=(), annotation=None, drawing=b"", form=False):
    """A4 原生审批文字与独立的位图、注释或矢量标记，坐标以 PDF 点为单位。"""
    from PIL import Image, ImageDraw, ImageFont

    parts = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"",
    ]
    contents = b"BT /F1 12 Tf 30 700 Td (PERMIT ID-A001 APPROVED) Tj ET\n"
    resources = b""
    for i, (label, x, y, width, height) in enumerate(marks):
        image = Image.new("L", (210, 80), "white")
        draw = ImageDraw.Draw(image)
        draw.text((4, 2), label, font=ImageFont.load_default(size=58), fill="black")
        data = zlib.compress(image.tobytes())
        resources += b"/Im%d %d 0 R " % (i, len(parts) + 1)
        parts.append(b"<< /Type /XObject /Subtype /Image /Width 210 /Height 80 /ColorSpace /DeviceGray "
                     b"/BitsPerComponent 8 /Filter /FlateDecode /Length %d >>\nstream\n" % len(data)
                     + data + b"\nendstream")
        contents += b"q %d 0 0 %d %d %d cm /Im%d Do Q\n" % (width, height, x, y, i)
    if form:
        resources += b"/Mark %d 0 R " % (len(parts) + 1)
        parts.append(b"<< /Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << >> "
                     b"/Length %d >>\nstream\n" % len(drawing) + drawing + b"\nendstream")
        contents += b"q 0.5 0 0 0.5 100 200 cm /Mark Do Q"
    else:
        contents += drawing
    parts[2] = (b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> "
                b"/XObject << " + resources + b">> >> /Contents 5 0 R >>")
    parts[4] = b"<< /Length %d >>\nstream\n" % len(contents) + contents + b"\nendstream"
    if annotation:
        annots = b"/Annots [%d 0 R] /MediaBox" % (len(parts) + 1)
        parts[2] = parts[2].replace(b"/MediaBox", annots)
        parts.append(b"<< /Type /Annot /Subtype /%s /Rect [35 660 110 680] >>" % annotation)
    return pdf_bytes(parts)


def wrap_control(element):
    from docx.oxml import OxmlElement

    control = OxmlElement("w:sdt")
    control.append(OxmlElement("w:sdtPr"))
    content = OxmlElement("w:sdtContent")
    control.append(content)
    element.addprevious(control)
    content.append(element)
    return control


def purchase_docx(wrap=None):
    from docx import Document

    doc = Document()
    doc.add_paragraph("常规采购 ID-A001 可直接报销。")
    table = doc.add_table(rows=1, cols=2)
    table.style = "Table Grid"
    table.cell(0, 0).text = "跨区采购"
    cell = table.cell(0, 1)
    cell.text = "禁止直接报销"
    if wrap:
        paragraph = cell.paragraphs[0]
        wrap_control({
            "table": table._tbl, "row": table.rows[0]._tr, "cell": cell._tc,
            "paragraph": paragraph._p, "run": paragraph.runs[0]._r,
        }[wrap])
    return serialize(doc)


def nested_docx():
    from docx import Document

    doc = Document()
    row = doc.add_table(rows=1, cols=2)
    row.cell(0, 0).text = "常规采购可直接报销"
    cell = row.cell(0, 1)
    cell.text = "另行规定"
    inner = cell.add_table(rows=1, cols=2)
    inner.cell(0, 0).text = "跨区采购"
    inner.cell(0, 1).text = "禁止直接报销"
    inner.cell(0, 1).add_table(rows=1, cols=1).cell(0, 0).text = "先经复核"
    cell.add_paragraph("附审批单")
    return serialize(doc)


class ParserTests(unittest.TestCase):
    def test_ready(self):
        for flags, ready in [([], True), (["-S"], False)]:
            result = subprocess.run(
                [sys.executable, "-I", "-B", *flags, str(SCRIPT), "--check"],
                env={}, input=b"", capture_output=True, timeout=30, check=False,
            )
            self.assertEqual(result.stderr, b"")
            if ready:
                self.assertEqual(result.returncode, 0)
                self.assertEqual(json.loads(result.stdout), {
                    "version": 3, "formats": ["pdf", "xlsx", "png", "jpeg", "docx", "pptx"],
                })
            else:
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b"")

    def test_offline(self):
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-c", (
                "import os, runpy, sys; runpy.run_path(sys.argv[1])['isolate'](); "
                "assert os.environ['ORT_DISABLE_TELEMETRY'] == '1'; "
                "assert 'onnxruntime' not in sys.modules"
            ), str(SCRIPT)],
            env={"ORT_DISABLE_TELEMETRY": "0"}, capture_output=True, timeout=10, check=False,
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stderr, b"")

    def test_xlsx(self):
        from openpyxl import Workbook

        book = Workbook()
        sheet = book.active
        sheet.title = "额度（元）"
        sheet.append(["项目", "金额", "内部列", "折扣"])
        sheet.append(["甲\n续行", 500, "不公开内容", 0.125])
        sheet["D2"].number_format = "0.0%"
        sheet.append(["隐藏行", 900])
        sheet.append(["小计", "=SUM(B2:B3)"])
        sheet.append(["注：限有效期内", None, None, None])
        sheet.merge_cells("A5:D5")
        sheet.column_dimensions["C"].hidden = True
        sheet.row_dimensions[3].hidden = True
        hidden = book.create_sheet("不公开工作表")
        hidden.sheet_state = "hidden"
        hidden.append(["密封工作表"])
        result = isolated("xlsx", serialize(book))
        self.assertIn('甲\n续行', result["body"])
        self.assertIn("12.5%", result["body"])
        self.assertIn("500", result["body"])
        self.assertNotRegex(json.dumps(result, ensure_ascii=False), "不公开|隐藏行|密封工作表|SUM|900")
        source = result["sourceMap"]
        self.assertTrue(source["reviewRequired"])
        self.assertEqual([r["startRow"] for r in source["regions"]], [1, 2, 4, 5])
        self.assertEqual(source["regions"][-1]["role"], "footnote")
        self.assertEqual(source["regions"][1]["lastLine"], 3)

    def test_xlsx_merged_title(self):
        from openpyxl import Workbook

        book = Workbook()
        sheet = book.active
        sheet.append(["华东有效订单"])
        sheet.merge_cells("A1:C1")
        sheet.append(["项目", "数量（件）", "金额（元）"])
        sheet.append(["甲", 2, 90])
        sheet.append(["注：小计不含运费"])
        sheet.merge_cells("A4:C4")
        result = isolated("xlsx", serialize(book))
        rows = result["sourceMap"]["regions"]
        self.assertEqual([r["role"] for r in rows], ["caption", "table", "table", "footnote"])
        self.assertEqual([r["startRow"] for r in rows], [1, 2, 3, 4])
        self.assertEqual(result["body"].splitlines()[1], "项目\t数量（件）\t金额（元）")
        self.assertTrue(rows[-1]["reviewRequired"])

    def test_docx(self):
        from docx import Document

        doc = Document()
        doc.core_properties.author = "内部元数据"
        doc.add_heading("适用范围", level=2)
        doc.add_paragraph("跨区采购")
        table = doc.add_table(rows=2, cols=2)
        table.cell(0, 0).text = "单位"
        table.cell(0, 1).text = "限额"
        table.cell(1, 0).text = "元"
        table.cell(1, 1).text = "50"
        doc.add_paragraph("注：逾期须重审")
        result = isolated("docx", serialize(doc))
        self.assertFalse(result["sourceMap"]["reviewRequired"])
        self.assertEqual(result["body"], "适用范围\n跨区采购\n单位\t限额\n元\t50\n注：逾期须重审")
        regions = result["sourceMap"]["regions"]
        self.assertEqual(regions[0]["depth"], 2)
        self.assertEqual(regions[3]["tableRow"], 2)
        self.assertEqual(regions[3]["paragraph"], 3)
        doc.add_paragraph().add_run("隐藏内容").font.hidden = True
        isolated("docx", serialize(doc), False)

    def test_docx_nested(self):
        raw = nested_docx()
        with ZipFile(BytesIO(raw)) as archive:
            xml = archive.read("word/document.xml").decode()
            self.assertIn("跨区采购", xml)
            self.assertIn("禁止直接报销", xml)
        result = isolated("docx", raw)
        source = result["sourceMap"]
        self.assertTrue(source["reviewRequired"])
        self.assertEqual(source["parserVersion"], "local-docx-v3")
        self.assertTrue(aligned(["常规采购可直接报销", "另行规定", "跨区采购", "禁止直接报销", "先经复核", "附审批单"],
                                result["body"]))
        self.assertEqual([(r["paragraph"], r["tableRow"]) for r in source["regions"]], [(1, 1)])

    def test_docx_merged(self):
        from docx import Document

        doc = Document()
        table = doc.add_table(rows=1, cols=3)
        table.cell(0, 0).merge(table.cell(0, 1)).text = "跨区"
        table.cell(0, 2).text = "禁止直接报销"
        result = isolated("docx", serialize(doc))
        self.assertEqual(result["body"], "跨区\t\t禁止直接报销")
        self.assertFalse(result["sourceMap"]["reviewRequired"])

        doc = Document()
        table = doc.add_table(rows=2, cols=3)
        table.cell(0, 0).merge(table.cell(1, 0)).text = "跨区"
        table.cell(0, 1).merge(table.cell(0, 2)).text = "报销规则"
        table.cell(1, 1).text = "上限"
        table.cell(1, 2).text = "50"
        result = isolated("docx", serialize(doc))
        self.assertEqual(result["body"], "跨区\t报销规则\t\n\t上限\t50")
        self.assertTrue(result["sourceMap"]["reviewRequired"])
        self.assertEqual([r["tableRow"] for r in result["sourceMap"]["regions"]], [1, 2])

    def test_docx_wrapped_table(self):
        from docx import Document

        doc = Document(BytesIO(nested_docx()))
        cell = doc.tables[0].cell(0, 1)
        wrap_control(cell.tables[0]._tbl)
        # 库默认跳过内容控件。实际解析须保留子表内容，定位仍然只能到外层行。
        self.assertFalse(cell.tables)
        result = isolated("docx", serialize(doc))
        self.assertTrue(result["sourceMap"]["reviewRequired"])
        self.assertEqual(result["body"], isolated("docx", nested_docx())["body"])

    def test_docx_controls(self):
        for wrap in (None, "table", "row", "cell", "paragraph", "run"):
            with self.subTest(wrap=wrap):
                raw = purchase_docx(wrap)
                with ZipFile(BytesIO(raw)) as archive:
                    xml = archive.read("word/document.xml").decode()
                    self.assertEqual(xml.count("禁止直接报销"), 1)
                    self.assertNotIn("<w:vMerge", xml)
                    self.assertEqual(xml.count("<w:tbl>"), 1)
                result = isolated("docx", raw)
                self.assertEqual(result["body"], "常规采购 ID-A001 可直接报销。\n跨区采购\t禁止直接报销")
                source = result["sourceMap"]
                self.assertEqual(source["reviewRequired"], wrap is not None)
                self.assertEqual([(r["paragraph"], r.get("tableRow"), r["firstLine"], r["lastLine"])
                                  for r in source["regions"]], [(1, None, 1, 1), (2, 1, 2, 2)])

    def test_docx_inline_controls(self):
        from docx import Document
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn

        doc = Document()
        heading = doc.add_heading("差旅制度", level=2)
        wrap_control(heading._p)
        p = doc.add_paragraph("跨区采购")
        control = wrap_control(wrap_control(p.add_run("不")._r))
        alias = OxmlElement("w:alias")
        alias.set(qn("w:val"), "控件元数据")
        control[0].append(alias)
        disabled = OxmlElement("w:showingPlcHdr")
        disabled.set(qn("w:val"), "0")
        control[0].append(disabled)
        p.add_run("可报销。")
        placeholder = wrap_control(p.add_run("占位提示")._r)
        placeholder[0].append(OxmlElement("w:showingPlcHdr"))
        doc.add_paragraph("结束")
        result = isolated("docx", serialize(doc))
        self.assertEqual(result["body"], "差旅制度\n跨区采购不可报销。\n结束")
        source = result["sourceMap"]
        self.assertTrue(source["reviewRequired"])
        self.assertEqual(source["regions"][0]["depth"], 2)
        self.assertEqual([r["paragraph"] for r in source["regions"]], [1, 2, 3])

    def test_docx_other_wrappers(self):
        from docx import Document
        from docx.oxml import OxmlElement

        # 未知包装不应被当成可直接复核的普通正文。超链接本来就能可靠读取显示文字。
        for tag in ("hyperlink", "smartTag", "customXml", "fldSimple", "ins", "moveTo"):
            with self.subTest(tag=tag):
                doc = Document()
                p = doc.add_paragraph("跨区采购")
                run = p.add_run("不")._r
                wrapper = OxmlElement("w:" + tag)
                run.addprevious(wrapper)
                wrapper.append(run)
                p.add_run("可报销。")
                result = isolated("docx", serialize(doc))
                self.assertEqual(result["sourceMap"]["reviewRequired"], tag != "hyperlink")
                if tag == "hyperlink":
                    self.assertEqual(result["body"], "跨区采购不可报销。")

    def test_docx_non_text_marks(self):
        from docx import Document
        from docx.oxml import OxmlElement

        for tag in ("sym", "pict", "footnoteReference", "endnoteReference", "strike"):
            with self.subTest(tag=tag):
                doc = Document()
                run = doc.add_paragraph().add_run("可以报销")
                if tag == "strike":
                    run.font.strike = True
                else:
                    run._r.append(OxmlElement("w:" + tag))
                result = isolated("docx", serialize(doc))
                self.assertTrue(result["sourceMap"]["reviewRequired"])

    def test_docx_equation_and_checkbox(self):
        from docx import Document
        from docx.oxml import parse_xml
        from docx.oxml.ns import nsdecls

        for xml in (
            f'<m:oMath {nsdecls("m")}><m:r><m:t>≤100</m:t></m:r></m:oMath>',
            f'<w:r {nsdecls("w")}><w:fldChar w:fldCharType="begin"><w:ffData><w:checkBox>'
            '<w:checked w:val="false"/></w:checkBox></w:ffData></w:fldChar>'
            '<w:instrText> FORMCHECKBOX </w:instrText><w:fldChar w:fldCharType="end"/></w:r>',
        ):
            with self.subTest(xml=xml):
                doc = Document()
                p = doc.add_paragraph("异地")
                p._p.append(parse_xml(xml))
                p.add_run("可报销。")
                result = isolated("docx", serialize(doc))
                self.assertTrue(result["sourceMap"]["reviewRequired"])

    def test_docx_outside_body(self):
        from docx import Document

        for part in ("header", "footer", None):
            with self.subTest(part=part):
                doc = Document()
                run = doc.add_paragraph().add_run("可以报销")
                doc.sections[0].header.paragraphs[0].text = ""
                if part:
                    getattr(doc.sections[0], part).paragraphs[0].text = "异地不得报销"
                else:
                    run.font.strike = False
                result = isolated("docx", serialize(doc))
                # 段落定位仅支持主文档，不把页眉、页脚伪装成正文段落。
                self.assertEqual(result["body"], "可以报销")
                self.assertEqual(result["sourceMap"]["reviewRequired"], part is not None)

    def test_pptx(self):
        from pptx import Presentation
        from pptx.util import Inches

        deck = Presentation()
        slide = deck.slides.add_slide(deck.slide_layouts[1])
        slide.shapes.title.text = "采购"
        slide.notes_slide.notes_text_frame.text = "内部讲稿"
        table = slide.shapes.add_table(1, 2, Inches(1), Inches(2), Inches(3), Inches(1))
        table.table.cell(0, 0).text = "单位"
        table.table.cell(0, 1).text = "元"
        second = deck.slides.add_slide(deck.slide_layouts[1])
        second.shapes.title.text = "隐藏页"
        second.element.set("show", "0")
        result = isolated("pptx", serialize(deck))
        self.assertEqual(result["body"], "采购\n单位\t元")
        self.assertTrue(result["sourceMap"]["reviewRequired"])
        self.assertEqual(result["sourceMap"]["regions"][1]["shape"], table.shape_id)

    def test_pdf(self):
        doc = isolated("pdf", digital_pdf())
        self.assertFalse(doc["sourceMap"]["reviewRequired"])
        lines = doc["body"].splitlines()
        self.assertEqual(lines[0], "SCOPE")
        self.assertEqual(lines[1:9], ["LEFT COLUMN TEXT " + str(i) for i in range(8)])
        self.assertEqual(lines[9:17], ["RIGHT COLUMN TEXT " + str(i) for i in range(8)])
        self.assertEqual(lines[-1], "EXCEPTION CONTINUED")
        regions = doc["sourceMap"]["regions"]
        self.assertEqual(regions[0]["role"], "heading")
        self.assertEqual(regions[-1]["page"], 2)
        for region in regions:
            left, top, right, bottom = region["box"]
            self.assertTrue(0 <= left < right <= 1 and 0 <= top < bottom <= 1)

    def test_pdf_visibility(self):
        # 原生层存在但渲染不可见的文字不得成为引用。此处用确定性的替代识别器检测路径。
        from unittest.mock import patch

        for extra in (
            "BT /F1 11 Tf 3 Tr 25 250 Td (UNSEEN) Tj ET",
            "BT /F1 11 Tf 25 250 Td (UNSEEN) Tj ET 0 g 20 225 180 50 re f",
        ):
            doc = MODULE["Document"]("pdf")
            parse = MODULE["parse_pdf"]
            with patch.dict(parse.__globals__, ocr_blocks=lambda image: []):
                parse(digital_pdf(extra), doc)
            self.assertTrue(doc.review)
            self.assertEqual(doc.result()["body"], "EXCEPTION CONTINUED")

    def test_pdf_marks(self):
        from unittest.mock import Mock, patch

        import pypdfium2 as pdfium

        small = ("VOID", 300, 640, 105, 40)
        large = ("VOID", 100, 100, 210, 80)
        for marks, calls in [
            ([small], 0), ([large], 1), ([("SIGN", 120, 255, 48, 20)], 0),
            ([("*", 405, 240, 22, 12)], 0), ([small, large], 1),
        ]:
            with self.subTest(marks=marks):
                raw = marked_pdf(marks)
                with pdfium.PdfDocument(raw) as rendered:
                    page = rendered[0]
                    bitmap = page.render(scale=2)
                    pixels = bitmap.to_pil().convert("L")
                    bitmap.close()
                    page.close()
                for _, x, y, w, h in marks:
                    region = pixels.crop((2*x, 2*(842-y-h), 2*(x+w), 2*(842-y)))
                    self.assertGreater(sum(region.histogram()[:128]), 0)
                parse, ocr = MODULE["parse"], Mock(return_value=[])
                with patch.dict(parse.__globals__, ocr_blocks=ocr):
                    result = parse("pdf", raw)
                self.assertEqual(ocr.call_count, calls)
                self.assertEqual(result["body"], "PERMIT ID-A001 APPROVED")
                self.assertTrue(result["sourceMap"]["reviewRequired"])
        source = isolated("pdf", marked_pdf([small]))["sourceMap"]
        self.assertTrue(source["reviewRequired"])
        self.assertEqual(source["parserVersion"], "local-pdf-v3")
        self.assertFalse(isolated("pdf", marked_pdf())["sourceMap"]["reviewRequired"])

    def test_pdf_small_overlay(self):
        from unittest.mock import Mock, patch

        doc = MODULE["Document"]("pdf")
        parse, ocr = MODULE["parse_pdf"], Mock(return_value=[])
        with patch.dict(parse.__globals__, ocr_blocks=ocr):
            parse(marked_pdf([("VOID", 35, 692, 80, 25)]), doc)
        self.assertTrue(doc.review)
        self.assertEqual(ocr.call_count, 1)
        self.assertEqual(doc.parts, [])

    def test_pdf_annotations(self):
        for kind, review in [(b"Stamp", True), (b"Ink", True), (b"Link", False)]:
            with self.subTest(kind=kind):
                result = MODULE["parse"]("pdf", marked_pdf(annotation=kind))
                self.assertEqual(result["sourceMap"]["reviewRequired"], review)

    def test_pdf_vector_stamp(self):
        import pypdfium2 as pdfium
        import pdfplumber

        raw = marked_pdf(drawing=VOID_PATH)
        with pdfplumber.open(BytesIO(raw)) as pdf, pdfium.PdfDocument(raw) as rendered:
            page = pdf.pages[0]
            self.assertFalse(page.images or page.annots)
            self.assertEqual(page.extract_text(), "PERMIT ID-A001 APPROVED")
            image = rendered[0]
            bitmap = image.render(scale=2)
            pixels = bitmap.to_pil().convert("RGB")
            bitmap.close()
            image.close()
            stamp = pixels.crop((600, 324, 810, 404))
            self.assertGreater(sum(r > 200 and g < 100 and b < 100
                                   for r, g, b in stamp.get_flattened_data()), 4000)
        plain = isolated("pdf", marked_pdf())
        self.assertFalse(plain["sourceMap"]["reviewRequired"])
        for form in (False, True):
            with self.subTest(form=form):
                result = isolated("pdf", marked_pdf(drawing=VOID_PATH, form=form))
                self.assertEqual(result["body"], plain["body"])
                self.assertEqual(result["sourceMap"]["regions"], plain["sourceMap"]["regions"])
                self.assertTrue(result["sourceMap"]["reviewRequired"])

    def test_pdf_other_marks(self):
        for drawing in (
            b"1 w 300 640 m 405 680 l S 300 680 m 405 640 l S",
            b"325 650 m 300 625 300 675 325 650 c S",
            b"620 650 m 480 625 480 675 620 650 c S",
            b"300 640 m 330 643 l 310 675 l h f",
            b"2 w 28 704 m 198 704 l S",
            b"28 703 170 2 re f",
            b"28 701 170 6 re f",
            b"28 700 170 8 re f",
            b"30 702 m 196 702 l 197 702 198 703 198 704 c 198 705 l 198 706 197 707 196 707 c "
            b"30 707 l 29 707 28 706 28 705 c 28 704 l 28 703 29 702 30 702 c h f",
            ORTHOGONAL_MARK,
            b"315 646 2 26 re 333 646 2 26 re 305 666 10 2 re 305 659 10 2 re 305 652 10 2 re "
            b"333 666 12 2 re 333 659 12 2 re 333 652 12 2 re f",
        ):
            with self.subTest(drawing=drawing):
                result = isolated("pdf", marked_pdf(drawing=drawing))
                self.assertEqual(result["body"], "PERMIT ID-A001 APPROVED")
                self.assertTrue(result["sourceMap"]["reviewRequired"])

    def test_pdf_borders(self):
        for drawing in (
            b"q 1 0 0 RG 3 w 300 640 105 40 re S Q",
            b"0.7 w 30 697 m 205 697 l S 20 30 550 780 re S",
            b"0.8 w 200 660 m 300 660 l 300 720 l S 300 720 m 200 720 l 200 660 l S",
            b"1 w 620 680 m 680 697 l S",
            b"620 650 m 640 625 640 675 620 650 c S",
            b"0.8 w 310 640 m 395 640 l 400 640 405 645 405 650 c 405 670 l 405 675 400 680 395 680 c "
            b"310 680 l 305 680 300 675 300 670 c 300 650 l 300 645 305 640 310 640 c h S",
            b"q 320 630 m 300 660 l 410 670 l h W n Q",
            GRID,
        ):
            with self.subTest(drawing=drawing):
                result = isolated("pdf", marked_pdf(drawing=drawing))
                self.assertFalse(result["sourceMap"]["reviewRequired"])
                self.assertEqual(result["body"].splitlines()[0], "PERMIT ID-A001 APPROVED")
                if drawing == GRID:
                    self.assertEqual(result["body"].splitlines()[1:], ["ITEM\tLIMIT", "TAXI\t50"])
                    self.assertEqual([r["role"] for r in result["sourceMap"]["regions"]],
                                     ["paragraph", "table", "table"])

    def test_invalid(self):
        isolated("pdf", digital_pdf(redaction=True), False)
        for kind in ("pdf", "png", "jpeg", "docx", "pptx", "xlsx", "txt"):
            isolated(kind, b"invalid", False)
        for where, data in [
            ("../unexpected", b"invalid"),
            ("xl/extra.bin", b"x" * (2 * 1024 * 1024)),
            ("xl/activeX/object.bin", b"invalid"),
            ("xl/test.xml", b'<!DOCTYPE internal><test/>'),
        ]:
            raw = BytesIO()
            with ZipFile(raw, "w", compression=ZIP_DEFLATED) as archive:
                archive.writestr("xl/workbook.xml", "<workbook/>")
                archive.writestr(where, data)
            with self.assertRaises((ValueError, OSError)):
                MODULE["office_preflight"](raw.getvalue(), MODULE["Document"]("xlsx"))

    def test_continuation(self):
        def row(top, body):
            return [
                (0, top, 15, top + 20, "甲", 0.99),
                (20, top, 80, top + 20, body, 0.97),
                (90, top, 110, top + 20, "12", 0.98),
            ]

        prior, following = row(0, "分两行的"), row(39, "另一项")
        word = (21, 17, 53, 36, "标题", 0.88)
        joined = MODULE["table_lines"]([prior, [word], following])
        self.assertEqual(len(joined), 2)
        self.assertEqual(joined[0][1], (20, 0, 80, 36, "分两行的\n标题", 0.88))
        self.assertEqual(joined[1], following)
        for separate in [
            (21, 17, 53, 36, "注：特殊情况", 0.88),
            (21, 17, 108, 36, "跨列说明", 0.88),
            (0, 17, 13, 36, "页", 0.88),
            (21, 28, 53, 45, "标题", 0.88),
        ]:
            layout = [prior, [separate], following]
            self.assertEqual(MODULE["table_lines"](layout), layout)
        self.assertEqual(len(MODULE["table_lines"]([prior, [word]])), 2)
        split = [prior[0], (20, 0, 51, 20, "分两", 0.91), (49, 1, 80, 19, "行的", 0.92), prior[2]]
        joined = MODULE["table_lines"]([split, [word], following])
        self.assertEqual(joined[0][1], (20, 0, 80, 36, "分两\t行的\n标题", 0.88))
        separate = [prior[0], split[1], (59, 1, 80, 19, "备注", 0.92), prior[2]]
        self.assertEqual(len(MODULE["table_lines"]([separate, [word], following])), 3)

    def test_ocr_row(self):
        # 同一记录的品名上移，序号与数量字体较小。避免首个高框决定全部列的归属。
        columns = [(15, 0, 45, 36, "双语", 0.95), (58, 10, 75, 48, "个", 0.92),
                   (103, 12, 120, 50, "金额", 0.94)]
        self.assertTrue(MODULE["same_line"](columns, (80, 20, 90, 42, "3", 0.9)))
        self.assertFalse(MODULE["same_line"](columns, (15, 32, 47, 63, "次行", 0.91)))
        self.assertFalse(MODULE["same_line"](columns, (79, 46, 92, 70, "4", 0.9)))
        mixed = [columns[0], (59, 10, 72, 53, "枚", 0.97), columns[2],
                 (140, 14, 160, 48, "规格", 0.96)]
        self.assertTrue(MODULE["same_line"](mixed, (80, 20, 90, 42, "3", 0.9)))

    def test_scanned(self):
        from PIL import Image, ImageDraw, ImageFont

        image = Image.new("RGB", (860, 230), "white")
        draw = ImageDraw.Draw(image)
        draw.text((50, 30), "INVOICE 5809", font=ImageFont.load_default(size=65), fill="black")
        draw.text((50, 125), "TOTAL 620.00", font=ImageFont.load_default(size=60), fill="black")
        for kind in ("png", "jpeg", "pdf"):
            with self.subTest(kind=kind):
                raw = BytesIO()
                image.save(raw, format=kind.upper(), resolution=144, quality=95)
                doc = isolated(kind, raw.getvalue())
                self.assertTrue(doc["sourceMap"]["reviewRequired"])
                self.assertIn("5809", doc["body"])
                self.assertIn("620.00", doc["body"])
                for region in doc["sourceMap"]["regions"]:
                    self.assertEqual(region["method"], "ocr")
                    self.assertTrue(0 <= region["confidence"] <= 1)


def normalize(text):
    return re.sub(r'[\s,"]', "", unicodedata.normalize("NFKC", str(text))).replace("−", "-")


def truth(name, row):
    if name == "report":
        return row["code"], row["title"], row["question"], row["score"]
    if name == "assessment":
        return row["question"], row["previous"], row["current"]
    if name == "issue":
        return row["id"], row["name"], row["model"], row["location"], row["lot"], row["unit"], row["ordered"], row["qty"]
    if name == "statement":
        return row["code"], row["kind"], row["name"], row["model"], f'{Decimal(row["delta"]) / 100:.2f}'
    if name == "quotation":
        return row["model"], row["qty"], row["price"], row["amount"]
    raise ValueError(name)


def aligned(parts, line):
    start = 0
    for part in parts:
        i = line.find(part, start)
        if i < 0:
            return False
        start = i + len(part)
    return True


def evaluate(name, data, pages, expected_pages):
    checks = 0
    missing = []
    broken = []
    # 同一报价单的每个版式单独计分，缺失末页不能导致分母同步减少。
    groups = ([pages[i] if i < len(pages) else [] for i in range(expected_pages)]
              if name == "quotation" else [[line for page in pages for line in page]])
    for page, group in enumerate(groups, start=1):
        lines = [normalize(line) for line in group]
        for i, row in enumerate(data["log" if name == "report" else "rows"], start=1):
            parts = tuple(map(normalize, truth(name, row)))
            checks += 1
            if not any(parts[0] in line for line in lines):
                missing.append((page, i))
            if not any(aligned(parts, line) for line in lines):
                broken.append((page, i))
    return {"count": checks, "keys": checks - len(missing), "whole": checks - len(broken),
            "missing": missing, "broken": broken}


def by_page(doc):
    pages = []
    lines = doc["body"].split("\n")
    for region in doc["sourceMap"]["regions"]:
        while len(pages) < region["page"]:
            pages.append([])
        pages[region["page"] - 1].append("\n".join(lines[region["firstLine"] - 1:region["lastLine"]]))
    return pages


def benchmark(folder, scan, book=False):
    import pdfplumber
    import pypdfium2 as pdfium

    samples = json.loads((folder / "regressions/samples.json").read_text())
    for sample in samples:
        name = sample["name"]
        if name not in {"assessment", "report", "issue", "statement", "quotation"}:
            continue
        raw = (folder / (name + ".pdf")).read_bytes()
        with pdfium.PdfDocument(raw) as original:
            expected_pages = len(original)
        modes = ["plain", "layout"]
        if scan and name in {"issue", "statement", "quotation"}:
            modes.append("ocr")
        if book:
            modes = ["scanbook"] if name == "statement" else []
        for mode in modes:
            context = {}
            start = time.perf_counter()
            before = resource.getrusage(resource.RUSAGE_CHILDREN)
            cpu = time.process_time()
            if mode == "plain":
                with pdfplumber.open(BytesIO(raw)) as pdf:
                    pages = [[row["text"] for row in page.extract_text_lines()] for page in pdf.pages]
            elif mode == "layout":
                pages = by_page(isolated("pdf", raw))
            elif mode == "scanbook":
                # 模拟扫描仪一次输出三页 JPEG 压缩 PDF，单进程共用模型，真实检验累计内存峰值。
                with pdfium.PdfDocument(raw) as pdf:
                    images = [MODULE["raster_page"](page) for page in pdf]
                stream = BytesIO()
                # 沿用首轮合成样本的 UTC 时间，避免 PDF 元数据破坏字节级前后对照。
                stamp = time.strptime("20261231190554", "%Y%m%d%H%M%S")
                images[0].save(stream, format="PDF", save_all=True, append_images=images[1:],
                               resolution=180, quality=95, creationDate=stamp, modDate=stamp)
                data = stream.getvalue()
                parsed_at = time.perf_counter()
                doc = isolated("pdf", data)
                source = doc["sourceMap"]
                if not source["reviewRequired"] or any(r["method"] != "ocr" for r in source["regions"]):
                    raise AssertionError("整件扫描资料必须标记为需复核的 OCR 原件")
                pages = by_page(doc)
                context = {
                    "inputBytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                    "secondsExcludingFixture": round(time.perf_counter() - parsed_at, 3),
                    "reviewRequired": source["reviewRequired"], "regionsPerPage": list(map(len, pages)),
                }
            else:
                pages = []
                with pdfium.PdfDocument(raw) as pdf:
                    for page in pdf:
                        image = MODULE["raster_page"](page)
                        page.close()
                        png = BytesIO()
                        image.save(png, format="PNG")
                        pages.extend(by_page(isolated("png", png.getvalue())))
            after = resource.getrusage(resource.RUSAGE_CHILDREN)
            report = {
                "file": name, "mode": mode, "pages": len(pages), "seconds": round(time.perf_counter() - start, 3),
                "cpuSeconds": round(time.process_time() - cpu + after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime, 3),
                "peakChildMiBToDate": round(after.ru_maxrss / (1024 ** (2 if sys.platform == "darwin" else 1)), 1),
                **evaluate(name, sample["data"], pages, expected_pages),
                **context,
            }
            print(json.dumps(report, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "--benchmark":
        benchmark(Path(sys.argv[2]), "--scan" in sys.argv, "--scan-book" in sys.argv)
    elif sys.argv[1:] in (["--review-fixtures"], ["--review-v3-fixtures"]):
        import base64

        samples = {
            "nested": nested_docx(),
            "stamp": marked_pdf([("VOID", 300, 640, 105, 40)]),
            "plain": marked_pdf(),
        }
        if sys.argv[1] == "--review-v3-fixtures":
            samples.update({
                "normal": purchase_docx(),
                "sdtTable": purchase_docx("table"),
                "sdtCellParagraph": purchase_docx("paragraph"),
                "sdtRun": purchase_docx("run"),
                "vector": marked_pdf(drawing=VOID_PATH),
                "annotation": marked_pdf(annotation=b"Stamp"),
                "border": marked_pdf(drawing=b"1 0 0 RG 3 w 300 640 105 40 re S"),
                "grid": marked_pdf(drawing=GRID),
            })
        print(json.dumps({key: base64.b64encode(data).decode() for key, data in samples.items()}))
    else:
        unittest.main()
