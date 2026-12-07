//go:build !windows

package main

import "github.com/egoist/mygo"

func flashTaskbarWindow(_ *mygo.Window) bool { return false }

func stopFlashTaskbarWindow(_ *mygo.Window) {}
