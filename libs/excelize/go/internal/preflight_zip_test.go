package internal

import (
	"archive/zip"
	"bytes"
	"errors"
	"hash/crc32"
	"io"
	"math"
	"reflect"
	"testing"
)

func zipFixture(t *testing.T, method uint16, names ...string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for _, name := range names {
		entry, err := w.CreateHeader(&zip.FileHeader{Name: name, Method: method})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(entry, "abcdef"); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func expectZip(t *testing.T, b []byte, limit int64, reason string) {
	t.Helper()
	var want error
	if reason != "" {
		want = reject(reason)
	}
	err := checkArchive(bytes.NewReader(b), int64(len(b)), limit, func(string, *zipContent) error { return nil })
	if !reflect.DeepEqual(err, want) {
		t.Fatalf("期望 %+v，实际 %+v", want, err)
	}
}

func TestCheckArchiveParts(t *testing.T) {
	b := zipFixture(t, zip.Deflate, "//XL/a/../Test.XML", "other.bin")
	var names []string
	err := checkArchive(bytes.NewReader(b), int64(len(b)), 12, func(name string, r *zipContent) error {
		names = append(names, name)
		var one [1]byte
		if _, err := io.ReadFull(r, one[:]); err != nil || one[0] != 'a' {
			t.Fatal(err)
		}
		return nil
	})
	if err != nil || !reflect.DeepEqual(names, []string{"XL/Test.XML", "other.bin"}) {
		t.Fatal(err, names)
	}
	expectZip(t, b, 11, "UNZIP_SIZE")
	expectZip(t, b, 5, "PART_SIZE")
	expectZip(t, zipFixture(t, zip.Store, "a.ReLs"), 5, "PART_SIZE")
	expectZip(t, zipFixture(t, zip.Store, "a.bin"), 5, "UNZIP_SIZE")
	for _, name := range []string{"a/../X", "/x", "x\\a", "x\x00", "\xff"} {
		expectZip(t, zipFixture(t, zip.Store, "x", name), 20, "ZIP_INVALID")
	}
}

func TestCheckArchiveRecords(t *testing.T) {
	base := zipFixture(t, zip.Deflate, "a")
	end := len(base) - 22
	cd := int(order.Uint32(base[end+16:]))
	desc := cd - 16
	for _, tc := range []struct {
		name string
		at   int
	}{
		{"本地签名", 0}, {"标志", 6}, {"方法", 8}, {"文件名", 30}, {"本地大小", 22}, {"本地CRC", 14},
		{"描述符CRC", desc + 4}, {"压缩大小", desc + 8}, {"原始大小", desc + 12},
		{"目录签名", cd}, {"卷号", cd + 34}, {"目录偏移", cd + 42}, {"结束记录", end}, {"注释", end + 20},
	} {
		t.Run(tc.name, func(t *testing.T) { b := bytes.Clone(base); b[tc.at] ^= 1; expectZip(t, b, 6, "ZIP_INVALID") })
	}
	for _, at := range []int{0, 5, 7} {
		b := bytes.Clone(base)
		order.PutUint32(b[desc+12:], uint32(at))
		order.PutUint32(b[cd+24:], uint32(at))
		expectZip(t, b, 6, "ZIP_INVALID")
	}
	b := bytes.Clone(base)
	clear(b[desc+4 : desc+8])
	clear(b[cd+16 : cd+20])
	expectZip(t, b, 6, "ZIP_INVALID")
	b = bytes.Clone(base)
	b[31] = 7
	expectZip(t, b, 6, "ZIP_OR_XML")
	b = bytes.Clone(base)
	order.PutUint16(b[end+8:], 1025)
	order.PutUint16(b[end+10:], 1025)
	expectZip(t, b, 6, "ZIP_ENTRIES")
	// 保持目录、描述符和本地范围一致，只有解压器能发现尾随数据。
	b = append(bytes.Clone(base[:desc]), 0)
	b = append(b, base[desc:]...)
	order.PutUint32(b[end+17:], uint32(cd+1))
	expectZip(t, b, 6, "ZIP_INVALID")
	order.PutUint32(b[desc+9:], uint32(desc-31+1))
	order.PutUint32(b[cd+21:], uint32(desc-31+1))
	expectZip(t, b, 6, "ZIP_OR_XML")
	b = append(bytes.Clone(base[:cd]), 0)
	b = append(b, base[cd:]...)
	order.PutUint32(b[end+17:], uint32(cd+1))
	expectZip(t, b, 6, "ZIP_OVERLAP")
	b = append(bytes.Clone(base[:desc]), base[desc+4:]...)
	order.PutUint32(b[len(b)-6:], uint32(cd-4))
	expectZip(t, b, 6, "")
}

// 第二个本地记录完整嵌在第一个存储条目的载荷中。
func TestCheckArchiveNested(t *testing.T) {
	b := zipFixture(t, zip.Store, "a", "b")
	cd := int(order.Uint32(b[len(b)-6:]))
	// 忽略第一个描述符，改为本地头直接记录大小和校验和，保留第二个头的偏移。
	for _, i := range []int{6, cd + 8} {
		order.PutUint16(b[i:], 0)
	}
	for _, i := range []int{14, cd + 16} {
		order.PutUint32(b[i:], crc32.ChecksumIEEE(b[31:cd]))
		order.PutUint32(b[i+4:], uint32(cd-31))
		order.PutUint32(b[i+8:], uint32(cd-31))
	}
	expectZip(t, b, 1024, "ZIP_OVERLAP")
}

func TestCheckArchiveZip64(t *testing.T) {
	original := zipFixture(t, zip.Store, "a")
	cd := int(order.Uint32(original[len(original)-6:]))
	b := bytes.Clone(original[:cd-8])
	b = order.AppendUint64(b, 6)
	b = order.AppendUint64(b, 6)
	offset := len(b)
	b = append(b, original[cd:cd+47]...)
	order.PutUint32(b[offset+20:], math.MaxUint32)
	order.PutUint32(b[offset+24:], math.MaxUint32)
	order.PutUint32(b[offset+42:], math.MaxUint32)
	order.PutUint16(b[offset+30:], 28)
	b = append(b, 1, 0, 24, 0)
	for _, n := range []uint64{6, 6, 0} {
		b = order.AppendUint64(b, n)
	}
	record := len(b)
	b = order.AppendUint32(b, 0x06064b50)
	b = order.AppendUint64(b, 44)
	b = order.AppendUint32(b, 0)
	for _, n := range []uint64{0, 1, 1, 75, uint64(offset)} {
		b = order.AppendUint64(b, n)
	}
	b = order.AppendUint32(b, 0x07064b50)
	b = order.AppendUint32(b, 0)
	b = order.AppendUint64(b, uint64(record))
	b = order.AppendUint32(b, 1)
	b = append(b, original[len(original)-22:]...)
	for i := len(b) - 14; i < len(b)-2; i++ {
		b[i] = 255
	}
	reader, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil || len(reader.File) != 1 {
		t.Fatalf("标准库读取 ZIP64 目录失败 %v", err)
	}
	r, err := reader.File[0].Open()
	if err != nil {
		t.Fatal(err)
	}
	content, err := io.ReadAll(r)
	r.Close()
	if err != nil || string(content) != "abcdef" {
		t.Fatal(err, string(content))
	}
	expectZip(t, b, 6, "")
	for _, at := range []int{record + 4, record + 16, record + 24, record + 48, record + 64, record + 72, offset + 49, offset + 51, offset - 1} {
		bad := bytes.Clone(b)
		bad[at] ^= 1
		expectZip(t, bad, 6, "ZIP_INVALID")
	}
}

type faultyZipReader struct {
	io.ReaderAt
	at int64
}

func (f faultyZipReader) ReadAt(p []byte, off int64) (int, error) {
	if off == f.at {
		return 0, errors.New("读取失败")
	}
	return f.ReaderAt.ReadAt(p, off)
}

func TestCheckArchiveErrors(t *testing.T) {
	b := zipFixture(t, zip.Deflate, "a")
	for _, off := range []int64{0, 31} {
		err := checkArchive(faultyZipReader{bytes.NewReader(b), off}, int64(len(b)), 6, func(_ string, r *zipContent) error {
			_, _ = io.ReadAll(r)
			return reject("ZIP_OR_XML")
		})
		if err != ioError {
			t.Fatalf("偏移 %d，实际 %+v", off, err)
		}
	}
	want := errors.New("回调中止")
	if err := checkArchive(bytes.NewReader(b), int64(len(b)), 6, func(string, *zipContent) error { return want }); err != want {
		t.Fatal(err)
	}
}

func TestCheckArchiveLocalZip64(t *testing.T) {
	// 本地头有 ZIP64 大小，中央目录使用普通字段，无描述符。
	b := zipFixture(t, zip.Store, "a")
	cd := int(order.Uint32(b[len(b)-6:]))
	local := bytes.Clone(b[:31])
	order.PutUint16(local[6:], 0)
	order.PutUint32(local[14:], order.Uint32(b[cd+16:]))
	order.PutUint64(local[18:], math.MaxUint64)
	order.PutUint16(local[28:], 20)
	local = append(local, 1, 0, 16, 0)
	local = order.AppendUint64(local, 6)
	local = order.AppendUint64(local, 6)
	local = append(local, b[31:37]...)
	order.PutUint16(b[cd+8:], 0)
	order.PutUint32(b[len(b)-6:], uint32(len(local)))
	order.PutUint16(b[len(b)-2:], math.MaxUint16)
	local = append(local, b[cd:]...)
	local = append(local, make([]byte, math.MaxUint16)...)
	expectZip(t, local, 6, "")
	local[35]++
	expectZip(t, local, 6, "ZIP_INVALID")
}
