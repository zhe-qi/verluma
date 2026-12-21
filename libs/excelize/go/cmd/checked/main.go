// Go 禁止 -overlay 覆盖 GOMODCACHE。在独立工作区生成只读依赖副本，
// 校验上游版本和文件摘要后，只在编译、测试时覆盖 rows.go。
package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	module  = "github.com/xuri/excelize/v2"
	version = "v2.11.1"
	digest  = "e54c81542a304f83c43e2c8d00f650cf908a607deabeef811e8f315602dd06d2"
)

// 上游在落盘共享字符串路径忽略读写失败，可能把索引数字作为单元格值。
// 仅修补错误传播，升级后由真实截短索引回归测试判定能否移除。
var fixes = [][2]string{
	{"token, _ := rows.decoder.Token()", "token, err := rows.decoder.Token(); if err != nil && err != io.EOF { rows.err = err; return false }"},
	{"token, _ = rows.decoder.Token(); token == nil", "token, rowIterator.err = rows.decoder.Token(); token == nil"},
	{"_ = colCell.cellXMLHandler(rows.decoder, xmlElement)", "if rowIterator.err = colCell.cellXMLHandler(rows.decoder, xmlElement); rowIterator.err != nil { return }"},
	{"if val, _ := colCell.getValueFrom(rows.f, rows.sst, raw);", "if val, err := colCell.getValueFrom(rows.f, rows.sst, raw); err != nil { rowIterator.err = err; return } else if"},
	{"offsetRange[0] > offsetRange[1] {\n\t\t\treturn strconv.Itoa(index), nil", "offsetRange[0] > offsetRange[1] { return \"\", newInvalidSharedStringIndex(index)"},
	{"return strconv.Itoa(index), nil", "return \"\", &os.PathError{Op: \"ReadAt\", Err: err}"},
	{"if needClose && err == nil {\n\t\tdefer func() {\n\t\t\terr = tempFile.Close()\n\t\t}()\n\t}", "if err != nil { return \"\", err }; if needClose { defer tempFile.Close() }"},
	{"f.sharedStringTemp, _ = os.CreateTemp(f.options.TmpDir, \"excelize-\")", "f.sharedStringTemp, err = os.CreateTemp(f.options.TmpDir, \"excelize-\"); if err != nil { return \"\", err }"},
	{"token, _ := decoder.Token()", "token, err := decoder.Token(); if err != nil && err != io.EOF { return \"\", err }"},
	{"_ = decoder.DecodeElement(&si, &xmlElement)", "if err := decoder.DecodeElement(&si, &xmlElement); err != nil { return \"\", err }"},
	{"n, _ := f.sharedStringTemp.WriteString(si.String())", "n, err := f.sharedStringTemp.WriteString(si.String()); if err != nil { return \"\", err }"},
}

func run(args ...string) error {
	cmd := exec.Command("go", args...)
	cmd.Stderr, cmd.Stdout = os.Stderr, os.Stdout
	return cmd.Run()
}

func prepare(tmp string) error {
	if runtime.Version() != "go1.27.5" {
		return errors.New("需要 Go 1.27.5")
	}
	if err := run("mod", "verify"); err != nil {
		return err
	}
	root, err := os.Getwd()
	if err != nil {
		return err
	}
	work := filepath.Join(tmp, "go.work")
	if err := os.WriteFile(work, fmt.Appendf(nil, "go 1.27.5\nuse %q\n", filepath.ToSlash(root)), 0600); err != nil {
		return err
	}
	if err := os.Setenv("GOWORK", work); err != nil {
		return err
	}
	if err := run("work", "vendor"); err != nil {
		return err
	}
	vendor := filepath.Join(tmp, "vendor")
	modules, err := os.ReadFile(filepath.Join(vendor, "modules.txt"))
	if err != nil || !strings.Contains(string(modules), "# "+module+" "+version+"\n") {
		return errors.New("Excelize 依赖版本不符，请重新审查共享字符串错误处理")
	}
	source := filepath.Join(vendor, module, "rows.go")
	content, err := os.ReadFile(source)
	if err != nil || fmt.Sprintf("%x", sha256.Sum256(content)) != digest {
		return errors.New("Excelize rows.go 源码校验失败")
	}
	patched := string(content)
	for _, fix := range fixes {
		if strings.Count(patched, fix[0]) != 1 {
			return errors.New("Excelize 错误传播补丁无法唯一应用")
		}
		patched = strings.Replace(patched, fix[0], fix[1], 1)
	}
	// 构建入口引用标记，防止覆盖规则失效而编译出上游未修复的程序。
	patched += "\nconst CheckedSharedStringIO = true\n"
	target := filepath.Join(tmp, "rows.go")
	if err := os.WriteFile(target, []byte(patched), 0600); err != nil {
		return err
	}
	overlay, err := json.Marshal(map[string]map[string]string{"Replace": {source: target}})
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(tmp, "overlay.json"), overlay, 0600)
}

func checked() error {
	if len(os.Args) < 2 || (os.Args[1] != "build" && os.Args[1] != "test" && os.Args[1] != "vet") {
		return errors.New("请输入 build、test 或 vet")
	}
	tmp, err := os.MkdirTemp("", "excelize-checked-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	if err := prepare(tmp); err != nil {
		return err
	}
	for _, key := range []string{"GOARCH", "GOOS"} {
		if value := os.Getenv("TARGET_" + key); value != "" {
			if err := os.Setenv(key, value); err != nil {
				return err
			}
		}
	}
	args := []string{os.Args[1], "-mod=vendor", "-overlay=" + filepath.Join(tmp, "overlay.json"), "-tags=excelize_checked"}
	return run(append(args, os.Args[2:]...)...)
}

func main() {
	if err := checked(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
