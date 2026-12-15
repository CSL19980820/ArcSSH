package cmdhist

// Screen abstracts the visible terminal grid so Recorder can verify that typed
// keystrokes were actually echoed back on screen (preventing blind password capture).
type Screen interface {
	Cursor() (x, y int)
	Alt() bool
	Scrolled() bool
	Wrapped(y int) bool
	Span(y, from, to int, trim bool) string
}
