package internal

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
)

func config(op string) request {
	var r request
	r.Version, r.Op = protocolVersion, op
	r.Limits = limits{
		Input: 4 << 20, Output: 4 << 20, Unzip: 32 << 20, Temp: 40 << 20, Rows: 100,
		Columns: 16, Cells: 1000, Frame: 256 << 10, Sheets: 4,
	}
	r.Batch.Rows, r.Batch.Bytes = 3, 256<<10
	return r
}

func jsonData(v any) []byte {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return data
}

func packet(kind byte, data []byte) []byte {
	b := order.AppendUint32(nil, uint32(len(data)+1))
	return append(append(b, kind), data...)
}

func join(parts ...[]byte) []byte { return bytes.Join(parts, nil) }

func start(r request) []byte { return packet(hello, jsonData(r)) }

func header(name string, values ...string) []byte {
	var columns []column
	for _, value := range values {
		columns = append(columns, column{Header: &value, Width: 16})
	}
	return packet(sheet, jsonData(sheetHeader{Name: name, Columns: jsonData(columns)}))
}

func record(index int, name string, sequence, line int, fields ...string) []byte {
	b := appendText(order.AppendUint32(nil, uint32(index)), name)
	for _, value := range []int{sequence, 1, line, len(fields)} {
		b = order.AppendUint32(b, uint32(value))
	}
	for _, field := range fields {
		b = appendText(b, field)
	}
	return packet(rows, b)
}

type response struct {
	kinds  []byte
	data   []byte
	rows   []cursor
	sheets []sheetInfo
	err    failure
	bytes  int64
}

func execute(t *testing.T, op string, data []byte, expected string) response {
	t.Helper()
	dir := t.TempDir()
	var out bytes.Buffer
	passed := Run([]string{op, "3"}, iotest.OneByteReader(bytes.NewReader(data)), &out, dir)
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("临时文件没有清理 %v %v", entries, err)
	}
	var result response
	s := &session{in: &out}
	for out.Len() != 0 {
		k, payload, err := s.receive(frameLimit)
		if err != nil {
			t.Fatal(err)
		}
		result.kinds = append(result.kinds, k)
		switch k {
		case fileBlock:
			result.data = append(result.data, payload...)
		case rows:
			result.rows = append(result.rows, cursor(payload))
		case info:
			var value struct{ Sheets []sheetInfo }
			if err := json.Unmarshal(payload, &value); err != nil {
				t.Fatal(err)
			}
			result.sheets = value.Sheets
		case failed:
			if err := decode(payload, &result.err); err != nil {
				t.Fatal(err)
			}
		case done:
			var value struct{ Bytes int64 }
			if err := json.Unmarshal(payload, &value); err != nil {
				t.Fatal(err)
			}
			result.bytes = value.Bytes
		}
	}
	if result.err.Code != expected || passed != (expected == "") {
		t.Fatalf("期望 %q，得到 %+v，帧 %v", expected, result.err, result.kinds)
	}
	if passed && (result.kinds[0] != ready || result.kinds[len(result.kinds)-1] != done || result.bytes <= 0) {
		t.Fatalf("握手或结束帧缺失 %v", result.kinds)
	}
	if !passed && slices.Contains(result.kinds, done) {
		t.Fatal("失败请求不得发送成功终帧")
	}
	return result
}

func TestRejectMalformedRequests(t *testing.T) {
	r := config("write")
	wrong := r
	wrong.Version = 2
	missing := r
	missing.Limits.Unzip = 0
	valid := record(0, "数据", 1, 2, "甲")
	before := join(start(r), header("数据", "列"))
	for name, data := range map[string][]byte{
		"错误版本":    start(wrong),
		"无解压预算":   start(missing),
		"控制帧截断":   start(r)[:10],
		"数据帧截断":   join(before, valid[:len(valid)-1]),
		"声明长度过大":  join(before, []byte{255, 255, 255, 255, rows}),
		"声明长度为零":  join(before, []byte{0, 0, 0, 0, rows}),
		"未知类型":    join(before, packet(97, nil)),
		"非法操作":    start(config("inspect")),
		"表头前写行":   join(start(r), valid),
		"重复表头":    join(before, header("乙", "列")),
		"提前结束":    join(before, packet(end, nil)),
		"批次跳号":    join(before, record(0, "数据", 2, 2, "甲")),
		"工作表标识不符": join(before, record(1, "数据", 1, 2, "甲")),
		"行号跳号":    join(before, record(0, "数据", 1, 3, "甲")),
		"列数不符":    join(before, record(0, "数据", 1, 2, "甲", "乙")),
		"非法编码":    join(before, record(0, "数据", 1, 2, "\xff")),
		"行帧尾随":    join(before, packet(rows, append(valid[5:], 0))),
		"恶意字符串长度": join(before, packet(rows, []byte{0, 0, 0, 0, 255, 255, 255, 255})),
		"控制字段注入":  join(start(r), packet(sheet, []byte(`{"name":"表","file":"a.xlsx"}`))),
	} {
		t.Run(name, func(t *testing.T) { execute(t, "write", data, protocolError.Code) })
	}
	input := join(before, valid, packet(sheetEnd, nil), packet(end, nil))
	if Run([]string{"write", "3"}, bytes.NewReader(join(input, packet(end, nil))), io.Discard, t.TempDir()) {
		t.Fatal("终帧后仍有数据必须以非零状态退出")
	}
	if Run([]string{"write", "2"}, bytes.NewReader(input), io.Discard, t.TempDir()) {
		t.Fatal("命令版本不符")
	}
}

func TestInputLimitsAndIO(t *testing.T) {
	r := config("read")
	payload := []byte("敏感字段绝不回显")
	run := func(r request, want string) {
		execute(t, r.Op, join(start(r), packet(fileBlock, payload), packet(end, nil)), want)
	}
	run(r, invalidFile.Code)
	r.Limits.Temp = 1
	run(r, exceeded.Code)
	r.Limits.Temp = 1024
	r.Limits.Input = 1
	run(r, exceeded.Code)
	r = config("read")
	var out bytes.Buffer
	if Run([]string{"read", "3"}, bytes.NewReader(start(r)), &out, t.TempDir()+"/missing") ||
		!strings.Contains(out.String(), ioError.Code) {
		t.Fatal("无法创建临时文件应返回 IO_ERROR")
	}
}

func TestWriteLimitsAndLocations(t *testing.T) {
	for name, mutate := range map[string]func(*limits){
		"输出":  func(l *limits) { l.Output = 10 },
		"解压":  func(l *limits) { l.Unzip = 256 },
		"行数":  func(l *limits) { l.Rows = 1 },
		"单元格": func(l *limits) { l.Cells = 1 },
	} {
		t.Run(name, func(t *testing.T) {
			r := config("write")
			mutate(&r.Limits)
			execute(t, "write", join(start(r), header("表", "列"), record(0, "表", 1, 2, "a"),
				packet(sheetEnd, nil), packet(end, nil)), exceeded.Code)
		})
	}
	r := config("write")
	for _, text := range []string{strings.Repeat("🙂", 16384), strings.Repeat("\n", 254)} {
		for row, packet := range map[int][]byte{
			1: header("表", text),
			2: join(header("表", "列"), record(0, "表", 1, 2, text)),
		} {
			result := execute(t, "write", join(start(r), packet), exceeded.Code)
			e := result.err
			if e.SheetIndex == nil || *e.SheetIndex != 0 || e.Row != row || e.Column != 1 {
				t.Fatalf("错误定位不正确 %+v", e)
			}
		}
	}
	// 将 XML 估值推至临时文件阈值，必须在调用 SetRow 前拒绝。
	s := session{request: r}
	s.Limits.Temp = 1
	sw := sheetWriter{workbookWriter: &workbookWriter{session: &s}, xmlSize: 16<<20 - 1}
	if err := sw.add([]string{"x"}, 0, 20); err == nil || classify(err).Code != exceeded.Code {
		t.Fatalf("未按临时配额拒绝 %v", err)
	}
}

func TestStructuredProtocol(t *testing.T) {
	r := config("structured")
	var out bytes.Buffer
	if !Run([]string{"check", "3"}, bytes.NewReader(start(config("check"))), &out, t.TempDir()) {
		t.Fatal("检查协议失败")
	}
	in := session{in: &out}
	for _, typ := range []byte{ready, done} {
		kind, _, err := in.receive(controlLimit)
		if err != nil || kind != typ {
			t.Fatal("检查操作必须握手并确认退出")
		}
	}
	input := uploaded(r, workbook(t))
	for _, reply := range [][]byte{nil, packet(ack, []byte{1}), packet(end, nil)} {
		execute(t, r.Op, join(input, reply), protocolError.Code)
	}
}

func TestStructuredPreflight(t *testing.T) {
	r := config("structured")
	r.Limits.Frame, r.Batch.Bytes = controlLimit, controlLimit
	for _, tc := range []struct{ sheet, code string }{
		{`<sheetData><row>` + strings.Repeat(`<c t="s"><v>0</v></c>`, 3) + `</row></sheetData>`, exceeded.Code},
		{`<sheetData><row><c/></row></sheetData><mergeCells><mergeCell ref="A1:A1000"/></mergeCells>`, exceeded.Code},
		{`<sheetData><row hidden="不明确"><c/></row></sheetData>`, invalidFile.Code},
	} {
		file := packageParts(t, "xl/sharedStrings.xml", "<sst><si><t>"+strings.Repeat("x", 30000)+"</t></si></sst>",
			"xl/worksheets/sheet1.xml", "<worksheet>"+tc.sheet+"</worksheet>")
		result := execute(t, r.Op, uploaded(r, file), tc.code)
		if !slices.Equal(result.kinds, []byte{ready, failed}) {
			t.Fatal("结构化预检前不得返回元数据或行")
		}
	}
}
