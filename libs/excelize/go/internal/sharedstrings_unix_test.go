//go:build excelize_checked && (darwin || linux)

package internal

import (
	"bytes"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
	"testing"

	"github.com/xuri/excelize/v2"
)

// 在独立测试进程内限制单文件大小，让第二份共享字符串索引真实短写。
// 先完成 ZIP 解压，确保错误发生在 Rows.Columns 的索引写入阶段。
func TestSharedStringsWriteFailure(t *testing.T) {
	const child = "EXCELIZE_TEST_INDEX_WRITE"
	if os.Getenv(child) != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestSharedStringsWriteFailure$")
		cmd.Env = append(os.Environ(), child+"=1")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("独立索引写入测试失败：%s %s", err, output)
		}
		return
	}
	source := excelize.NewFile()
	check(t, source.SetCellStr("Sheet1", "A1", "共享字符串"))
	data, err := source.WriteToBuffer()
	check(t, err)
	check(t, source.Close())
	book, err := excelize.OpenReader(bytes.NewReader(data.Bytes()), excelize.Options{
		TmpDir: t.TempDir(), UnzipXMLSizeLimit: 16,
	})
	check(t, err)
	defer func() { check(t, book.Close()) }()
	rows, err := book.Rows("Sheet1")
	check(t, err)
	defer func() { check(t, rows.Close()) }()
	if !rows.Next() {
		t.Fatal("缺少第一行")
	}
	signal.Ignore(syscall.SIGXFSZ)
	var limit syscall.Rlimit
	check(t, syscall.Getrlimit(syscall.RLIMIT_FSIZE, &limit))
	defer func() { check(t, syscall.Setrlimit(syscall.RLIMIT_FSIZE, &limit)) }()
	check(t, syscall.Setrlimit(syscall.RLIMIT_FSIZE, &syscall.Rlimit{Cur: 1, Max: limit.Max}))
	fields, err := rows.Columns()
	if err == nil || classify(err) != ioError || len(fields) != 0 {
		t.Fatalf("索引短写后未终止，列数 %d，错误 %v", len(fields), err)
	}
}
