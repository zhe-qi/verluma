package internal

import (
	"encoding/xml"
	"io"
	"math"
	"net/url"
	"path"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// 只传固定原因和数字位置，部件路径、关系目标和单元格原文不得出进程。
func reject(reason string) *failure {
	code := invalidFile.Code
	switch reason {
	case "ZIP_ENTRIES", "PART_SIZE", "UNZIP_SIZE", "SHEETS", "WORKBOOK_CELLS", "COLUMNS", "ROWS", "CELLS":
		code = exceeded.Code
	}
	return &failure{Code: code, Reason: reason}
}

type workbookBudget struct {
	limits
	metadata                *workbookMetadata
	lower                   cases.Caser
	parts, targets          map[string]bool
	declared                int
	cells, strings, highest int64
}

// 所有读取入口都要在打开工作簿前检查全部部件，包括未选中和隐藏的表。
func (s *session) preflight(input io.ReaderAt) error {
	w := workbookBudget{
		limits: s.Limits, lower: cases.Lower(language.Und),
		parts: make(map[string]bool), targets: make(map[string]bool), highest: -1,
	}
	if s.Op == "structured" {
		s.metadata = &workbookMetadata{targets: make(map[string]string), sheets: make(map[string]*sheetMetadata)}
		w.metadata = s.metadata
	}
	if err := checkArchive(input, s.bytes, s.Limits.Unzip, w.inspect); err != nil {
		return err
	}
	if w.highest >= w.strings {
		return reject("XML_INVALID")
	}
	for target := range w.targets {
		if !w.parts[target] {
			return reject("WORKSHEET_TARGET")
		}
	}
	return nil
}

func (w *workbookBudget) inspect(part string, data *zipContent) error {
	p := partBudget{book: w, part: part, key: w.lower.String(part)}
	if w.metadata != nil {
		if err := w.metadata.part(p.key, data); err != nil {
			return err
		}
	}
	reader, err := data.xmlReader()
	if err != nil || reader == nil {
		return err
	}
	return strictXML(reader, p.visit)
}

type partBudget struct {
	book                           *workbookBudget
	part, key, root                string
	depth                          int
	row, column, maxRow, maxColumn int
	billed                         int64
	metadata                       *sheetMetadata
	shared, value                  bool
	digits                         int
	index                          int64
}

func (p *partBudget) visit(token xml.Token) error {
	switch t := token.(type) {
	case xml.StartElement:
		p.depth++
		if err := p.open(t); err != nil {
			return err
		}
		if p.book.metadata != nil {
			return p.collect(t)
		}
	case xml.CharData:
		if m := p.book.metadata; m != nil && p.key == "xl/sharedstrings.xml" && p.depth >= 2 && len(m.sharedBytes) > 0 {
			m.sharedBytes[len(m.sharedBytes)-1] += len(t)
		}
		if p.value {
			if len(t) > 10-p.digits {
				return reject("XML_INVALID")
			}
			for _, b := range t {
				if b < '0' || b > '9' {
					return reject("XML_INVALID")
				}
				p.index = p.index*10 + int64(b-'0')
			}
			p.digits += len(t)
		}
	case xml.EndElement:
		p.depth--
		if p.shared {
			switch t.Name.Local {
			case "v":
				p.value = false
			case "c":
				if p.digits <= 0 {
					return reject("XML_INVALID")
				}
				if p.metadata != nil {
					row := &p.metadata.rows[len(p.metadata.rows)-1]
					row.Cells[len(row.Cells)-1].shared = int(p.index)
				}
				p.book.highest = max(p.book.highest, p.index)
				p.shared = false
			}
		}
	}
	return nil
}

func (p *partBudget) open(t xml.StartElement) error {
	if p.value {
		return reject("XML_INVALID")
	}
	w, name := p.book, t.Name.Local
	if p.depth == 1 {
		p.root = name
		if p.key == "xl/sharedstrings.xml" && name != "sst" {
			return reject("XML_INVALID")
		}
		if name == "worksheet" {
			w.parts[p.key] = true
			if len(w.parts) > w.Sheets {
				return reject("SHEETS")
			}
		}
		return nil
	}
	switch p.root {
	case "sst":
		// count 和 uniqueCount 都不可采信，只计直接子元素。
		if p.key == "xl/sharedstrings.xml" && p.depth == 2 && name == "si" {
			w.strings++
			if w.metadata != nil {
				w.metadata.sharedBytes = append(w.metadata.sharedBytes, 0)
			}
		}
	case "workbook":
		if name == "sheet" {
			w.declared++
			if w.declared > w.Sheets {
				return reject("SHEETS")
			}
		}
	case "Relationships":
		if name == "Relationship" {
			return p.relationship(t.Attr)
		}
	case "worksheet":
		switch name {
		case "v":
			if p.shared {
				if p.digits != -1 {
					return reject("XML_INVALID")
				}
				p.value, p.digits = true, 0
			}
		case "row", "c", "dimension":
			return p.position(name, t.Attr)
		}
	}
	return nil
}

func (p *partBudget) relationship(attrs []xml.Attr) error {
	fields := make(map[string]string)
	for _, a := range attrs {
		if a.Name.Space == xmlnsURI || a.Name.Local == "xmlns" && a.Name.Space == "" {
			continue
		}
		if _, found := fields[a.Name.Local]; found {
			return reject("XML_INVALID")
		}
		fields[a.Name.Local] = a.Value
	}
	if p.book.metadata != nil && p.key == "xl/_rels/workbook.xml.rels" {
		id := fields["Id"]
		if _, seen := p.book.metadata.targets[id]; id == "" || seen {
			return invalidFile
		}
		p.book.metadata.targets[id] = ""
	}
	if p.book.metadata != nil && fields["TargetMode"] == "External" && !strings.HasSuffix(fields["Type"], "/hyperlink") {
		return invalidFile
	}
	if !strings.HasSuffix(fields["Type"], "/worksheet") {
		return nil
	}
	dir := path.Dir(p.part)
	target, err := url.PathUnescape(fields["Target"])
	if err != nil || !utf8.ValidString(target) {
		return reject("ZIP_OR_XML")
	}
	if target == "" || fields["TargetMode"] == "External" || path.Base(dir) != "_rels" {
		return reject("XML_INVALID")
	}
	trailingSlash := strings.HasSuffix(target, "/")
	if path.IsAbs(target) {
		target = strings.TrimPrefix(path.Clean(target), "/")
	} else {
		target = path.Join(path.Dir(dir), target)
	}
	if trailingSlash && target != "" {
		target += "/"
	}
	w := p.book
	if w.metadata != nil && p.key == "xl/_rels/workbook.xml.rels" {
		if strings.ContainsAny(fields["Target"], "%\\") {
			return invalidFile
		}
		w.metadata.targets[fields["Id"]] = w.lower.String(target)
	}
	w.targets[w.lower.String(target)] = true
	if len(w.targets) > w.Sheets {
		return reject("SHEETS")
	}
	return nil
}

// 过长的坐标饱和到协议可表达的最大位置，避免整数回绕成有效行列。
func rowNumber(s string) int {
	if len(s) == 0 || s[0] == '0' {
		return 0
	}
	n := 0
	for i := range len(s) {
		if s[i] < '0' || s[i] > '9' {
			return 0
		}
		n = min(math.MaxUint32, n*10+int(s[i]-'0'))
	}
	return n
}

func (p *partBudget) reference(s string) (int, int, error) {
	i, col := 0, 0
	for i < len(s) {
		letter := s[i] | 0x20
		if letter < 'a' || letter > 'z' {
			break
		}
		col = min(math.MaxUint32, col*26+int(letter-'a')+1)
		i++
	}
	row := rowNumber(s[i:])
	if col == 0 || row == 0 {
		return 0, 0, reject("XML_INVALID")
	}
	p.maxRow, p.maxColumn = max(p.maxRow, row), max(p.maxColumn, col)
	return col, row, nil
}

func (p *partBudget) position(name string, attrs []xml.Attr) error {
	key := "r"
	if name == "dimension" {
		key = "ref"
	}
	var ref, typ string
	var found, typed bool
	for _, a := range attrs {
		// Excelize 按本地名读取，不允许同名属性或 xmlns:r 等声明混淆坐标。
		if a.Name.Local == key {
			if found || a.Name.Space == xmlnsURI {
				return reject("XML_INVALID")
			}
			ref, found = a.Value, true
		}
		if name == "c" && a.Name.Local == "t" {
			if typed || a.Name.Space == xmlnsURI {
				return reject("XML_INVALID")
			}
			typ, typed = a.Value, true
		}
	}
	switch name {
	case "row":
		next := p.row + 1
		if found {
			next = rowNumber(ref)
			if next <= p.row {
				return reject("XML_INVALID")
			}
		}
		p.row, p.column = next, 0
		p.maxRow = max(p.maxRow, next)
	case "c":
		if p.shared {
			return reject("XML_INVALID")
		}
		p.shared, p.digits, p.index = typ == "s", -1, 0
		next := p.column + 1
		if found {
			col, row, err := p.reference(ref)
			if err != nil {
				return err
			}
			if row != p.row {
				return reject("ROW_MISMATCH")
			}
			if col <= p.column {
				return reject("COLUMN_ORDER")
			}
			next = col
		}
		p.column = next
		p.maxColumn = max(p.maxColumn, next)
	case "dimension":
		if found {
			start, end, pair := strings.Cut(ref, ":")
			if _, _, err := p.reference(start); err != nil {
				return err
			}
			if pair {
				if _, _, err := p.reference(end); err != nil {
					return err
				}
			}
		}
	}
	// 严格递增的行列坐标至少等于实际出现次数，隐式位置按前一坐标递增。
	w := p.book
	if p.maxColumn > w.Columns {
		err := reject("COLUMNS")
		err.Column = p.maxColumn
		return err
	}
	if p.maxRow > w.Rows {
		err := reject("ROWS")
		err.Row = p.maxRow
		return err
	}
	if int64(p.maxColumn)*int64(max(0, p.maxRow-1)) > w.Cells {
		return reject("CELLS")
	}
	// 单表数据矩形先单独检查，再将含表头的矩形增量计入整本预算。
	cells := int64(p.maxColumn) * int64(p.maxRow)
	w.cells += cells - p.billed
	p.billed = cells
	if w.cells > w.Cells {
		return reject("WORKBOOK_CELLS")
	}
	return nil
}
