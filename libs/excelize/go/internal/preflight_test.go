package internal

import (
	"archive/zip"
	"bytes"
	"io"
	"slices"
	"strings"
	"testing"
)

func packageParts(t *testing.T, parts ...string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for i := 0; i < len(parts); i += 2 {
		dest, err := w.Create(parts[i])
		check(t, err)
		_, err = io.WriteString(dest, parts[i+1])
		check(t, err)
	}
	check(t, w.Close())
	return b.Bytes()
}

func TestPreflightBeforeOpening(t *testing.T) {
	const sheet = "<worksheet><sheetData><row><c/></row></sheetData></worksheet>"
	const rel = "xl/_rels/workbook.xml.rels"
	const custom = "xl/其他.part"
	for _, tc := range []struct {
		reason string
		parts  []string
	}{
		{"ROWS", []string{custom, strings.Repeat(" ", 8192) + "<worksheet><row r='100'/><row/></worksheet>"}},
		{"ROWS", []string{custom, "<worksheet><row r='9999999999999999999999999'/></worksheet>"}},
		{"COLUMNS", []string{custom, "<worksheet><row><c r='P1'/><c/></row></worksheet>"}},
		{"COLUMNS", []string{custom, "<worksheet><dimension ref='A1:ZZZZZZZZZZZZZZZZ1'/></worksheet>"}},
		{"WORKBOOK_CELLS", []string{"xl/workbook.xml", "<workbook><sheet/><sheet state='hidden'/></workbook>", "a.xml", sheet, "b.xml", "<worksheet><dimension ref='A1:J100'/></worksheet>"}},
		{"SHEETS", []string{"xl/workbook.xml", "<workbook>" + strings.Repeat("<sheet/>", 5) + "</workbook>"}},
		{"XML_INVALID", []string{custom, "<worksheet><row><c t='s'><v>1</v></c></row></worksheet>", "xl/sharedStrings.xml", "<sst count='5'><si/><ext><si/></ext></sst>"}},
		{"XML_INVALID", []string{custom, "<worksheet><row><c t='s'><v>0</v><v>0</v></c></row></worksheet>"}},
		{"XML_INVALID", []string{rel, "<Relationships><Relationship xmlns:p='u' Type='x/worksheet' Target='a' p:Target='b'/></Relationships>"}},
		{"WORKSHEET_TARGET", []string{rel, "<Relationships><Relationship xmlns:p='xmlns' p:Type='x/worksheet' Target='missing.part'/></Relationships>"}},
		{"WORKSHEET_TARGET", []string{rel, "<Relationships><Relationship Type='x/worksheet' Target='data.part/'/></Relationships>", "xl/data.part", sheet}},
		{"ZIP_OR_XML", []string{rel, "<Relationships><Relationship Type='x/worksheet' Target='%ff'/></Relationships>"}},
		{"XML_INVALID", []string{"a.xml", sheet, custom, "<worksheet/><worksheet/>"}},
	} {
		data := packageParts(t, tc.parts...)
		for _, op := range []string{"read", "inspect"} {
			result := execute(t, op, uploaded(config(op), data), reject(tc.reason).Code)
			if result.err.Reason != tc.reason || !slices.Equal(result.kinds, []byte{ready, failed}) {
				t.Errorf("%s 预检期望 %s，实际 %+v，帧 %v", op, tc.reason, result.err, result.kinds)
			}
		}
	}
}

func TestPreflightParts(t *testing.T) {
	const shared = "<worksheet><row><c t='s'><v>0<![CDATA[0]]></v></c></row></worksheet>"
	body := "\ufeff" + strings.Repeat(" ", 9000) + shared
	data := packageParts(t,
		"xl/_rels/workbook.xml.rels", "<Relationships><Relationship Type='x/worksheet' Target='dir/../%E8%A1%A8.part'/></Relationships>",
		"xl/表.part", body, "xl/sharedStrings.xml", "<sst><si><t>文本</t></si></sst>")
	s := session{request: config("inspect"), bytes: int64(len(data))}
	s.Limits.Cells = 1
	check(t, s.preflight(bytes.NewReader(data)))
	data = packageParts(t, "sheet.part", body)
	s.bytes, s.Limits.Unzip = int64(len(data)), int64(len(body)-1)
	if err := s.preflight(bytes.NewReader(data)); err == nil || classify(err).Reason != "PART_SIZE" {
		t.Fatalf("非标准 XML 部件超过解压上限时未报告部件大小错误 %+v", err)
	}
}
