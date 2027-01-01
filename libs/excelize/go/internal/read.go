package internal

import (
	"archive/zip"
	"io"
	"os"
	"slices"
	"strings"

	"github.com/xuri/excelize/v2"
)

func (s *session) copyInput(file *os.File) error {
	for {
		kind, data, err := s.receive(s.Limits.Frame)
		if err != nil {
			return err
		}
		if kind == end && len(data) == 0 {
			return nil
		}
		if kind != fileBlock || len(data) == 0 {
			return protocolError
		}
		n := int64(len(data))
		if n > min(s.Limits.Input, s.Limits.Temp)-s.bytes {
			return exceeded
		}
		if _, err := file.Write(data); err != nil {
			return ioError
		}
		s.bytes += n
	}
}

// 按 Excelize 实际使用的归档视图预留临时空间。共享字符串还要写一份索引。
func (s *session) reserveInput(file *os.File) ([]string, error) {
	archive, err := zip.NewReader(file, s.bytes)
	if err != nil {
		return nil, err
	}
	unzip, available := s.Limits.Unzip, s.Limits.Temp-s.bytes
	var spilled []string
	for _, z := range archive.File {
		if strings.Contains(z.Name, "\\") || s.metadata != nil && (strings.HasPrefix(z.Name, "/") || strings.Contains("/"+z.Name+"/", "/../")) {
			return nil, invalidFile
		}
		if z.UncompressedSize64 > uint64(unzip) {
			return nil, exceeded
		}
		size := int64(z.UncompressedSize64)
		unzip -= size
		if size <= excelize.StreamChunkSize {
			continue
		}
		switch {
		case strings.EqualFold(z.Name, "xl/sharedStrings.xml"):
			available -= 2 * size
			spilled = append(spilled, "xl/sharedStrings.xml")
		case strings.HasPrefix(strings.ToLower(z.Name), "xl/worksheets/sheet"):
			available -= size
			spilled = append(spilled, z.Name)
		}
		if available < 0 {
			return nil, exceeded
		}
	}
	return spilled, nil
}

func closeResource(c io.Closer, result *error) {
	if err := c.Close(); err != nil && *result == nil {
		*result = ioError
	}
}

func (s *session) read() (result error) {
	input, err := os.CreateTemp(s.dir, "input-*.xlsx")
	if err != nil {
		return ioError
	}
	defer func() {
		if err := os.Remove(input.Name()); err != nil && result == nil {
			result = ioError
		}
	}()
	defer closeResource(input, &result)
	if err := s.copyInput(input); err != nil {
		return err
	}
	if err := s.preflight(input); err != nil {
		return err
	}
	if s.metadata != nil {
		if err := s.checkSharedStrings(); err != nil {
			return err
		}
	}
	spilled, err := s.reserveInput(input)
	if err != nil {
		return err
	}
	book, err := excelize.OpenFile(input.Name(), excelize.Options{
		TmpDir: s.dir, UnzipSizeLimit: s.Limits.Unzip,
		UnzipXMLSizeLimit: min(excelize.StreamChunkSize, s.Limits.Unzip),
	})
	if book != nil {
		defer closeResource(book, &result)
	}
	if err != nil {
		return err
	}
	// Excelize 可能在创建临时文件失败后改为驻留内存。拒绝这种输入。
	for _, key := range spilled {
		if _, loaded := book.Pkg.Load(key); loaded {
			return ioError
		}
	}
	names := book.GetSheetList()
	if len(names) == 0 {
		return invalidFile
	}
	if len(names) > s.Limits.Sheets {
		return exceeded
	}
	for i, name := range names {
		if name == "" || slices.ContainsFunc(names[:i], func(other string) bool {
			return strings.EqualFold(name, other)
		}) {
			return invalidFile
		}
	}
	if s.Op == "structured" {
		return s.structured(book, names)
	}
	if s.Op == "inspect" {
		return s.inspect(book, names)
	}
	indices := make([]int, 0, len(s.Sheets))
	if s.Sheets == nil {
		indices = append(indices, 0)
	}
	for _, selected := range s.Sheets {
		var index int
		if selected.Index != nil {
			index = *selected.Index
		} else {
			index = slices.Index(names, selected.Name)
		}
		if index < 0 || index >= len(names) || slices.Contains(indices, index) {
			return invalidFile
		}
		indices = append(indices, index)
	}
	s.target = s.Batch.Bytes
	for _, i := range indices {
		if err := s.readSheet(book, i, names[i]); err != nil {
			return err
		}
	}
	return nil
}

type sheetInfo struct {
	Name      string `json:"name"`
	Index     int    `json:"index"`
	Visible   bool   `json:"visible"`
	Dimension string `json:"dimension"`
}

func (s *session) inspect(book *excelize.File, names []string) error {
	list := make([]sheetInfo, 0, len(names))
	for i, name := range names {
		visible, err := book.GetSheetVisible(name)
		if err != nil {
			return err
		}
		dimension, err := book.GetSheetDimension(name)
		if err != nil {
			return err
		}
		// 范围仅供展示。合法坐标即使带绝对引用也远短于此上限。
		if len(dimension) > 64 {
			return invalidFile
		}
		list = append(list, sheetInfo{name, i, visible, dimension})
	}
	return s.jsonFrame(info, map[string][]sheetInfo{"sheets": list}, s.Limits.Frame)
}

func appendText(b []byte, value string) []byte {
	return append(order.AppendUint32(b, uint32(len(value))), value...)
}

func (s *session) readSheet(book *excelize.File, index int, name string) (result error) {
	iter, err := book.Rows(name)
	if iter != nil {
		defer closeResource(iter, &result)
	}
	if err != nil {
		return err
	}
	buffer := appendText(order.AppendUint32(nil, uint32(index)), name)
	base := len(buffer)
	buffer = append(buffer, make([]byte, 8)...)
	header := len(buffer)
	count, line := 0, 0
	flush := func() error {
		if count == 0 {
			return nil
		}
		s.sequence++
		order.PutUint32(buffer[base:], uint32(s.sequence))
		order.PutUint32(buffer[base+4:], uint32(count))
		if err := s.send(rows, buffer, s.Limits.Frame); err != nil {
			return err
		}
		kind, budget, err := s.receive(5)
		if err != nil || kind != ack {
			return protocolError
		}

		if len(budget) > 0 {
			if !s.Batch.Adaptive || len(budget) != 4 {
				return protocolError
			}
			s.target = int(order.Uint32(budget))
			if s.target == 0 || s.target > s.Batch.Bytes {
				return protocolError
			}
		}
		buffer = buffer[:header]
		count = 0
		return nil
	}
	for iter.Next() {
		// v2.11.1 会为缺失的 XML 行返回空位置，必须在过滤之前递增。
		line++
		if line > s.Limits.Rows {
			return exceeded.at(index, line, 0)
		}
		fields, err := iter.Columns(excelize.Options{RawCellValue: s.Values == "raw"})
		if err != nil {
			return classify(err).at(index, line, 0)
		}
		if len(fields) > s.Limits.Columns || int64(len(fields)) > s.Limits.Cells-s.cells {
			return exceeded.at(index, line, len(fields))
		}
		s.cells += int64(len(fields))
		size := 8 + 4*len(fields)
		for j, field := range fields {
			if _, err := textSize(field); err != nil {
				return err.at(index, line, j+1)
			}
			size += len(field)
		}
		if size+header+1 > s.Limits.Frame {
			return exceeded.at(index, line, 0)
		}
		if len(buffer)-header+size > s.target || len(buffer)+size+1 > s.Limits.Frame {
			if err := flush(); err != nil {
				return err
			}
		}
		buffer = order.AppendUint32(buffer, uint32(line))
		buffer = order.AppendUint32(buffer, uint32(len(fields)))
		for _, field := range fields {
			buffer = appendText(buffer, field)
		}
		count++
		if count == s.Batch.Rows || len(buffer)-header >= s.target {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	if err := iter.Error(); err != nil {
		return classify(err).at(index, line+1, 0)
	}
	return flush()
}
