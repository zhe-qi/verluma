//go:build excelize_checked

// 一次进程只服务一份工作簿，文件路径只来自受控临时目录。
package main

import (
	"os"
	"runtime/debug"
	"time"

	"github.com/xuri/excelize/v2"
	"verluma.local/excelize/internal"
)

// 只有应用并验证过共享字符串错误修复的构建才可交付。
const _ = excelize.CheckedSharedStringIO

func main() {
	// 崩溃时不得将含有工作簿数据的栈和参数输出给调用方。
	debug.SetTraceback("none")
	defer func() {
		if recover() != nil {
			os.Exit(2)
		}
	}()
	parent := os.Getppid()
	go func() {
		// 压缩、解压期间可能长时间没有管道 I/O。
		for range time.Tick(time.Second) {
			if os.Getppid() != parent {
				os.Exit(2)
			}
		}
	}()
	if !internal.Run(os.Args[1:], os.Stdin, os.Stdout, os.TempDir()) {
		os.Exit(1)
	}
}
