//go:build !windows

package main

type trayHostItem struct {
	ID    string
	Label string
}

type traySnapshot struct {
	WindowHidden bool
	ActiveCount  int
	CloseToTray  bool
	QuickHosts   []trayHostItem
	Tooltip      string
}

type trayCallbacks struct {
	Snapshot        func() traySnapshot
	ShowWindow      func()
	HideWindow      func()
	QuickConnect    func()
	CommandPalette  func()
	NewHost         func()
	ConnectHost     func(hostID string)
	DisconnectAll   func()
	OpenSettings    func()
	OpenDataDir     func()
	ToggleCloseTray func()
	OnGlobalHotkey  func()
	Quit            func()
}

type systemTray struct{}

func startSystemTray(_ []byte, _ trayCallbacks) *systemTray { return nil }
func (*systemTray) UpdateTooltip(string)                    {}
func (*systemTray) SetGlobalHotkey(string) error            { return nil }
func (*systemTray) Close()                                  {}

func isWindowRectVisible(x, y, width, height int) bool {
	if width < 400 || height < 300 {
		return false
	}
	return x >= -3200 && x <= 7680 && y >= -1800 && y <= 4320
}
