// Package internal 只处理单次工作簿请求，文件和行数据不得写入日志。
package internal

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strconv"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"
)

const (
	hello byte = 1 + iota
	ready
	fileBlock
	end
	info
	rows
	ack
	sheet
	sheetEnd
	done
	failed
	sample
)

const (
	protocolVersion = 3
	controlLimit    = 64 << 10
	frameLimit      = 64 << 20
	safeInteger     = 1<<53 - 1
)

var order = binary.LittleEndian

type limits struct {
	Input   int64 `json:"maxInputBytes"`
	Output  int64 `json:"maxOutputBytes"`
	Unzip   int64 `json:"maxUnzipBytes"`
	Temp    int64 `json:"maxTempBytes"`
	Rows    int   `json:"maxRows"`
	Columns int   `json:"maxColumns"`
	Cells   int64 `json:"maxCells"`
	Frame   int   `json:"maxFrameBytes"`
	Sheets  int   `json:"maxSheets"`
}

type handshake struct {
	Version int    `json:"version"`
	Op      string `json:"op"`
	Limits  limits `json:"limits"`
}

type selection struct {
	Index *int   `json:"index"`
	Name  string `json:"name"`
}

type request struct {
	handshake
	Batch struct {
		Rows     int  `json:"rows"`
		Bytes    int  `json:"bytes"`
		Adaptive bool `json:"adaptive,omitempty"`
	} `json:"batch"`
	Sheets []selection `json:"sheets"`
	Values string      `json:"values"`
}

func (r *request) valid(op string) bool {
	l := r.Limits
	for _, n := range []int64{l.Input, l.Output, l.Unzip, l.Temp, l.Cells} {
		if n <= 0 || n > safeInteger {
			return false
		}
	}
	if r.Op != op || r.Version != protocolVersion ||
		l.Rows <= 0 || l.Rows > excelize.TotalRows ||
		l.Columns <= 0 || l.Columns > excelize.MaxColumns ||
		l.Sheets <= 0 || l.Sheets > 1024 ||
		l.Frame < controlLimit || l.Frame > frameLimit ||
		r.Batch.Rows <= 0 || r.Batch.Rows > excelize.TotalRows ||
		r.Batch.Bytes <= 0 || r.Batch.Bytes > l.Frame {
		return false
	}
	switch op {
	case "read":
		if len(r.Sheets) > l.Sheets || (r.Sheets != nil && len(r.Sheets) == 0) {
			return false
		}
		for _, s := range r.Sheets {
			if (s.Index == nil) == (s.Name == "") || s.Index != nil && *s.Index < 0 {
				return false
			}
		}
		return r.Values == "" || r.Values == "raw" || r.Values == "display"
	case "inspect", "write", "structured", "check":
		return r.Values == "" && r.Sheets == nil
	}
	return false
}

type failure struct {
	Reason     string `json:"reason,omitempty"`
	Code       string `json:"code"`
	SheetIndex *int   `json:"sheetIndex,omitempty"`
	Row        int    `json:"row,omitempty"`
	Column     int    `json:"column,omitempty"`
}

func (e *failure) Error() string { return e.Code }

var (
	protocolError = &failure{Code: "PROTOCOL_ERROR"}
	invalidFile   = &failure{Code: "FILE_INVALID"}
	exceeded      = &failure{Code: "LIMIT_EXCEEDED"}
	ioError       = &failure{Code: "IO_ERROR"}
)

func (e *failure) at(index, row, col int) *failure {
	return &failure{Code: e.Code, Reason: e.Reason, SheetIndex: &index, Row: row, Column: col}
}

// 文件路径和第三方错误可能含表名或原始字段，不出进程。
func classify(err error) *failure {
	var e *failure
	var pathError *os.PathError
	switch {
	case errors.As(err, &e):
		return e
	case errors.As(err, &pathError):
		return ioError
	case errors.Is(err, excelize.ErrMaxRows), errors.Is(err, excelize.ErrColumnNumber):
		return exceeded
	default:
		return invalidFile
	}
}

type session struct {
	request
	in       io.Reader
	out      io.Writer
	dir      string
	bytes    int64
	cells    int64
	sequence int
	target   int
	metadata *workbookMetadata
}

func (s *session) receive(max int) (byte, []byte, error) {
	var header [5]byte
	if _, err := io.ReadFull(s.in, header[:]); err != nil {
		return 0, nil, protocolError
	}
	n := int(order.Uint32(header[:4]))
	if n < 1 || n > max {
		return 0, nil, protocolError
	}
	payload := make([]byte, n-1)
	if _, err := io.ReadFull(s.in, payload); err != nil {
		return 0, nil, protocolError
	}
	return header[4], payload, nil
}

func (s *session) send(kind byte, data []byte, max int) error {
	if s.Op == "structured" && (kind == rows || kind == info) {
		if int64(len(data)) > s.Limits.Output {
			return exceeded
		}
		s.Limits.Output -= int64(len(data))
	}
	if len(data)+1 > max {
		return exceeded
	}
	var header [5]byte
	order.PutUint32(header[:], uint32(len(data)+1))
	header[4] = kind
	if n, err := s.out.Write(header[:]); err != nil || n != len(header) {
		return ioError
	}
	if len(data) > 0 {
		if n, err := s.out.Write(data); err != nil || n != len(data) {
			return ioError
		}
	}
	return nil
}

func (s *session) jsonFrame(kind byte, value any, max int) error {
	data, err := json.Marshal(value)
	if err != nil {
		return protocolError
	}
	return s.send(kind, data, max)
}

func decode(data []byte, value any) error {
	if !utf8.Valid(data) {
		return protocolError
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if decoder.Decode(value) != nil || decoder.Decode(new(any)) != io.EOF {
		return protocolError
	}
	return nil
}

func (s *session) handle(args []string) error {
	if len(args) != 2 || args[1] != strconv.Itoa(protocolVersion) {
		return protocolError
	}
	kind, data, err := s.receive(controlLimit)
	if err != nil || kind != hello || decode(data, &s.request) != nil || !s.valid(args[0]) {
		return protocolError
	}
	if err := s.jsonFrame(ready, s.handshake, controlLimit); err != nil {
		return err
	}
	if s.Op == "check" {
		return nil
	}
	if s.Op == "write" {
		return s.write()
	}
	return s.read()
}

// Run 在工作簿与临时文件均关闭后才报告成功。父进程收到终帧再关闭输入，
// 进程退出前再次检查 EOF，使尾随数据不能被误判成功。
func Run(args []string, in io.Reader, out io.Writer, dir string) bool {
	s := &session{in: in, out: out, dir: dir}
	if err := s.handle(args); err != nil {
		_ = s.jsonFrame(failed, classify(err), controlLimit)
		return false
	}
	if err := s.jsonFrame(done, map[string]int64{"bytes": s.bytes}, controlLimit); err != nil {
		return false
	}
	var b [1]byte
	_, err := io.ReadFull(in, b[:])
	return err == io.EOF
}
