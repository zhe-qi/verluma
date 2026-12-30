package internal

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
)

// 期望值对照 API 原有的 string-width 9.0.0，按自动列宽上限截断。
func TestDisplayWidth(t *testing.T) {
	for text, want := range map[string]int{
		"": 0, "A中Ｂ𠀀𰻞𱁬": 11, "e\u0301\u0308": 1, "\u0301\u200b": 0,
		"\tA\r\nB": 2, "각": 2, "ｶﾞ": 2, "A‍B": 2, "क्‍ष": 1, "क्ष": 2, "👩🏽‍💻": 2, "👨‍👩‍👧‍👦": 2,
		"👩‍❤️‍💋‍👩": 2, "🫱🏻‍🫲🏾": 2, "👁️‍🗨️": 2, "👩🏽‍🦯‍➡️": 2,
		"🏳️‍🌈": 2, "🏳️‍⚧️": 2, "🇨🇳🇯🇵🇿": 6, "🏴\U000e0067\U000e0062\U000e007f": 2,
		"☕︎🏻": 1, "\u115f\u1161": 2, "☕︎": 1, "☕️": 2, "〰︎": 2, "👍︎": 2, "1️⃣": 2, "1⃣": 1, "*️": 2, "A️": 1,
		"☝🏻": 2, "😀🏻": 4, "👋🏻🏻": 4, "🏻": 2, "❤️‍🔥": 2, "❤‍🔥": 2, "\U0001f6d9": 2,
		"\u0600中": 2, "\u0600A": 2, "\u009b31mred\u009b0m": 3, strings.Repeat("中", 24): 46,
	} {
		if got := displayWidth(text); got != want {
			t.Errorf("%q 宽度为 %d，期望 %d", text, got, want)
		}
	}
}

func sampleRecord(index int, name string, seq, line int, fields ...string) []byte {
	b := record(index, name, seq, line, fields...)
	b[4] = sample
	return b
}

func TestSampleWidths(t *testing.T) {
	r := config("write")
	r.Limits.Rows, r.Limits.Cells = 4, 14
	first := []string{strings.Repeat("👩🏽‍💻", 6), "a", strings.Repeat("中", 30)}
	second := []string{"a", strings.Repeat("中", 25), "b"}
	result := execute(t, r.Op, join(start(r),
		packet(sheet, []byte(`{"name":"数据","sampleRows":2,"columns":[{"header":"文字"},{"header":"上限"},{"header":"指定","width":7.5}]}`)),
		sampleRecord(0, "数据", 1, 2, first...), sampleRecord(0, "数据", 2, 3, second...),
		record(0, "数据", 3, 2, first...), record(0, "数据", 4, 3, second...),
		record(0, "数据", 5, 4, strings.Repeat("A", 50), "", ""), packet(sheetEnd, nil),
		packet(sheet, []byte(`{"name":"空表","columns":[{"header":"只根据表头估宽"},{"header":""}]}`)),
		packet(sheetEnd, nil), packet(end, nil)), "")
	if len(result.kinds) < 10 || !slices.Equal(result.kinds[:10], []byte{ready, ack, ack, ack, ack, ack, ack, ack, ack, ack}) {
		t.Fatalf("采样帧应逐批确认 %v", result.kinds)
	}
	book, err := excelize.OpenReader(bytes.NewReader(result.data))
	check(t, err)
	defer func() { check(t, book.Close()) }()
	for name, widths := range map[string][]float64{"数据": {14, 48, 7.5}, "空表": {16, 12}} {
		for i, want := range widths {
			col, err := excelize.ColumnNumberToName(i + 1)
			check(t, err)
			got, err := book.GetColWidth(name, col)
			check(t, err)
			if got != want {
				t.Errorf("%s %s 列宽 %v，期望 %v", name, col, got, want)
			}
		}
	}
	data, err := book.GetRows("数据")
	check(t, err)
	if len(data) != 4 || !slices.Equal(data[1], first) || !slices.Equal(data[2], second) {
		t.Fatal("样本不应作为正式行写入")
	}
}

func TestMalformedSamples(t *testing.T) {
	r := config("write")
	head := func(n string) []byte {
		return packet(sheet, []byte(`{"name":"表","columns":[{"header":"列"}],"sampleRows":`+n+`}`))
	}
	one := sampleRecord(0, "表", 1, 2, "值")
	two := sampleRecord(0, "表", 2, 3, "值")
	finish := packet(sheetEnd, nil)
	for name, data := range map[string][]byte{
		"负数": head("-1"), "超限": head("101"), "小数": head("1.5"), "空值": head("null"),
		"显式零宽": packet(sheet, []byte(`{"name":"表","columns":[{"header":"列","width":0}]}`)),
		"显式空宽": packet(sheet, []byte(`{"name":"表","columns":[{"header":"列","width":null}]}`)),
		"未声明":  join(head("0"), one), "缺少样本": join(head("2"), one, finish),
		"多余样本": join(head("1"), one, two), "过早写入": join(head("2"), one, record(0, "表", 2, 2, "值")),
		"没有重置行号": join(head("1"), one, record(0, "表", 2, 3, "值")),
		"重置序号":   join(head("1"), one, record(0, "表", 1, 2, "值")),
		"样本跳行":   join(head("1"), sampleRecord(0, "表", 1, 3, "值")),
		"正式行不足":  join(head("1"), one, finish),
		"样本尾随":   join(head("1"), packet(sample, append(one[5:], 0))),
	} {
		t.Run(name, func(t *testing.T) {
			result := execute(t, r.Op, join(start(r), data), protocolError.Code)
			// 仅最后一帧非法，之前每帧都应得到 ACK，非法帧只返回错误。
			n := 0
			for len(data) > 0 {
				n++
				data = data[4+int(order.Uint32(data)):]
			}
			if len(result.kinds) != n+1 {
				t.Fatalf("非法帧确认时机不正确 %v", result.kinds)
			}
		})
	}
	bad := execute(t, r.Op, join(start(r), head("1"), sampleRecord(0, "表", 1, 2, "_xD800_")), invalidFile.Code)
	if bad.err.Row != 2 || bad.err.Column != 1 {
		t.Fatalf("样本定位错误 %+v", bad.err)
	}
}

func TestSampleBatchLimit(t *testing.T) {
	r := config("write")
	r.Batch.Rows, r.Limits.Rows, r.Limits.Cells = 100, 101, 101
	header := func(n int) []byte {
		return packet(sheet, jsonData(sheetHeader{Name: "表", Columns: json.RawMessage(`[{"header":"列"}]`), SampleRows: sampleCount(n)}))
	}
	batch := func(kind byte, seq uint32) []byte {
		b := appendText(order.AppendUint32(nil, 0), "表")
		b = order.AppendUint32(b, seq)
		b = order.AppendUint32(b, 100)
		for i := range 100 {
			b = order.AppendUint32(b, uint32(i+2))
			b = order.AppendUint32(b, 1)
			b = appendText(b, strings.Repeat("a", i/5))
		}
		return packet(kind, b)
	}
	data := batch(sample, 1)
	result := execute(t, r.Op, join(start(r), header(100), data, batch(rows, 2), packet(sheetEnd, nil), packet(end, nil)), "")
	book, err := excelize.OpenReader(bytes.NewReader(result.data))
	check(t, err)
	defer func() { check(t, book.Close()) }()
	w, err := book.GetColWidth("表", "A")
	check(t, err)
	if w != 21 {
		t.Fatalf("整批估宽结果为 %v", w)
	}
	bad := execute(t, r.Op, join(start(r), header(99), data), protocolError.Code)
	if !slices.Equal(bad.kinds, []byte{ready, ack, failed}) {
		t.Fatalf("超过声明行数的整批样本不得确认 %v", bad.kinds)
	}
	r.Limits.Cells--
	bad = execute(t, r.Op, join(start(r), header(100), data), exceeded.Code)
	if bad.err.Row != 101 {
		t.Fatalf("样本预算定位错误 %+v", bad.err)
	}
}
