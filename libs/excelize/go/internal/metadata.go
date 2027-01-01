package internal

import (
	"encoding/xml"
	"math"
	"strconv"
	"strings"

	"github.com/xuri/excelize/v2"
)

// 仅结构化读取在已有 XML 预检中收集稀疏坐标。原值由同一份快照的 Excelize 行迭代器解码。
type workbookMetadata struct {
	targets      map[string]string
	sheets       map[string]*sheetMetadata
	nodes, cells int
	sharedBytes  []int
	review       bool
}

type sheetMetadata struct {
	rows       []structuredRow
	columns    map[int]columnMetadata
	zeroHeight bool
	started    bool
	width      int
	merges     [][4]int
	formulas   map[[2]int]bool
	covered    map[[2]int]bool
}

type columnMetadata struct {
	hidden bool
	style  int
}

type structuredRow struct {
	Line    int              `json:"line"`
	Visible bool             `json:"visible"`
	Cells   []structuredCell `json:"cells"`
	style   int
}

type structuredCell struct {
	Column   int    `json:"column"`
	Visible  bool   `json:"visible"`
	Formula  bool   `json:"formula"`
	Type     string `json:"type"`
	FormatID int    `json:"formatId"`
	Format   string `json:"format"`
	Value    string `json:"value"`
	style    int
	shared   int
}

func (m *workbookMetadata) part(key string, data *zipContent) error {
	if data.size > 24<<20 || data.size > max(1<<20, data.packed*250) {
		return reject("PART_SIZE")
	}
	for _, marker := range []string{"vbaproject", "/embeddings/", "/activex/", "/externallinks/"} {
		if strings.Contains(key, marker) {
			return invalidFile
		}
	}
	if strings.Contains(key, "/media/") || strings.Contains(key, "/charts/") || strings.Contains(key, "/drawings/") {
		m.review = true
	}
	return nil
}

func (p *partBudget) collect(t xml.StartElement) error {
	m := p.book.metadata
	m.nodes++
	if m.nodes > 900000 || p.depth > 96 {
		return exceeded
	}
	if p.root == "styleSheet" && t.Name.Local == "numFmt" && p.depth > 3 {
		// 差异样式可能用数字格式隐藏内容，不执行条件公式来判定显示分支。
		return invalidFile
	}
	if p.root != "worksheet" {
		return nil
	}
	if p.depth == 1 {
		p.metadata = &sheetMetadata{columns: make(map[int]columnMetadata), formulas: make(map[[2]int]bool), covered: make(map[[2]int]bool), merges: make([][4]int, 0)}
		m.sheets[p.key] = p.metadata
		return nil
	}
	s := p.metadata
	name := t.Name.Local
	switch name {
	case "row", "col", "c", "f", "mergeCell", "sheetFormatPr":
	case "sheetData":
		if s.started || p.depth != 2 {
			return invalidFile
		}
		s.started = true
		return nil
	case "conditionalFormatting":
		m.review = true
		return nil
	default:
		return nil
	}
	if (name == "col" || name == "sheetFormatPr") && s.started {
		return invalidFile
	}
	attrs := make(map[string]string)
	for _, a := range t.Attr {
		if a.Name.Space == xmlnsURI {
			continue
		}
		if _, exists := attrs[a.Name.Local]; exists {
			return invalidFile
		}
		attrs[a.Name.Local] = a.Value
	}
	switch name {
	case "sheetFormatPr":
		hidden, err := xmlBool(attrs["zeroHeight"])
		if err != nil {
			return invalidFile
		}
		s.zeroHeight = s.zeroHeight || hidden
	case "col", "row":
		hidden, err := xmlBool(attrs["hidden"])
		if err != nil {
			return invalidFile
		}
		size, style := "ht", "s"
		if name == "col" {
			size, style = "width", "style"
		}
		if raw, ok := attrs[size]; ok {
			n, err := strconv.ParseFloat(raw, 64)
			if err != nil || math.IsNaN(n) || math.IsInf(n, 0) || n < 0 {
				return invalidFile
			}
			hidden = hidden || n == 0
		}
		id, err := styleIndex(attrs[style])
		if err != nil {
			return err
		}
		if hidden {
			m.review = true
		}
		if name == "row" {
			if !s.started || p.depth != 3 {
				return invalidFile
			}
			s.rows = append(s.rows, structuredRow{Line: p.row, Visible: !hidden, style: id, Cells: make([]structuredCell, 0)})
			return nil
		}
		lo, hi := rowNumber(attrs["min"]), rowNumber(attrs["max"])
		if lo == 0 || hi < lo || hi > excelize.MaxColumns {
			return invalidFile
		}
		for col := lo; col <= hi; col++ {
			if _, ok := s.columns[col]; ok {
				return invalidFile
			}
			s.columns[col] = columnMetadata{hidden, id}
		}
	case "c":
		if p.depth != 4 || len(s.rows) == 0 {
			return invalidFile
		}
		m.cells++
		if m.cells > 250000 {
			return exceeded
		}
		r := &s.rows[len(s.rows)-1]
		col := s.columns[p.column]
		style := r.style
		if style == 0 {
			style = col.style
		}
		if raw, ok := attrs["s"]; ok {
			id, err := styleIndex(raw)
			if err != nil {
				return err
			}
			style = id
		}
		typ := attrs["t"]
		if typ == "" {
			typ = "n"
		}
		switch typ {
		case "s", "str", "inlineStr", "b", "d", "n", "e":
		default:
			return invalidFile
		}
		s.width = max(s.width, p.column)
		r.Cells = append(r.Cells, structuredCell{Column: p.column, Visible: !col.hidden, Type: typ, style: style})
	case "f", "mergeCell":
		if name == "f" {
			if p.depth != 5 || len(s.rows) == 0 || p.column == 0 {
				return invalidFile
			}
			cells := s.rows[len(s.rows)-1].Cells
			cells[len(cells)-1].Formula = true
			if attrs["ref"] == "" {
				return nil
			}
		}
		return p.markRange(attrs["ref"], name == "f")
	}
	return nil
}

func styleIndex(raw string) (int, error) {
	if raw == "" {
		return 0, nil
	}
	id, err := strconv.Atoi(raw)
	if err != nil || id < 0 || id >= excelize.MaxCellStyles {
		return 0, invalidFile
	}
	return id, nil
}

func xmlBool(raw string) (bool, error) {
	if raw == "" {
		return false, nil
	}
	return strconv.ParseBool(raw)
}

// 数组公式的缓存可能出现在没有 f 元素的其他单元格，合并范围中也只允许左上角提供正文。
func (p *partBudget) markRange(ref string, formula bool) error {
	left, right, pair := strings.Cut(ref, ":")
	if !pair {
		right = left
	}
	x, y, err := excelize.CellNameToCoordinates(left)
	if err != nil {
		return invalidFile
	}
	endX, endY, err := excelize.CellNameToCoordinates(right)
	if err != nil || endX < x || endY < y {
		return invalidFile
	}
	if endX > p.book.Columns || endY > p.book.Rows {
		return exceeded
	}
	m, s := p.book.metadata, p.metadata
	m.cells += (endX - x + 1) * (endY - y + 1)
	if m.cells > 250000 {
		return exceeded
	}
	if !formula {
		s.width = max(s.width, endX)
		s.merges = append(s.merges, [4]int{x, y, endX, endY})
		if err := p.position("dimension", []xml.Attr{{Name: xml.Name{Local: "ref"}, Value: ref}}); err != nil {
			return err
		}
	}
	for row := y; row <= endY; row++ {
		for col := x; col <= endX; col++ {
			key := [2]int{row, col}
			if formula {
				s.formulas[key] = true
				continue
			}
			if _, exists := s.covered[key]; exists {
				return invalidFile
			}
			s.covered[key] = row != y || col != x
		}
	}
	return nil
}
