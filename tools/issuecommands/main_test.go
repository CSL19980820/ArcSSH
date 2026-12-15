package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

const testRepo = "CSL19980820/ArcSSH"

func TestDetectCommand(t *testing.T) {
	tests := []struct {
		body string
		want command
	}{
		{"/claim", commandClaim},
		{"I would like to /claim this task", commandClaim},
		{"Looks good\n/claim", commandClaim},
		{"/unclaim", commandUnclaim},
		{"/unclaimed", commandUnclaim},
		{"/close", commandClose},
		{"claim", ""},
		{"/claims", ""},
		{"/unclaim later", ""},
		{"/close now", ""},
		{"", ""},
	}
	for _, tc := range tests {
		if got := detectCommand(tc.body); got != tc.want {
			t.Errorf("detectCommand(%q) = %q, want %q", tc.body, got, tc.want)
		}
	}
}

type fakeGH struct {
	calls   [][]string
	respond func(args []string) (string, error)
}

func newFakeGH(respond func(args []string) (string, error)) (*github, *fakeGH) {
	f := &fakeGH{respond: respond}
	return newGitHub(testRepo, func(args ...string) (string, error) {
		f.calls = append(f.calls, args)
		return f.respond(args)
	}), f
}

func (f *fakeGH) called(parts ...string) bool {
	for _, c := range f.calls {
		ok := true
		for _, p := range parts {
			if !slices.Contains(c, p) {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

func issueEnv(body, user string) environment {
	return environment{number: 19, body: body, user: user, userType: "User", repo: testRepo}
}

func issueJSON(state string, logins ...string) string {
	assignees := make([]map[string]string, 0, len(logins))
	for _, l := range logins {
		assignees = append(assignees, map[string]string{"login": l})
	}
	raw, _ := json.Marshal(map[string]any{"state": state, "assignees": assignees})
	return string(raw)
}

func TestClaimAndUnclaim(t *testing.T) {
	gh, f := newFakeGH(func(args []string) (string, error) {
		if args[0] == "issue" && args[1] == "view" {
			return issueJSON("OPEN"), nil
		}
		return "", nil
	})
	st, err := handle(issueEnv("/claim", "alice"), gh)
	if err != nil || st != "claimed" || !f.called("issue", "edit", "19", "--add-assignee", "alice") {
		t.Fatalf("claim failed: st=%q err=%v calls=%v", st, err, f.calls)
	}

	gh2, f2 := newFakeGH(func(args []string) (string, error) {
		if args[0] == "issue" && args[1] == "view" {
			return issueJSON("OPEN", "bob"), nil
		}
		return "", nil
	})
	st, err = handle(issueEnv("/claim", "alice"), gh2)
	if err != nil || st != "already-claimed" || f2.called("--add-assignee") {
		t.Fatalf("conflict claim unexpected: st=%q err=%v calls=%v", st, err, f2.calls)
	}

	gh3, f3 := newFakeGH(func(args []string) (string, error) {
		if args[0] == "issue" && args[1] == "view" {
			return issueJSON("OPEN", "alice"), nil
		}
		return "", nil
	})
	st, err = handle(issueEnv("/unclaim", "alice"), gh3)
	if err != nil || st != "unclaimed" || !f3.called("issue", "edit", "19", "--remove-assignee", "alice") {
		t.Fatalf("unclaim failed: st=%q err=%v calls=%v", st, err, f3.calls)
	}
}

func prSource(number int, state, base, mergedAt, author, repo string) string {
	return fmt.Sprintf(
		`{"__typename":"PullRequest","number":%d,"state":%q,"baseRefName":%q,"mergedAt":%q,"author":{"login":%q},"repository":{"nameWithOwner":%q}}`,
		number, state, base, mergedAt, author, repo)
}

func closeGraphQL(state, defBranch string, assignees, sources []string, hasNext bool, cursor string) string {
	var aNodes, tNodes []string
	for _, l := range assignees {
		aNodes = append(aNodes, fmt.Sprintf(`{"login":%q}`, l))
	}
	for _, s := range sources {
		tNodes = append(tNodes, `{"source":`+s+`}`)
	}
	return fmt.Sprintf(
		`{"data":{"repository":{"defaultBranchRef":{"name":%q},"issue":{"state":%q,"assignees":{"nodes":[%s]},"timelineItems":{"pageInfo":{"hasNextPage":%t,"endCursor":%q},"nodes":[%s]}}}}}`,
		defBranch, state, strings.Join(aNodes, ","), hasNext, cursor, strings.Join(tNodes, ","))
}

func TestCloseRequiresMergedCrossReferencedPR(t *testing.T) {
	t.Run("closes with paginated merged PR", func(t *testing.T) {
		gh, f := newFakeGH(func(args []string) (string, error) {
			if args[0] == "api" && args[1] == "graphql" {
				if slices.Contains(args, "endCursor=NEXT") {
					return closeGraphQL("OPEN", "master", []string{"alice"},
						[]string{prSource(88, "MERGED", "master", "2026-12-15T04:00:00Z", "alice", testRepo)}, false, ""), nil
				}
				return closeGraphQL("OPEN", "master", []string{"alice"}, nil, true, "NEXT"), nil
			}
			return "", nil
		})
		st, err := handle(issueEnv("/close", "alice"), gh)
		if err != nil || st != "closed" || !f.called("issue", "close", "19") {
			t.Fatalf("close failed: st=%q err=%v calls=%v", st, err, f.calls)
		}
	})

	for _, tc := range []struct {
		name string
		src  string
	}{
		{"open PR", prSource(88, "OPEN", "master", "", "alice", testRepo)},
		{"wrong base branch", prSource(88, "MERGED", "dev", "2026-12-15T04:00:00Z", "alice", testRepo)},
		{"fork repository PR", prSource(88, "MERGED", "master", "2026-12-15T04:00:00Z", "alice", "someone/ArcSSH")},
		{"other author PR", prSource(88, "MERGED", "master", "2026-12-15T04:00:00Z", "bob", testRepo)},
	} {
		t.Run("blocks "+tc.name, func(t *testing.T) {
			gh, f := newFakeGH(func(args []string) (string, error) {
				if args[0] == "api" && args[1] == "graphql" {
					return closeGraphQL("OPEN", "master", []string{"alice"}, []string{tc.src}, false, ""), nil
				}
				return "", nil
			})
			st, err := handle(issueEnv("/close", "alice"), gh)
			if err != nil || st != "no-merged-pull-request" || f.called("issue", "close") {
				t.Fatalf("unexpected close behavior: st=%q err=%v calls=%v", st, err, f.calls)
			}
		})
	}
}

func TestBotLoopGuard(t *testing.T) {
	for _, env := range []environment{
		{number: 1, body: "/claim", user: "github-actions", userType: "Bot", repo: testRepo},
		{number: 1, body: "/close", user: "arcssh-bot[bot]", userType: "User", repo: testRepo},
	} {
		gh, f := newFakeGH(func(args []string) (string, error) { return "", nil })
		st, err := handle(env, gh)
		if err != nil || st != "ignored-bot" || len(f.calls) != 0 {
			t.Fatalf("bot guard failed for %+v: st=%q err=%v calls=%v", env, st, err, f.calls)
		}
	}
}
