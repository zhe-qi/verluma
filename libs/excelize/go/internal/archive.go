package internal

import (
	"archive/zip"
	"bufio"
	"io"
	"math"

	"github.com/xuri/excelize/v2"
)

// v2.11.1 默认 WriteTo 先 WriteToBuffer。这里通过公开的 SetZipWriter
// 将压缩结果直接写到有背压的协议管道。拒绝 ZIP64，避免依赖事后改写本地文件头。
type archiveOutput struct{ *session }

func (w *archiveOutput) Write(p []byte) (int, error) {
	if int64(len(p)) > min(w.Limits.Output, math.MaxUint32-1)-w.bytes {
		return 0, exceeded
	}
	n := 0
	for len(p) > 0 {
		chunk := p[:min(len(p), w.Limits.Frame-1)]
		if err := w.send(fileBlock, chunk, w.Limits.Frame); err != nil {
			return n, err
		}
		n += len(chunk)
		w.bytes += int64(len(chunk))
		p = p[len(chunk):]
	}
	return n, nil
}

type archiveWriter struct {
	*zip.Writer
	remaining int64
	failure   error
}

type entryWriter struct {
	archive *archiveWriter
	dest    io.Writer
	size    int64
}

func (z *archiveWriter) Create(name string) (io.Writer, error) {
	if z.failure != nil {
		return nil, z.failure
	}
	w, err := z.Writer.Create(name)
	if err != nil {
		z.failure = err
		return nil, err
	}
	return &entryWriter{archive: z, dest: w}, nil
}

func (w *entryWriter) Write(p []byte) (int, error) {
	z := w.archive
	if int64(len(p)) > min(z.remaining, math.MaxUint32-1-w.size) {
		z.failure = exceeded
		return 0, exceeded
	}
	n, err := w.dest.Write(p)
	w.size += int64(n)
	z.remaining -= int64(n)
	if err != nil {
		z.failure = err
	}
	return n, err
}

func (s *session) writeArchive(book *excelize.File) error {
	out := bufio.NewWriterSize(&archiveOutput{s}, min(s.Limits.Frame-1, 256<<10))
	zw := &archiveWriter{Writer: zip.NewWriter(out), remaining: s.Limits.Unzip}
	book.SetZipWriter(func(io.Writer) excelize.ZipWriter { return zw })
	n, err := book.WriteTo(io.Discard)
	if zw.failure != nil {
		return zw.failure
	}
	if err != nil {
		if err == exceeded {
			return exceeded
		}
		return ioError
	}
	// 如果新版本绕过注入的 ZipWriter，不得误报成功。
	if n != 0 {
		return protocolError
	}
	if err := out.Flush(); err != nil {
		return err
	}
	if s.bytes == 0 {
		return ioError
	}
	return nil
}
