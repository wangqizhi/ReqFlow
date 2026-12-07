//go:build windows

package main

import (
	"testing"
	"unsafe"
)

func TestFlashWindowInfoSize(t *testing.T) {
	var info flashWindowInfo
	expected := uintptr(20)
	if unsafe.Sizeof(uintptr(0)) == 8 {
		expected = 32
	}
	if got := unsafe.Sizeof(info); got != expected {
		t.Fatalf("unexpected FLASHWINFO size: got %d, want %d", got, expected)
	}
	if flashwAll|flashwTimerNoFg != 0x0F {
		t.Fatalf("unexpected flash flags: %#x", flashwAll|flashwTimerNoFg)
	}
}
