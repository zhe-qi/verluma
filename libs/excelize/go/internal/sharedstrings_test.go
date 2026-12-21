//go:build excelize_checked

package internal

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
)

// 真实超过 16 MiB 的 SST 会触发第二份临时索引。截短索引后，数字下标
// 绝不能被当作业务文本返回，且必须由正式入口所用的迭代器报告错误。
func TestSharedStringsReadFailure(t *testing.T) {
	source := excelize.NewFile()
	const size, count = 32767, 514
	prefix := strings.Repeat("a", size-3)
	for i := 1; i <= count; i++ {
		check(t, source.SetCellStr("Sheet1", fmt.Sprintf("A%d", i), fmt.Sprintf("%s%03d", prefix, i)))
	}
	data, err := source.WriteToBuffer()
	check(t, err)
	check(t, source.Close())
	dir := t.TempDir()
	book, err := excelize.OpenReader(bytes.NewReader(data.Bytes()), excelize.Options{TmpDir: dir})
	check(t, err)
	defer func() { check(t, book.Close()) }()
	rows, err := book.Rows("Sheet1")
	check(t, err)
	defer func() { check(t, rows.Close()) }()
	if !rows.Next() {
		t.Fatal("缺少第一行")
	}
	fields, err := rows.Columns()
	check(t, err)
	if len(fields) != 1 || fields[0] != prefix+"001" {
		t.Fatal("落盘后的共享字符串读取错误")
	}
	entries, err := os.ReadDir(dir)
	check(t, err)
	found := false
	for _, entry := range entries {
		info, err := entry.Info()
		check(t, err)
		if info.Size() == size*count {
			check(t, os.Truncate(filepath.Join(dir, entry.Name()), 0))
			found = true
		}
	}
	if !found || !rows.Next() {
		t.Fatal("未命中独立临时索引和第二次读取")
	}
	fields, err = rows.Columns()
	if err == nil || classify(err) != ioError || len(fields) != 0 {
		t.Fatalf("索引读取失败后未终止，列数 %d，错误 %v", len(fields), err)
	}
}
