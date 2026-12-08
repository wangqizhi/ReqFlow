package backendgo

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

func cleanVersion(value any) string {
	text, ok := value.(string)
	text = strings.TrimSpace(text)
	if !ok || text == "" || len([]rune(text)) > 100 || strings.ContainsAny(text, "\r\n") {
		return ""
	}
	return text
}

func versionComponents(value any) map[string]any {
	components := map[string]any{}
	for name, raw := range coreMap(value) {
		if cleanVersion(name) == "" {
			continue
		}
		if component, ok := raw.(map[string]any); ok {
			raw = component["version"]
		}
		if version := cleanVersion(raw); version != "" {
			components[name] = version
		}
	}
	return components
}

func splitProjectVersionSource(root, source string) (file, selector string, selected bool) {
	if source == "" {
		source = "VERSION"
	}
	file, selector, selected = strings.Cut(source, "#")
	if !filepath.IsAbs(root) || file == "" || filepath.IsAbs(file) || filepath.VolumeName(file) != "" || strings.Contains(strings.ReplaceAll(file, "\\", "/"), "..") {
		return "", "", false
	}
	return file, selector, selected
}

// A configured source may select a JSON field, e.g. release-versions.json#components.frontend.
// Components are captured at completion so later releases cannot change verification requirements.
func readProjectVersions(root, source string) (string, map[string]any) {
	empty := map[string]any{}
	file, selector, selected := splitProjectVersionSource(root, source)
	if file == "" {
		return "", empty
	}
	raw, err := os.ReadFile(filepath.Join(root, file))
	if err != nil {
		return "", empty
	}
	text := strings.TrimSpace(strings.TrimPrefix(string(raw), "\ufeff"))
	var value any
	if json.Unmarshal([]byte(text), &value) != nil {
		if selected || strings.HasPrefix(text, "{") || strings.HasPrefix(text, "[") {
			return "", empty
		}
		return cleanVersion(text), empty
	}
	if selected {
		if selector == "" {
			return "", empty
		}
		for _, key := range strings.Split(selector, ".") {
			value = coreMap(value)[key]
		}
	}
	if manifest, ok := value.(map[string]any); ok {
		return cleanVersion(manifest["version"]), versionComponents(manifest["components"])
	}
	return cleanVersion(value), empty
}

func publishVersionStatus(ctx context.Context, root, source string, checkGit bool) (map[string]any, error) {
	file, _, _ := splitProjectVersionSource(root, source)
	if file == "" {
		return nil, errors.New("版本号定位文件路径无效")
	}
	fingerprint := ""
	full, err := DesktopSafePath(root, file)
	if err == nil {
		info, statErr := os.Stat(full)
		if statErr != nil {
			return nil, statErr
		}
		if !info.Mode().IsRegular() {
			return nil, errors.New("无法读取版本号定位文件")
		}
		raw, readErr := os.ReadFile(full)
		if readErr != nil {
			return nil, readErr
		}
		fingerprint = versionFileFingerprint(raw)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	result := map[string]any{"fingerprint": fingerprint}
	if checkGit {
		path := filepath.ToSlash(filepath.Clean(file))
		status, gitErr := desktopGitRun(ctx, []string{"--no-optional-locks", "--literal-pathspecs", "status", "--porcelain", "--untracked-files=all", "--", path}, root)
		if gitErr == nil {
			base := ""
			if status != "" {
				base = "HEAD"
			} else if diff, _ := desktopGitRun(ctx, []string{"--literal-pathspecs", "diff", "--name-only", "@{upstream}...HEAD", "--", path}, root); diff != "" {
				commit, _ := desktopGitRun(ctx, []string{"merge-base", "@{upstream}", "HEAD"}, root)
				base = strings.TrimSpace(commit)
			}
			if base != "" {
				// Preserve the pre-change version even if publishing commits the file before a script fails.
				prior, showErr := desktopGitRun(ctx, []string{"show", base + ":./" + path}, root)
				if showErr == nil {
					result["gitBaseline"] = versionFileFingerprint([]byte(prior))
				} else {
					result["gitBaseline"] = ""
				}
			}
		}
	}
	return desktopOK(result), nil
}

func versionFileFingerprint(raw []byte) string {
	digest := sha256.Sum256(bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n")))
	return hex.EncodeToString(digest[:])
}

func (s *WorkspaceService) projectVersions(project string) (string, map[string]any) {
	r, err := s.localService().Get()
	if err != nil {
		return "", map[string]any{}
	}
	p := coreFind(coreList(coreMap(r["state"])["projects"]), project)
	return readProjectVersions(coreString(p["dir"]), coreString(p["versionFile"]))
}
