package internal

import (
	"archive/zip"
	"bytes"
	"io"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func workbook(t *testing.T) []byte {
	t.Helper()
	r := config("write")
	value := strings.Repeat("🙂", 16383) + "中"
	result := execute(t, r.Op, join(
		start(r), header("数据", "编号", "内容", "其他"),
		record(0, "数据", 1, 2, "00123", "=SUM(B1)", "  空 格  "),
		record(0, "数据", 2, 3, "9223372036854775807", value, strings.Repeat("\n", 253)),
		record(0, "数据", 3, 4, "+1", "-2", "@test"),
		packet(sheetEnd, nil), header("说明", "备注"),
		record(1, "说明", 4, 2, "中文 & <> 🙂"), packet(sheetEnd, nil), packet(end, nil)),
		"")
	if result.bytes != int64(len(result.data)) {
		t.Fatal("结束帧统计的长度与 ZIP 长度不符")
	}
	return result.data
}

func TestWorkbookRoundTrip(t *testing.T) {
	data := workbook(t)
	book, err := excelize.OpenReader(bytes.NewReader(data))
	check(t, err)
	defer func() { check(t, book.Close()) }()
	if !slices.Equal(book.GetSheetList(), []string{"数据", "说明"}) {
		t.Fatal("工作表顺序或名称错误")
	}
	for key, expected := range map[string]string{
		"A2": "00123", "B2": "=SUM(B1)", "C2": "  空 格  ", "A3": "9223372036854775807",
		"B3": strings.Repeat("🙂", 16383) + "中", "C3": strings.Repeat("\n", 253),
		"A4": "+1", "B4": "-2", "C4": "@test",
	} {
		value, err := book.GetCellValue("数据", key)
		check(t, err)
		if value != expected {
			t.Fatalf("%s 的文本回读不一致", key)
		}
	}
	notes, err := book.GetCellValue("说明", "A2")
	check(t, err)
	if notes != "中文 & <> 🙂" {
		t.Fatal("XML 特殊字符没有原样保留")
	}
	for _, name := range book.GetSheetList() {
		panes, err := book.GetPanes(name)
		check(t, err)
		if !panes.Freeze || panes.YSplit != 1 || panes.TopLeftCell != "A2" {
			t.Fatal("首行未冻结")
		}
		width, err := book.GetColWidth(name, "A")
		check(t, err)
		height, err := book.GetRowHeight(name, 1)
		check(t, err)
		if width != 16 || height != 26 {
			t.Fatal("行高或列宽错误")
		}
		for _, ref := range []string{"A1", "A2"} {
			id, err := book.GetCellStyle(name, ref)
			check(t, err)
			style, err := book.GetStyle(id)
			check(t, err)
			if style.Font == nil || style.Font.Bold != (ref == "A1") || len(style.Border) != 4 ||
				style.NumFmt != 49 || style.Alignment == nil || style.Alignment.Vertical != "center" {
				t.Fatalf("%s 样式错误 %+v", ref, style)
			}
		}
	}
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	check(t, err)
	for _, f := range z.File {
		reader, err := f.Open()
		check(t, err)
		content, err := io.ReadAll(reader)
		check(t, err)
		check(t, reader.Close())
		if strings.HasPrefix(f.Name, "xl/worksheets/") &&
			(bytes.Contains(content, []byte("<f>")) || bytes.Contains(content, []byte("<f "))) {
			t.Fatal("输出存在公式")
		}
	}
}

func TestLiteralEscapesNeverLoseText(t *testing.T) {
	r := config("write")
	// 普通字面量仍应写成 OOXML 的下划线转义，直接查 XML 避免同一库读写相互掩盖。
	input := func(heading, value string) []byte {
		return join(start(r), header("明细", heading), record(0, "明细", 1, 2, value), packet(sheetEnd, nil), packet(end, nil))
	}
	result := execute(t, r.Op, input("列_xD7FF_", "编号_xE000_"), "")
	z, err := zip.NewReader(bytes.NewReader(result.data), int64(len(result.data)))
	check(t, err)
	file, err := z.Open("xl/worksheets/sheet1.xml")
	check(t, err)
	content, err := io.ReadAll(file)
	check(t, err)
	check(t, file.Close())
	for _, literal := range []string{"列_x005F_xD7FF_", "编号_x005F_xE000_"} {
		if !bytes.Contains(content, []byte(literal)) {
			t.Fatal("原始工作表 XML 中缺少字面量")
		}
	}
	for _, literal := range []string{"hello_xD800_world", "_xD83D__xDC00_", "_xdfff_", "_xDBfF_"} {
		for row, workbook := range map[int][]byte{1: input(literal, "甲"), 2: input("列", literal)} {
			failed := execute(t, r.Op, workbook, invalidFile.Code)
			e := failed.err
			if len(failed.data) != 0 || e.SheetIndex == nil || *e.SheetIndex != 0 || e.Row != row || e.Column != 1 {
				t.Fatalf("拒绝含代理项的字面量时不得写出错误工作簿，定位 %+v", e)
			}
		}
	}
}

func uploaded(r request, data []byte) []byte {
	mid := len(data) / 2
	return join(start(r), packet(fileBlock, data[:mid]), packet(fileBlock, data[mid:]), packet(end, nil))
}

func TestInspectAndSelection(t *testing.T) {
	data := workbook(t)
	r := config("inspect")
	result := execute(t, r.Op, uploaded(r, data), "")
	if result.bytes != int64(len(data)) || len(result.sheets) != 2 || result.sheets[0].Name != "数据" ||
		result.sheets[1].Index != 1 || !result.sheets[1].Visible {
		t.Fatalf("工作簿信息不符 %+v", result.sheets)
	}
	r = config("read")
	zero := 0
	r.Sheets = []selection{{Name: "说明"}, {Index: &zero}}
	r.Batch.Bytes = 512
	// 第一张表一个批次，第二张表三批，超目标行单独一批。
	resp := execute(t, r.Op, join(uploaded(r, data), bytes.Repeat(packet(ack, nil), 4)), "")
	if len(resp.rows) != 4 {
		t.Fatal("按字节切批错误")
	}
	for i, p := range resp.rows {
		index := p.number()
		name, ok := p.text()
		if !ok || i == 0 && (index != 1 || name != "说明") || i > 0 && (index != 0 || name != "数据") ||
			p.number() != i+1 || p.number() != []int{2, 2, 1, 1}[i] {
			t.Fatalf("第 %d 批工作表、批序号或行数不符", i+1)
		}
	}
	r.Sheets = []selection{{Name: "不存在"}}
	execute(t, r.Op, uploaded(r, data), invalidFile.Code)
	r.Sheets = nil
	execute(t, r.Op, join(uploaded(r, data), packet(end, nil)), protocolError.Code)
	r.Limits.Sheets = 1
	execute(t, r.Op, uploaded(r, data), exceeded.Code)
	r.Limits.Sheets = 2
	r.Limits.Unzip = 100
	execute(t, r.Op, uploaded(r, data), exceeded.Code)
}

// 精确控制工作表中的物理行、空行和公式缓存，而不依赖 Excelize 自动补行。
func sparse(t *testing.T, sheetXML string) []byte {
	t.Helper()
	book := excelize.NewFile()
	style, err := book.NewStyle(&excelize.Style{NumFmt: 2})
	check(t, err)
	if style != 1 {
		t.Fatal("测试样式编号已变")
	}
	_, err = book.NewSheet("说明")
	check(t, err)
	check(t, book.SetSheetVisible("说明", false))
	base, err := book.WriteToBuffer()
	check(t, err)
	check(t, book.Close())
	z, err := zip.NewReader(bytes.NewReader(base.Bytes()), int64(base.Len()))
	check(t, err)
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, f := range z.File {
		dest, err := w.Create(f.Name)
		check(t, err)
		if f.Name == "xl/worksheets/sheet1.xml" {
			_, err = io.WriteString(dest, `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:D10"/><sheetData>`+sheetXML+`</sheetData></worksheet>`)
			check(t, err)
			continue
		}
		src, err := f.Open()
		check(t, err)
		_, err = io.Copy(dest, src)
		check(t, err)
		check(t, src.Close())
	}
	check(t, w.Close())
	return buf.Bytes()
}

func TestPhysicalLinesAndFormulaCache(t *testing.T) {
	for _, initial := range []string{"", `<row r="1"/>`} {
		data := sparse(t, initial+`<row r="3"/><row r="4"/><row r="10"><c r="B10" s="1"><f>1+1</f><v>7</v></c></row><row r="11"/>`)
		r := config("inspect")
		metadata := execute(t, r.Op, uploaded(r, data), "")
		if metadata.sheets[0].Dimension != "A1:D10" || metadata.sheets[1].Visible {
			t.Fatal("声明范围或隐藏状态错误")
		}
		r = config("read")
		for mode, expected := range map[string]string{"raw": "7", "display": "7.00"} {
			r.Values = mode
			result := execute(t, r.Op, join(uploaded(r, data), bytes.Repeat(packet(ack, nil), 4)), "")
			line := 0
			for i, p := range result.rows {
				p.number()
				p.text()
				if p.number() != i+1 {
					t.Fatal("批序号错误")
				}
				for range p.number() {
					line++
					if p.number() != line {
						t.Fatal("物理行号错误")
					}
					n := p.number()
					if line != 10 {
						if n != 0 {
							t.Fatal("空行被填充")
						}
						continue
					}
					a, okA := p.text()
					b, okB := p.text()
					if n != 2 || !okA || a != "" || !okB || b != expected {
						t.Fatalf("未读取公式缓存 %q %q", a, b)
					}
				}
			}
			if line != 11 {
				t.Fatal("尾部空行丢失")
			}
		}
		r.Limits.Rows = 9
		execute(t, r.Op, join(uploaded(r, data), bytes.Repeat(packet(ack, nil), 3)), exceeded.Code)
		r.Limits.Rows = 11
		r.Limits.Columns = 1
		execute(t, r.Op, join(uploaded(r, data), bytes.Repeat(packet(ack, nil), 3)), exceeded.Code)
	}
	data := sparse(t, `<row r="1048577"/>`)
	execute(t, "read", uploaded(config("read"), data), exceeded.Code)
}

func TestAdaptiveCredit(t *testing.T) {
	data := sparse(t, `<row r="1"/><row r="10"><c r="A10"><v>1</v></c></row>`)
	r := config("read")
	r.Batch.Rows = 4
	credit := packet(ack, order.AppendUint32(nil, 8))
	execute(t, r.Op, join(uploaded(r, data), credit), protocolError.Code)
	r.Batch.Adaptive = true
	execute(t, r.Op, join(uploaded(r, data), packet(ack, order.AppendUint32(nil, uint32(r.Batch.Bytes+1)))), protocolError.Code)
	result := execute(t, r.Op, join(uploaded(r, data), credit, bytes.Repeat(packet(ack, nil), 6)), "")
	if len(result.rows) != 7 {
		t.Fatal("消费方下调目标后未缩小后续批次")
	}
}

func TestLargeSheetUsesTemporaryFile(t *testing.T) {
	dir := t.TempDir()
	s := session{request: config("write"), dir: dir}
	s.Limits.Rows = 600
	book := excelize.NewFile(excelize.Options{TmpDir: dir})
	w := workbookWriter{session: &s, book: book}
	check(t, w.styles())
	sw, err := w.start(header("数据", "列")[5:])
	check(t, err)
	row := []string{strings.Repeat("a", 32767)}
	for range 512 {
		check(t, sw.add(row, w.dataStyle, 20))
	}
	check(t, sw.stream.Flush())
	files, err := os.ReadDir(dir)
	check(t, err)
	if !sw.spilled || len(files) != 1 {
		t.Fatal("大工作表未落盘")
	}
	check(t, book.Close())
	files, err = os.ReadDir(dir)
	check(t, err)
	if len(files) != 0 {
		t.Fatal("关闭工作簿后仍有临时文件")
	}
}
