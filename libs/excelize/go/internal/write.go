package internal

import (
	"bytes"
	"encoding/json"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"
)

type column struct {
	Header *string `json:"header"`
	Width  float64 `json:"width"`
}

type sheetHeader struct {
	Name    string          `json:"name"`
	Columns json.RawMessage `json:"columns"`
}

// v2.11.1 的 bstrMarshal 遇到代理项的 ASCII 转义字面量会静默丢弃整个片段。
// 在交给 Excelize 之前拒绝，真正的 UTF-8 补充字符仍可原样写入。
var surrogateLiteral = regexp.MustCompile(`_x[Dd][89A-Fa-f][0-9A-Fa-f]{2}_`)

type workbookWriter struct {
	*session
	book        *excelize.File
	headerStyle int
	dataStyle   int
	count       int
	temp        int64
	minXML      int64
}

type sheetWriter struct {
	*workbookWriter
	stream      *excelize.StreamWriter
	name        string
	index       int
	line        int
	width       int
	xmlSize     int64
	minSheetXML int64
	priorFiles  int
	spilled     bool
}

func (w *workbookWriter) styles() error {
	style := excelize.Style{
		NumFmt: 49, Font: &excelize.Font{Family: "Calibri", Size: 11},
		Alignment: &excelize.Alignment{Vertical: "center"},
	}
	for _, side := range []string{"left", "right", "top", "bottom"} {
		style.Border = append(style.Border, excelize.Border{Type: side, Color: "CBD5E1", Style: 1})
	}
	var err error
	if w.dataStyle, err = w.book.NewStyle(&style); err != nil {
		return ioError
	}
	style.Font.Bold = true
	style.Fill = excelize.Fill{Type: "pattern", Color: []string{"EEF2FF"}, Pattern: 1}
	if w.headerStyle, err = w.book.NewStyle(&style); err != nil {
		return ioError
	}
	return nil
}

// Excelize 会静默截断超过 32767 个 UTF-16 代码单元的文本，XML 编码还会
// 替换非法字符。写入之前逐格拒绝，顺便给临时 XML 预留转义后的空间。
func textSize(text string) (int64, *failure) {
	if !utf8.ValidString(text) {
		return 0, invalidFile
	}
	size := int64(len(text))
	units, lines := 0, 0
	for _, r := range text {
		units += utf16.RuneLen(r)
		switch r {
		case '\n':
			lines++
		case '\r', '\t', '&', '"', '\'', '<', '>':
			size += 5
		case '_':
			// OOXML 会将 _xHHHH_ 形式的文本再次转义。
			size += 6
		default:
			if r < 32 || r == 0xfffe || r == 0xffff {
				return 0, invalidFile
			}
		}
		if units > excelize.TotalCellChars || lines > 253 {
			return 0, exceeded
		}
	}
	return size, nil
}

func (w *workbookWriter) start(data []byte) (*sheetWriter, error) {
	if w.count >= w.Limits.Sheets {
		return nil, exceeded
	}
	var def sheetHeader
	if err := decode(data, &def); err != nil {
		return nil, err
	}
	if _, err := textSize(def.Name); err != nil || def.Name == "" {
		return nil, invalidFile
	}
	if w.count == 0 {
		if err := w.book.SetSheetName("Sheet1", def.Name); err != nil {
			return nil, invalidFile
		}
	} else if index, err := w.book.NewSheet(def.Name); err != nil || index != w.count {
		return nil, invalidFile
	}
	stream, err := w.book.NewStreamWriter(def.Name)
	if err != nil {
		return nil, ioError
	}
	if err = stream.SetPanes(&excelize.Panes{
		Freeze: true, YSplit: 1, TopLeftCell: "A2", ActivePane: "bottomLeft",
	}); err != nil {
		return nil, ioError
	}
	// 临时目录为本次调用独占，先前工作表的文件到工作簿关闭时才删除。
	entries, err := os.ReadDir(w.dir)
	if err != nil {
		return nil, ioError
	}
	sw := &sheetWriter{workbookWriter: w, stream: stream, name: def.Name, index: w.count, priorFiles: len(entries)}
	decoder := json.NewDecoder(bytes.NewReader(def.Columns))
	decoder.DisallowUnknownFields()
	if token, err := decoder.Token(); err != nil || token != json.Delim('[') {
		return nil, protocolError
	}
	var headers []string
	for decoder.More() {
		if len(headers) >= w.Limits.Columns {
			return nil, exceeded.at(sw.index, 1, len(headers)+1)
		}
		var c column
		if decoder.Decode(&c) != nil || c.Header == nil || c.Width <= 0 || c.Width > excelize.MaxColumnWidth {
			return nil, protocolError
		}
		headers = append(headers, *c.Header)
		if err := stream.SetColWidth(len(headers), len(headers), c.Width); err != nil {
			return nil, ioError
		}
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim(']') || len(headers) == 0 {
		return nil, protocolError
	}
	sw.width = len(headers)
	// 预留固定工作表头、列定义和结尾。列宽可能采用小数展开。
	sw.xmlSize = int64(8192 + sw.width*512)
	if err := sw.add(headers, w.headerStyle, 26); err != nil {
		return nil, err
	}
	w.count++
	return sw, nil
}

func (sw *sheetWriter) add(fields []string, style int, height float64) error {
	sw.line++
	sw.cells += int64(len(fields))
	if sw.line > sw.Limits.Rows || sw.cells > sw.Limits.Cells {
		return exceeded.at(sw.index, sw.line, 0)
	}
	values := make([]any, len(fields))
	sw.xmlSize += 80
	for j, field := range fields {
		if strings.Contains(field, "_x") && surrogateLiteral.MatchString(field) {
			return invalidFile.at(sw.index, sw.line, j+1)
		}
		size, err := textSize(field)
		if err != nil {
			return err.at(sw.index, sw.line, j+1)
		}
		sw.xmlSize += size + 96
		sw.minXML += int64(32 + len(field))
		sw.minSheetXML += int64(32 + len(field))
		values[j] = excelize.Cell{StyleID: style, Value: field}
	}
	// 每张表的 StreamWriter 达到阈值后会把所有 XML 写入临时文件直到工作簿关闭。
	if sw.minXML > sw.Limits.Unzip ||
		(sw.xmlSize >= excelize.StreamChunkSize && sw.xmlSize > sw.Limits.Temp-sw.temp) {
		return exceeded.at(sw.index, sw.line, 0)
	}
	if err := sw.stream.SetRow("A"+strconv.Itoa(sw.line), values, excelize.RowOpts{Height: height}); err != nil {
		return ioError
	}
	// v2.11.1 的 Sync 在创建临时文件失败时仍返回 nil。
	// 一旦本表 XML 的下界也达到落盘阈值，就必须能观察到新文件。
	if !sw.spilled && sw.minSheetXML >= excelize.StreamChunkSize {
		entries, err := os.ReadDir(sw.dir)
		if err != nil || len(entries) <= sw.priorFiles {
			return ioError
		}
		sw.spilled = true
	}
	return nil
}

// 所有长度均先与剩余帧比对，不能按对端声明的计数直接分配。
type cursor []byte

func (b *cursor) number() int {
	if len(*b) < 4 {
		return -1
	}
	n := int(order.Uint32(*b))
	*b = (*b)[4:]
	return n
}

func (b *cursor) text() (string, bool) {
	n := b.number()
	if n < 0 || n > len(*b) || !utf8.Valid((*b)[:n]) {
		return "", false
	}
	v := string((*b)[:n])
	*b = (*b)[n:]
	return v, true
}

func (sw *sheetWriter) batch(data cursor) error {
	if data.number() != sw.index {
		return protocolError
	}
	name, ok := data.text()
	sw.sequence++
	if !ok || name != sw.name || data.number() != sw.sequence {
		return protocolError
	}
	count := data.number()
	if count < 1 || count > sw.Batch.Rows || count > 1 && len(data) > sw.Batch.Bytes {
		return protocolError
	}
	fields := make([]string, sw.width)
	for range count {
		if data.number() != sw.line+1 || data.number() != sw.width {
			return protocolError
		}
		for j := range fields {
			if fields[j], ok = data.text(); !ok {
				return protocolError
			}
		}
		if err := sw.add(fields, sw.dataStyle, 20); err != nil {
			return err
		}
	}
	if len(data) != 0 {
		return protocolError
	}
	return nil
}

func (s *session) write() (result error) {
	book := excelize.NewFile(excelize.Options{TmpDir: s.dir})
	defer closeResource(book, &result)
	w := workbookWriter{session: s, book: book}
	if err := w.styles(); err != nil {
		return err
	}
	var current *sheetWriter
	for {
		kind, data, err := s.receive(s.Limits.Frame)
		if err != nil {
			return err
		}
		switch {
		case kind == sheet && current == nil:
			current, err = w.start(data)
		case kind == rows && current != nil:
			err = current.batch(data)
		case kind == sheetEnd && current != nil && len(data) == 0:
			if err := current.stream.Flush(); err != nil {
				return ioError
			}
			if current.xmlSize >= excelize.StreamChunkSize {
				w.temp += current.xmlSize
			}
			current = nil
		case kind == end && current == nil && w.count > 0 && len(data) == 0:
			return s.writeArchive(book)
		default:
			return protocolError
		}
		if err != nil {
			return err
		}
		if err := s.send(ack, nil, s.Limits.Frame); err != nil {
			return err
		}
	}
}
