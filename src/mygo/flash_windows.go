//go:build windows

package main

import (
	"syscall"
	"unsafe"

	"github.com/egoist/mygo"
)

// Win32 FLASHWINFO 结构体（含 64 位对齐：cbSize + hwnd + dwFlags + uCount + dwTimeout）
type flashWindowInfo struct {
	Size    uint32
	Window  uintptr
	Flags   uint32
	Count   uint32
	Timeout uint32
}

const (
	flashwStop      = 0x00000000
	flashwAll       = 0x00000003 // FLASHW_CAPTION | FLASHW_TRAY
	flashwTimerNoFg = 0x0000000C // FLASHW_TIMERNOFG：持续闪烁直到窗口切到前台
)

var (
	flashUser32            = syscall.NewLazyDLL("user32.dll")
	procFlashWindowEx      = flashUser32.NewProc("FlashWindowEx")
	procFlashIsIconic      = flashUser32.NewProc("IsIconic")
	procFlashGetForeground = flashUser32.NewProc("GetForegroundWindow")
)

func shouldFlashWindow(w *mygo.Window, hwnd uintptr) bool {
	if w == nil || hwnd == 0 {
		return false
	}
	if w.IsMinimized() {
		return true
	}
	if iconic, _, _ := procFlashIsIconic.Call(hwnd); iconic != 0 {
		return true
	}
	if !w.IsFocused() {
		return true
	}
	if fg, _, _ := procFlashGetForeground.Call(); fg != 0 && fg != hwnd {
		return true
	}
	return false
}

// REQ-394：任务完成且主窗口最小化或不在前台时闪烁 Windows 任务栏图标，切回前台自动停止。
func flashTaskbarWindow(w *mygo.Window) bool {
	var flashed bool
	mygo.RunOnMain(func() {
		if w == nil || w.IsDestroyed() {
			return
		}
		hwnd := w.NativeHandle()
		if !shouldFlashWindow(w, hwnd) {
			return
		}
		info := flashWindowInfo{
			Window: hwnd,
			Flags:  flashwAll | flashwTimerNoFg,
		}
		info.Size = uint32(unsafe.Sizeof(info))
		procFlashWindowEx.Call(uintptr(unsafe.Pointer(&info)))
		flashed = true
	})
	return flashed
}

// REQ-394：窗口恢复或激活时显式停止任务栏闪烁。
func stopFlashTaskbarWindow(w *mygo.Window) {
	mygo.RunOnMain(func() {
		if w == nil || w.IsDestroyed() {
			return
		}
		hwnd := w.NativeHandle()
		if hwnd == 0 {
			return
		}
		info := flashWindowInfo{
			Window: hwnd,
			Flags:  flashwStop,
		}
		info.Size = uint32(unsafe.Sizeof(info))
		procFlashWindowEx.Call(uintptr(unsafe.Pointer(&info)))
	})
}
