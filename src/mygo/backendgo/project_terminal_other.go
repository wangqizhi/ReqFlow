//go:build !windows && !darwin

package backendgo

import "errors"

func openProjectTerminal(root, cli string, full bool) error {
	return errors.New("系统 CLI 终端目前仅支持 Windows 与 macOS")
}
