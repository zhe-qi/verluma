"""对 --all 生成的 PDF 做独立验收。生产编译路径不调用 Python。"""

import json
import re
from decimal import Decimal
from pathlib import Path

import pymupdf
import zxingcpp
from PIL import Image

OUTPUT = Path(__file__).resolve().parents[6] / "output/pdf"


def compact(text):
    return "".join(text.split()).replace("−", "-")


def money(cents):
    return f"{Decimal(cents) / 100:.2f}"


def statement(name, data, pages):
    balance = data["opening"]
    rows = data["rows"]
    cursor = 0
    early = False
    for text in pages:
        codes = re.findall(r"XS\d{5}", text)
        group = rows[cursor:cursor + len(codes)]
        assert codes and codes == [row["code"] for row in group]
        assert "业务日期业务单号类型摘要规格发生额" in text
        assert ("承前页" in text) == (cursor > 0)
        assert ("承前页" if cursor else "期初应收") + money(balance) in text
        for r in group:
            assert r["date"] + r["code"] + r["kind"] + r["name"] + r["model"] + money(r["delta"]) in text
        subtotal = sum(row["delta"] for row in group)
        balance += subtotal
        cursor += len(codes)
        final = cursor == len(rows)
        assert text.count("本页小计") == 1
        assert "本页小计" + money(subtotal) + ("期末应收" if final else "过次页") + money(balance) in text
        for label in ("客户确认盖章", "期末应收", "本期发生额合计"):
            assert text.count(label) == int(final)
        if not final and balance == data["closing"]:
            early = True
        if final and name in ("statement-zero", "statement-negative"):
            assert subtotal < 0
    assert cursor == len(rows) and balance == data["closing"]
    assert "本期发生额合计" + money(balance - data["opening"]) in pages[-1]
    if name == "statement-early":
        assert early
    if name == "statement-zero":
        assert balance == 0
    if name == "statement-negative":
        assert balance < 0


def issue(name, data, pages):
    rows = data["rows"]
    text = "".join(pages)
    assert re.findall(r"M\d{4}", text) == [r["id"] for r in rows]
    for i, page in enumerate(pages):
        assert "编码品名规格库位/批次单位应发实发" in page
        assert re.search(r"M\d{4}", page)
        for label in ("实发合计", "交接备注", "收货确认及日期"):
            assert page.count(label) == int(i == len(pages) - 1)
    for unit in {r["unit"] for r in rows}:
        total = sum(r["qty"] for r in rows if r["unit"] == unit)
        assert f"{total}{unit}" in pages[-1]
    assert rows[-1]["id"] in pages[-1] and data["note"] in pages[-1]
    if "total" in data:
        cents = sum(r["qty"] * r["price"] for r in rows)
        assert "价税合计CNY" + money(cents) in pages[-1] and data["upper"] in pages[-1]
    else:
        assert not re.search("金额|单价|人民币|CNY", text)
    if name in ("issue-before", "issue-after"):
        assert len(pages) == (1 if name == "issue-before" else 2)


def quotation(doc, data, pages):
    def decimal(value):
        return Decimal(value.replace(",", ""))

    total = sum(decimal(r["price"]) * r["qty"] for r in data["rows"])
    assert total - decimal(data["discount"] or "0") == decimal(data["total"])
    for page, preset, text in zip(doc, data["presets"], pages, strict=True):
        assert data["number"] in text and data["valid"] in text
        assert data["currency"] + data["total"] in text
        assert ("含税合计" if data["taxIncluded"] else "未税合计") in text
        assert ("人民币" not in text if data["upper"] is None else data["upper"] in text)
        assert round(page.rect.width) == (612 if preset["paper"] == "us-letter" else 595)
        if data["discount"]:
            assert "-" + data["currency"] + data["discount"] in text
        bilingual = preset["language"] == "bilingual"
        for i, r in enumerate(data["rows"], 1):
            fields = [str(i), r["name"], r["english"] if bilingual else "", r["model"],
                      "件/pc" if bilingual else "件", str(r["qty"]), r["price"], r["amount"]]
            assert compact("".join(fields)) in text
        if preset["theme"] != "traditional":
            pix = page.get_pixmap(dpi=300, clip=pymupdf.Rect(0, 0, page.rect.width, 180))
            image = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            codes = [(str(code.format), code.text) for code in zxingcpp.read_barcodes(image)]
            expected = "QR Code" if preset["theme"] == "modern" else "Code 39"
            assert codes == [(expected, data["number"])], codes


def chart(page, data):
    # 直接量取嵌入 PDF 的矢量横条长度和竖线位置，避免只校验文字。
    shapes = [item["rect"] for item in page.get_drawings() if 12 < item["rect"].height < 25]
    assert len(shapes) == 15
    for i, row in enumerate(data["dimensions"]):
        track, bar, marker = shapes[3 * i:3 * i + 3]
        assert round(100 * bar.width / track.width) == row["current"]
        assert round(100 * (marker.x0 - track.x0) / track.width) == row["previous"]


def report(doc, data, pages):
    chart(doc[1], data)
    toc = doc.get_toc()
    titles = ["自评概览", *(r["title"] for r in data["sections"]), "后续安排"]
    if data["log"]:
        titles.append("附录·每周练习记录")
    for _, title, page in toc:
        assert compact(title) in pages[page - 1]
        assert not pages[page - 1].split("模拟数据/")[0].endswith(compact(title))
    bookmarks = [(compact(title), p) for level, title, p in toc if level == 1]
    assert [t for t, _ in bookmarks] == [str(i) + t for i, t in enumerate(titles, 1)]
    assert [link["page"] + 1 for link in doc[0].get_links()] == [p for _, p in bookmarks]
    for title, page in bookmarks:
        assert re.search(re.escape(title) + r"\.+\u2060?" + str(page), pages[0])
    text = "".join(pages[1:])
    for section in data["sections"]:
        assert section["observation"] in text and section["experiment"] in text
    if data["log"]:
        assert any(link["page"] + 1 == bookmarks[-1][1] for link in doc[1].get_links())
        assert len(data["log"]) == 80
        assert re.findall(r"W\d-\d{2}", text) == [r["code"] for r in data["log"]]
        for page in pages[bookmarks[-1][1] - 1:]:
            assert "记录编号维度题目得分" in page
    else:
        assert "附录" not in text


def check(item):
    data = item["data"]
    name = item["name"]
    with pymupdf.open(OUTPUT / (item["relative"] + ".pdf")) as doc:
        pages = [compact(p.get_text()) for p in doc]
        for i, text in enumerate(pages, 1):
            assert text.endswith(f"{i}/{len(pages)}") and "�" not in text
        match item["templateName"]:
            case "statement":
                statement(name, data, pages)
            case "issue":
                issue(name, data, pages)
            case "quotation":
                quotation(doc, data, pages)
            case "report":
                report(doc, data, pages)
            case "assessment":
                assert len(pages) == 2 and [1, "题目明细", 2] in doc.get_toc()
                chart(doc[0], data)
                for row in data["rows"]:
                    delta = row["current"] - row["previous"]
                    expected = f"{row['id']}{row['title']}{row['question']}{row['previous']}{row['current']}{delta:+}"
                    assert expected in pages[1]
            case _:
                raise ValueError("未登记的样例")
        print(f"{name}　{len(pages)} 页通过")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("请关闭 Python 优化模式以启用断言")
    samples = json.loads((OUTPUT / "regressions/samples.json").read_text(encoding="utf-8"))
    assert len({s["name"] for s in samples}) == 17
    for sample in samples:
        check(sample)
