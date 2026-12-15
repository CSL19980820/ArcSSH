package completion

import (
	"slices"
	"testing"
)

func candidateTexts(res Result) []string {
	out := make([]string, len(res.Candidates))
	for i, c := range res.Candidates {
		out[i] = c.Text
	}
	return out
}

func TestBuiltinSubcommandsFlagsAndEnumValues(t *testing.T) {
	cat := BuiltinCatalog()

	// Root completion
	res := Complete(cat, "sys")
	if !slices.Contains(candidateTexts(res), "systemctl") {
		t.Fatalf("expected systemctl root match, got %v", candidateTexts(res))
	}

	// Subcommand drill-down
	res = Complete(cat, "git ch")
	if !slices.Contains(candidateTexts(res), "checkout") {
		t.Fatalf("expected git checkout subcommand, got %v", candidateTexts(res))
	}

	// Persistent flag value completion (--output= and -o )
	res = Complete(cat, "kubectl get pods -o ")
	if got := candidateTexts(res); !slices.Contains(got, "yaml") || !slices.Contains(got, "json") {
		t.Fatalf("expected yaml/json output values, got %v", got)
	}
	res = Complete(cat, "kubectl get pods --output=y")
	if got := candidateTexts(res); !slices.Equal(got, []string{"yaml"}) {
		t.Fatalf("expected [yaml], got %v", got)
	}
	if res.Candidates[0].Insert != "aml" {
		t.Fatalf("expected insert suffix 'aml', got %q", res.Candidates[0].Insert)
	}

	// Model adapter conversion
	items, suppressed := CompleteForTerminal("docker compose u")
	if suppressed || len(items) == 0 || items[0].Label != "up" || items[0].InsertText != "p" {
		t.Fatalf("unexpected model completion items: suppressed=%v items=%+v", suppressed, items)
	}
}

func TestWrapperPassThroughSudoEnvTimeoutWatchXargs(t *testing.T) {
	cat := BuiltinCatalog()

	// 1. sudo with -u <user> passes through to wrapped command and its flags
	res := Complete(cat, "sudo -u root docker ps --al")
	if res.Suppressed || !slices.Equal(candidateTexts(res), []string{"--all"}) {
		t.Fatalf("sudo -u pass-through failed: suppressed=%v got=%v", res.Suppressed, candidateTexts(res))
	}

	// 2. sudo -e enters file-editing mode, stopping command pass-through
	res = Complete(cat, "sudo -e git ")
	if len(res.Candidates) != 0 {
		t.Fatalf("sudo -e must not treat file args as wrapped command: got=%v", candidateTexts(res))
	}

	// 3. Nested wrappers: env assignments + timeout duration + systemctl subcommand
	res = Complete(cat, "env LC_ALL=C FOO=bar timeout -s TERM 30 systemctl rest")
	if res.Suppressed || !slices.Contains(candidateTexts(res), "restart") {
		t.Fatalf("env+timeout pass-through failed: suppressed=%v got=%v", res.Suppressed, candidateTexts(res))
	}

	// 4. watch -n 2 passes through to wrapped command
	res = Complete(cat, "watch -n 2 ss --list")
	if res.Suppressed || !slices.Equal(candidateTexts(res), []string{"--listening"}) {
		t.Fatalf("watch pass-through failed: suppressed=%v got=%v", res.Suppressed, candidateTexts(res))
	}

	// 5. xargs -0 passes through to wrapped command
	res = Complete(cat, "xargs -0 grep --ignore")
	if res.Suppressed || !slices.Equal(candidateTexts(res), []string{"--ignore-case"}) {
		t.Fatalf("xargs pass-through failed: suppressed=%v got=%v", res.Suppressed, candidateTexts(res))
	}

	// 6. Completing wrapped root command immediately after wrapper
	res = Complete(cat, "sudo kubec")
	if res.Suppressed || !slices.Equal(candidateTexts(res), []string{"kubectl"}) {
		t.Fatalf("wrapped command root completion failed: suppressed=%v got=%v", res.Suppressed, candidateTexts(res))
	}
}

func TestSuppressionOnUnsafeOrUnknownSyntax(t *testing.T) {
	cat := BuiltinCatalog()
	for _, line := range []string{
		"git status | grep ",
		"git commit -m 'hi",
		" git status",
		"git  status",
		"docker -xyz ",
		"docker --unknown-opt ",
	} {
		res := Complete(cat, line)
		if !res.Suppressed {
			t.Fatalf("expected Suppressed=true for %q, got %+v", line, res)
		}
	}
}
