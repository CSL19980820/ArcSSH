package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"text/template"
)

var caskTemplate = template.Must(template.New("cask").Parse(`cask "arcssh" do
  version "{{.Version}}"
  sha256 "{{.SHA256}}"

  url "https://github.com/{{.Repository}}/releases/download/v#{version}/ArcSSH-#{version}-macos-universal.dmg"
  name "{{.Name}}"
  desc "{{.Description}}"
  homepage "{{.Homepage}}"

  auto_updates true
  depends_on macos: ">= {{.MacOS}}"

  app "ArcSSH.app"
  binary "#{appdir}/ArcSSH.app/Contents/MacOS/arcssh-mcp"

  zap trash: "~/Library/Application Support/ArcSSH"
end
`))

type caskData struct {
	Version     string
	SHA256      string
	Repository  string
	Name        string
	Description string
	Homepage    string
	MacOS       string
}

func renderCask(version string, files downloads) string {
	var buf bytes.Buffer
	if err := caskTemplate.Execute(&buf, caskData{
		Version:     version,
		SHA256:      files.dmgUniversal.sum,
		Repository:  repository,
		Name:        appName,
		Description: description,
		Homepage:    homepage,
		MacOS:       macOSMinimum,
	}); err != nil {
		panic(fmt.Sprintf("packages: rendering cask: %v", err))
	}
	return buf.String()
}

func validateCask(cask, wantVersion string) error {
	for _, needle := range []string{
		`cask "arcssh" do`,
		fmt.Sprintf(`version "%s"`, wantVersion),
		`url "https://github.com/` + repository + `/releases/download/v#{version}/ArcSSH-#{version}-macos-universal.dmg"`,
		`app "ArcSSH.app"`,
		"end",
	} {
		if !strings.Contains(cask, needle) {
			return fmt.Errorf("rendered cask missing %q", needle)
		}
	}
	if strings.Contains(cask, ".zip") {
		return errors.New("homebrew cask must install notarized .dmg rather than .zip")
	}
	return nil
}

type scoopManifest struct {
	Version      string                  `json:"version"`
	Description  string                  `json:"description"`
	Homepage     string                  `json:"homepage"`
	License      string                  `json:"license"`
	Architecture map[string]scoopPackage `json:"architecture"`
	Bin          [][]string              `json:"bin"`
	Shortcuts    [][]string              `json:"shortcuts"`
	Persist      string                  `json:"persist"`
	Checkver     scoopCheckver           `json:"checkver"`
	Autoupdate   scoopAutoupdate         `json:"autoupdate"`
}

type scoopPackage struct {
	URL  string `json:"url"`
	Hash string `json:"hash"`
}

type scoopCheckver struct {
	GitHub string `json:"github"`
}

type scoopAutoupdate struct {
	Architecture map[string]scoopUpdate `json:"architecture"`
	Hash         scoopHash              `json:"hash"`
}

type scoopUpdate struct {
	URL string `json:"url"`
}

type scoopHash struct {
	URL  string `json:"url"`
	Find string `json:"find"`
}

func downloadURL(version, file string) string {
	return "https://github.com/" + repository + "/releases/download/v" + version + "/" + file
}

func renderManifest(version string, files downloads) ([]byte, error) {
	manifest := scoopManifest{
		Version:     version,
		Description: description,
		Homepage:    homepage,
		License:     license,
		Architecture: map[string]scoopPackage{
			"64bit": {URL: downloadURL(version, files.zipAMD64.name), Hash: files.zipAMD64.sum},
			"arm64": {URL: downloadURL(version, files.zipARM64.name), Hash: files.zipARM64.sum},
		},
		Bin: [][]string{
			{"ArcSSH.exe", "arcssh"},
			{"arcssh-mcp.exe", "arcssh-mcp"},
		},
		Shortcuts: [][]string{{"ArcSSH.exe", appName}},
		Persist:   "data",
		Checkver:  scoopCheckver{GitHub: "https://github.com/" + repository},
		Autoupdate: scoopAutoupdate{
			Architecture: map[string]scoopUpdate{
				"64bit": {URL: "https://github.com/" + repository + "/releases/download/v$version/ArcSSH-$version-windows-amd64.zip"},
				"arm64": {URL: "https://github.com/" + repository + "/releases/download/v$version/ArcSSH-$version-windows-arm64.zip"},
			},
			Hash: scoopHash{
				URL:  "https://github.com/" + repository + "/releases/download/v$version/SHA256SUMS.txt",
				Find: "$basename",
			},
		},
	}
	body, err := json.MarshalIndent(manifest, "", "    ")
	if err != nil {
		return nil, err
	}
	return append(body, '\n'), nil
}

func validateManifest(raw []byte, wantVersion string) error {
	var m scoopManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return fmt.Errorf("invalid scoop JSON: %w", err)
	}
	if m.Version != wantVersion {
		return fmt.Errorf("manifest version %q != %q", m.Version, wantVersion)
	}
	if m.Persist != "data" {
		return fmt.Errorf("manifest persist=%q, want \"data\"", m.Persist)
	}
	for _, arch := range []string{"64bit", "arm64"} {
		pkg, ok := m.Architecture[arch]
		if !ok || pkg.URL == "" || len(pkg.Hash) != 64 {
			return fmt.Errorf("manifest missing valid %s architecture package", arch)
		}
	}
	return nil
}
