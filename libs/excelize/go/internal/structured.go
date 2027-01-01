package internal

import (
	"encoding/json"

	"github.com/xuri/excelize/v2"
)

type structuredInfo struct {
	Index          int      `json:"index"`
	Name           string   `json:"name"`
	SheetCount     int      `json:"sheetCount"`
	Date1904       bool     `json:"date1904"`
	Visible        bool     `json:"visible"`
	ReviewRequired bool     `json:"reviewRequired"`
	Width          int      `json:"width"`
	RowCount       int      `json:"rowCount"`
	Merges         [][4]int `json:"merges"`
}

// 在 Excelize 展开一行之前限制共享字符串的重复引用。仅限制输出帧阻止不了行内内存放大。
func (s *session) checkSharedStrings() error {
	m := s.metadata
	var total int64
	for _, sheet := range m.sheets {
		for _, row := range sheet.rows {
			size := 0
			for _, cell := range row.Cells {
				if cell.Type == "s" {
					if cell.shared >= len(m.sharedBytes) {
						return invalidFile
					}
					size += m.sharedBytes[cell.shared]
				}
			}
			total += int64(size)
			if size > s.Limits.Frame || total > s.Limits.Output {
				return exceeded
			}
		}
	}
	return nil
}

type numberFormat struct {
	id   int
	code string
}

// 不调用格式化器。自定义格式保留原始代码，内置格式按编号交给调用方识别。
func formats(book *excelize.File) ([]numberFormat, error) {
	styles := book.Styles
	if styles == nil || styles.CellXfs == nil {
		return []numberFormat{{}}, nil
	}
	custom := make(map[int]string)
	if styles.NumFmts != nil {
		for _, f := range styles.NumFmts.NumFmt {
			if f == nil || f.NumFmtID < 0 || f.FormatCode == "" || len(f.FormatCode) > 1024 || f.FormatCode16 != "" {
				return nil, invalidFile
			}
			if _, found := custom[f.NumFmtID]; found {
				return nil, invalidFile
			}
			custom[f.NumFmtID] = f.FormatCode
		}
	}
	var formats []numberFormat
	for _, xf := range styles.CellXfs.Xf {
		id := 0
		if xf.NumFmtID != nil {
			id = *xf.NumFmtID
		}
		if id < 0 || id > 65535 || id >= 164 && custom[id] == "" {
			return nil, invalidFile
		}
		formats = append(formats, numberFormat{id, custom[id]})
	}
	return formats, nil
}

func (s *session) structured(book *excelize.File, names []string) error {
	props, err := book.GetWorkbookProps()
	if err != nil {
		return err
	}
	styles, err := formats(book)
	if err != nil {
		return err
	}
	m := s.metadata
	seen := make(map[string]bool)
	for i, name := range names {
		target := m.targets[book.WorkBook.Sheets.Sheet[i].ID]
		data := m.sheets[target]
		if data == nil || seen[target] {
			return invalidFile
		}
		seen[target] = true
		visible, err := book.GetSheetVisible(name)
		if err != nil {
			return err
		}
		descriptor := structuredInfo{Index: i, Name: name, SheetCount: len(names), Date1904: props.Date1904 != nil && *props.Date1904,
			Visible: visible && !data.zeroHeight, ReviewRequired: m.review, Width: data.width, Merges: data.merges}
		if descriptor.Visible {
			descriptor.RowCount = len(data.rows)
		}
		if err := s.jsonFrame(info, descriptor, s.Limits.Frame); err != nil {
			return err
		}
		if descriptor.Visible {
			if err := s.structuredSheet(book, name, data, styles); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *session) structuredSheet(book *excelize.File, name string, data *sheetMetadata, styles []numberFormat) (result error) {
	iter, err := book.Rows(name)
	if iter != nil {
		defer closeResource(iter, &result)
	}
	if err != nil {
		return err
	}
	// 每批开头为全局批序号，后面是 JSON 行数组。逐行编码后按实际字节截批。
	buffer := make([]byte, 5)
	buffer[4] = '['
	count := 0
	flush := func() error {
		if count == 0 {
			return nil
		}
		s.sequence++
		order.PutUint32(buffer, uint32(s.sequence))
		if err := s.send(rows, append(buffer, ']'), s.Limits.Frame); err != nil {
			return err
		}
		kind, _, err := s.receive(1)
		if err != nil || kind != ack {
			return protocolError
		}
		buffer = buffer[:5]
		count = 0
		return nil
	}
	line, next := 0, 0
	for iter.Next() {
		line++
		values, err := iter.Columns(excelize.Options{RawCellValue: true})
		if err != nil {
			return err
		}
		if next >= len(data.rows) || line != data.rows[next].Line {
			if len(values) > 0 {
				return invalidFile
			}
			continue
		}
		row := data.rows[next]
		next++
		size := 0
		for i := range row.Cells {
			cell := &row.Cells[i]
			if cell.style >= len(styles) {
				return invalidFile
			}
			style := styles[cell.style]
			cell.FormatID, cell.Format = style.id, style.code
			key := [2]int{line, cell.Column}
			cell.Formula = cell.Formula || data.formulas[key]
			cell.Visible = cell.Visible && !data.covered[key]
			// 不转发公式内容、缓存、错误文本及隐藏行列或合并从属格里的值。
			if row.Visible && cell.Visible && !cell.Formula && cell.Type != "e" && cell.Column <= len(values) {
				cell.Value = values[cell.Column-1]
				if _, err := textSize(cell.Value); err != nil {
					return err
				}
			}
			size += len(cell.Value) + len(cell.Format)
			if size > s.Limits.Frame {
				return exceeded
			}
		}
		encoded, err := json.Marshal(row)
		data.rows[next-1].Cells = nil
		if err != nil {
			return invalidFile
		}
		if len(encoded)+7 > s.Limits.Frame {
			return exceeded
		}
		if count > 0 && (len(buffer)-5+1+len(encoded) > s.Batch.Bytes || len(buffer)+3+len(encoded) > s.Limits.Frame) {
			if err := flush(); err != nil {
				return err
			}
		}
		if count > 0 {
			buffer = append(buffer, ',')
		}
		buffer = append(buffer, encoded...)
		count++
		if count == s.Batch.Rows || len(buffer)-5 >= s.Batch.Bytes {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	if err := iter.Error(); err != nil {
		return err
	}
	if next != len(data.rows) {
		return invalidFile
	}
	return flush()
}
