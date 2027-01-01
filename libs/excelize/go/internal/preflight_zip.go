package internal

import (
	"bufio"
	"bytes"
	"cmp"
	"compress/flate"
	"hash/crc32"
	"io"
	"math"
	"path"
	"slices"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// 保留底层读取错误，避免解压器或 XML 解析器将磁盘故障当作文件损坏。
type zipSource struct {
	file  io.ReaderAt
	fault error
}

func (s *zipSource) ReadAt(p []byte, off int64) (int, error) {
	n, err := s.file.ReadAt(p, off)
	if err != nil && err != io.EOF {
		s.fault = ioError
	} else if n != len(p) {
		s.fault = reject("ZIP_INVALID")
	}
	if s.fault != nil {
		return n, s.fault
	}
	return n, nil
}

func (s *zipSource) read(off, size, limit int64) ([]byte, error) {
	if off < 0 || size < 0 || size > limit-off {
		return nil, reject("ZIP_INVALID")
	}
	b := make([]byte, size)
	_, err := s.ReadAt(b, off)
	return b, err
}

func (s *zipSource) directory(length int64) ([]byte, int64, int, error) {
	// 只读取最长注释、结束记录及 ZIP64 定位结构。
	base := max(0, length-65535-22-76)
	if length < 22 {
		return nil, 0, 0, reject("ZIP_INVALID")
	}
	tail, err := s.read(base, length-base, length)
	if err != nil {
		return nil, 0, 0, err
	}
	end := bytes.LastIndex(tail[:len(tail)-22+4], []byte("PK\x05\x06"))
	if end < 0 {
		return nil, 0, 0, reject("ZIP_INVALID")
	}
	e := tail[end:]
	if 22+int(order.Uint16(e[20:])) != len(e) || order.Uint32(e[4:]) != 0 {
		return nil, 0, 0, reject("ZIP_INVALID")
	}
	diskCount, count := uint64(order.Uint16(e[8:])), uint64(order.Uint16(e[10:]))
	size, off := uint64(order.Uint32(e[12:])), uint64(order.Uint32(e[16:]))
	wide := count == math.MaxUint16 || size == math.MaxUint32 || off == math.MaxUint32
	if wide {
		if end < 76 {
			return nil, 0, 0, reject("ZIP_INVALID")
		}
		end -= 76
		rec, loc := tail[end:], tail[end+56:]
		if order.Uint32(loc) != 0x07064b50 || order.Uint32(loc[4:]) != 0 || order.Uint64(loc[8:]) != uint64(base+int64(end)) || order.Uint32(loc[16:]) != 1 ||
			order.Uint32(rec) != 0x06064b50 || order.Uint64(rec[4:]) != 44 || order.Uint64(rec[16:]) != 0 || order.Uint64(rec[24:]) != order.Uint64(rec[32:]) {
			return nil, 0, 0, reject("ZIP_INVALID")
		}
		n, z, p := order.Uint64(rec[32:]), order.Uint64(rec[40:]), order.Uint64(rec[48:])
		if count != math.MaxUint16 && count != n || size != math.MaxUint32 && size != z || off != math.MaxUint32 && off != p {
			return nil, 0, 0, reject("ZIP_INVALID")
		}
		count, size, off = n, z, p
	}
	boundary := uint64(base + int64(end))
	if count == 0 || diskCount != count && !(wide && diskCount == math.MaxUint16) || off > boundary || size != boundary-off || size > 8<<20 {
		return nil, 0, 0, reject("ZIP_INVALID")
	}
	if count > 1024 {
		return nil, 0, 0, reject("ZIP_ENTRIES")
	}
	dir, err := s.read(int64(off), int64(size), length)
	return dir, int64(off), int(count), err
}

type zipFields struct {
	size, packed, start int64
	wide                bool
}

// ZIP64 扩展只按顺序补齐有占位符的字段。仅偏移量扩展时描述符仍用 32 位。
func readZipFields(extra []byte, size, packed, start uint32) (zipFields, error) {
	f := zipFields{int64(size), int64(packed), int64(start), size == math.MaxUint32 || packed == math.MaxUint32}
	need := f.wide || start == math.MaxUint32
	for len(extra) > 0 {
		if len(extra) < 4 {
			return f, reject("ZIP_INVALID")
		}
		id, n := order.Uint16(extra), int(order.Uint16(extra[2:]))
		if n > len(extra)-4 {
			return f, reject("ZIP_INVALID")
		}
		body := extra[4 : 4+n]
		extra = extra[4+n:]
		if id != 1 {
			continue
		}
		if !need {
			return f, reject("ZIP_INVALID")
		}
		need = false
		for _, v := range []*int64{&f.size, &f.packed, &f.start} {
			if *v != math.MaxUint32 {
				continue
			}
			if len(body) < 8 || order.Uint64(body) > math.MaxInt64 {
				return f, reject("ZIP_INVALID")
			}
			*v = int64(order.Uint64(body))
			body = body[8:]
		}
		if len(body) != 0 {
			return f, reject("ZIP_INVALID")
		}
	}
	if need {
		return f, reject("ZIP_INVALID")
	}
	return f, nil
}

type zipPart struct {
	zipFields
	name      string
	method    uint16
	crc       uint32
	data, end int64
}

func (p *zipPart) local(s *zipSource, limit int64, name []byte, flags uint16) error {
	h, err := s.read(p.start, 30, limit)
	if err != nil {
		return err
	}
	if order.Uint32(h) != 0x04034b50 || order.Uint16(h[6:]) != flags || order.Uint16(h[8:]) != p.method || int(order.Uint16(h[26:])) != len(name) {
		return reject("ZIP_INVALID")
	}
	fields, err := s.read(p.start+30, int64(len(name))+int64(order.Uint16(h[28:])), limit)
	if err != nil {
		return err
	}
	p.data = p.start + 30 + int64(len(fields))
	if !bytes.Equal(fields[:len(name)], name) || p.packed > limit-p.data || p.method == 0 && p.size != p.packed {
		return reject("ZIP_INVALID")
	}
	p.end = p.data + p.packed
	local, err := readZipFields(fields[len(name):], order.Uint32(h[22:]), order.Uint32(h[18:]), 0)
	if err != nil {
		return err
	}
	descriptor := flags&8 != 0
	matches := func(a, b int64) bool { return a == b || descriptor && a == 0 }
	if !matches(int64(order.Uint32(h[14:])), int64(p.crc)) || !matches(local.size, p.size) || !matches(local.packed, p.packed) {
		return reject("ZIP_INVALID")
	}
	if !descriptor {
		return nil
	}
	// 中央目录至少有一个固定头，足以容纳无签名短描述符后的预读。
	b, err := s.read(p.end, 24, limit+24)
	if err != nil {
		return err
	}
	if order.Uint32(b) == 0x08074b50 {
		b = b[4:]
		p.end += 4
	}
	if order.Uint32(b) != p.crc {
		return reject("ZIP_INVALID")
	}
	if p.wide || local.wide {
		if order.Uint64(b[4:]) != uint64(p.packed) || order.Uint64(b[12:]) != uint64(p.size) {
			return reject("ZIP_INVALID")
		}
		p.end += 20
	} else {
		if int64(order.Uint32(b[4:])) != p.packed || int64(order.Uint32(b[8:])) != p.size {
			return reject("ZIP_INVALID")
		}
		p.end += 12
	}
	return nil
}

func (s *zipSource) parts(length int64) ([]zipPart, error) {
	dir, limit, count, err := s.directory(length)
	if err != nil {
		return nil, err
	}
	parts := make([]zipPart, count)
	seen := make(map[string]bool, count)
	lower := cases.Lower(language.Und)
	for i := range parts {
		if len(dir) < 46 || order.Uint32(dir) != 0x02014b50 || order.Uint16(dir[34:]) != 0 {
			return nil, reject("ZIP_INVALID")
		}
		flags, method := order.Uint16(dir[8:]), order.Uint16(dir[10:])
		nameEnd := 46 + int(order.Uint16(dir[28:]))
		extraEnd := nameEnd + int(order.Uint16(dir[30:]))
		next := extraEnd + int(order.Uint16(dir[32:]))
		if next > len(dir) || flags&^0x080e != 0 || method != 0 && method != 8 {
			return nil, reject("ZIP_INVALID")
		}
		name := dir[46:nameEnd]
		if len(name) == 0 || !utf8.Valid(name) || bytes.IndexAny(name, "\x00\\") >= 0 {
			return nil, reject("ZIP_INVALID")
		}
		raw := strings.TrimLeft(string(name), "/")
		part := path.Clean(raw)
		if strings.HasSuffix(raw, "/") {
			part += "/"
		}
		key := lower.String(part)
		if seen[key] {
			return nil, reject("ZIP_INVALID")
		}
		seen[key] = true
		f, err := readZipFields(dir[nameEnd:extraEnd], order.Uint32(dir[24:]), order.Uint32(dir[20:]), order.Uint32(dir[42:]))
		if err != nil {
			return nil, err
		}
		parts[i] = zipPart{zipFields: f, name: part, method: method, crc: order.Uint32(dir[16:])}
		if err := parts[i].local(s, limit, name, flags); err != nil {
			return nil, err
		}
		dir = dir[next:]
	}
	if len(dir) != 0 {
		return nil, reject("ZIP_INVALID")
	}
	slices.SortFunc(parts, func(a, b zipPart) int { return cmp.Compare(a.start, b.start) })
	var end int64
	for _, p := range parts {
		if p.start != end {
			return nil, reject("ZIP_OVERLAP")
		}
		end = p.end
	}
	if end != limit {
		return nil, reject("ZIP_OVERLAP")
	}
	return parts, nil
}

// 回调可能只读取前缀，也可能将读取异常转换为 XML 错误。保留首次失败原因。
type zipContent struct {
	src                               io.Reader
	size, packed, remaining, maxUnzip int64
	xml                               bool
	crc                               uint32
	fault                             error
}

// OPC 部件可使用其他扩展名。前导空白和 BOM 也要计入 CRC 和解压预算。
// 非 XML 返回 nil，余下字节仍由 checkArchive 消费和校验。
func (r *zipContent) xmlReader() (io.Reader, error) {
	if r.xml {
		return r, nil
	}
	var buf [4096]byte
	for {
		n, err := r.src.Read(buf[:])
		start := 0
		for start < n {
			c := buf[start]
			if c != ' ' && c != '\t' && c != '\r' && c != '\n' && c != 0xef && c != 0xbb && c != 0xbf {
				r.xml = c == '<'
				break
			}
			start++
		}
		if _, err := r.account(buf[:n], err); err != nil && err != io.EOF {
			return nil, err
		}
		if r.xml {
			return io.MultiReader(bytes.NewReader(buf[start:n]), r), nil
		}
		if start < n || err == io.EOF {
			return nil, nil
		}
	}
}

func (r *zipContent) Read(b []byte) (int, error) {
	if r.fault != nil {
		return 0, r.fault
	}
	n, err := r.src.Read(b)
	return r.account(b[:n], err)
}

func (r *zipContent) account(b []byte, err error) (int, error) {
	n := len(b)
	switch {
	case int64(n) > r.size:
		r.fault = reject("ZIP_INVALID")
	case r.xml && int64(n) > r.maxUnzip:
		r.fault = reject("PART_SIZE")
	case int64(n) > r.remaining:
		r.fault = reject("UNZIP_SIZE")
	case err != nil && err != io.EOF:
		r.fault = reject("ZIP_OR_XML")
	}
	if r.fault != nil {
		return 0, r.fault
	}
	r.size -= int64(n)
	r.remaining -= int64(n)
	r.maxUnzip -= int64(n)
	r.crc = crc32.Update(r.crc, crc32.IEEETable, b)
	return n, err
}

func checkArchive(file io.ReaderAt, length, maxUnzip int64, inspect func(part string, data *zipContent) error) error {
	s := &zipSource{file: file}
	parts, err := s.parts(length)
	if err != nil {
		return err
	}
	remaining := maxUnzip
	for _, p := range parts {
		// 提供 ReadByte，防止 flate 吞掉结束标记后的字节。
		packed := bufio.NewReader(io.NewSectionReader(s, p.data, p.packed))
		ext := path.Ext(p.name)
		data := &zipContent{
			src: packed, size: p.size, packed: p.packed, remaining: remaining, maxUnzip: maxUnzip,
			xml: strings.EqualFold(ext, ".xml") || strings.EqualFold(ext, ".rels"),
		}
		var inflater io.ReadCloser
		if p.method == 8 && p.packed != 0 {
			inflater = flate.NewReader(packed)
			data.src = inflater
		}
		err := inspect(p.name, data)
		if err == nil {
			_, err = io.Copy(io.Discard, data)
		}
		if inflater != nil {
			inflater.Close()
		}
		if s.fault != nil {
			return s.fault
		}
		if data.fault != nil {
			return data.fault
		}
		if err != nil {
			return err
		}
		if _, err := packed.Peek(1); err != io.EOF {
			if s.fault != nil {
				return s.fault
			}
			return reject("ZIP_OR_XML")
		}
		if data.size != 0 || data.crc != p.crc {
			return reject("ZIP_INVALID")
		}
		remaining = data.remaining
	}
	return nil
}
