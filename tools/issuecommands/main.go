// Command issuecommands processes /claim, /unclaim, and /close comment commands
// on GitHub issues, preventing bot loops and verifying merged cross-referenced PRs.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type command string

const (
	commandClaim   command = "claim"
	commandUnclaim command = "unclaim"
	commandClose   command = "close"
)

var (
	unclaimPattern = regexp.MustCompile(`^\s*/unclaim(?:ed)?\s*$`)
	closePattern   = regexp.MustCompile(`^\s*/close\s*$`)
	claimPattern   = regexp.MustCompile(`(?:^|\s)/claim(?:\s|$)`)
)

func detectCommand(body string) command {
	switch {
	case unclaimPattern.MatchString(body):
		return commandUnclaim
	case closePattern.MatchString(body):
		return commandClose
	case claimPattern.MatchString(body):
		return commandClaim
	default:
		return ""
	}
}

type runner func(args ...string) (string, error)

func runGh(args ...string) (string, error) {
	cmd := exec.Command("gh", args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("gh %s: %s", strings.Join(args, " "), msg)
	}
	return strings.TrimSpace(stdout.String()), nil
}

type github struct {
	repo string
	run  runner
}

func newGitHub(repo string, run runner) *github {
	if run == nil {
		run = runGh
	}
	return &github{repo: repo, run: run}
}

type assignee struct {
	Login string `json:"login"`
}

type issueView struct {
	State     string     `json:"state"`
	Assignees []assignee `json:"assignees"`
}

func (g *github) issue(number int) (issueView, error) {
	out, err := g.run("issue", "view", strconv.Itoa(number), "--repo", g.repo, "--json", "state,assignees")
	if err != nil {
		return issueView{}, err
	}
	var view issueView
	if err := json.Unmarshal([]byte(out), &view); err != nil {
		return issueView{}, fmt.Errorf("decode issue #%d: %w", number, err)
	}
	return view, nil
}

func (g *github) comment(number int, body string) error {
	_, err := g.run("issue", "comment", strconv.Itoa(number), "--repo", g.repo, "--body", body)
	return err
}

func (g *github) addAssignee(number int, login string) error {
	_, err := g.run("issue", "edit", strconv.Itoa(number), "--repo", g.repo, "--add-assignee", login)
	return err
}

func (g *github) removeAssignee(number int, login string) error {
	_, err := g.run("issue", "edit", strconv.Itoa(number), "--repo", g.repo, "--remove-assignee", login)
	return err
}

func (g *github) close(number int, body string) error {
	_, err := g.run("issue", "close", strconv.Itoa(number), "--repo", g.repo, "--reason", "completed", "--comment", body)
	return err
}

type closeContext struct {
	State         string
	DefaultBranch string
	Assignees     []assignee
	PullRequests  []pullRequestView
}

type pullRequestView struct {
	Number     int
	State      string
	BaseBranch string
	MergedAt   string
	Author     string
	Repository string
}

const closeContextQuery = `
  query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
    repository(owner: $owner, name: $name) {
      defaultBranchRef {
        name
      }
      issue(number: $number) {
        state
        assignees(first: 20) {
          nodes {
            login
          }
        }
        timelineItems(first: 100, after: $endCursor, itemTypes: [CROSS_REFERENCED_EVENT]) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ... on CrossReferencedEvent {
              source {
                __typename
                ... on PullRequest {
                  number
                  state
                  baseRefName
                  mergedAt
                  author {
                    login
                  }
                  repository {
                    nameWithOwner
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`

type graphQLPage struct {
	Data struct {
		Repository *struct {
			DefaultBranchRef *struct {
				Name string `json:"name"`
			} `json:"defaultBranchRef"`
			Issue *struct {
				State     string `json:"state"`
				Assignees struct {
					Nodes []assignee `json:"nodes"`
				} `json:"assignees"`
				TimelineItems struct {
					PageInfo struct {
						HasNextPage bool   `json:"hasNextPage"`
						EndCursor   string `json:"endCursor"`
					} `json:"pageInfo"`
					Nodes []struct {
						Source *struct {
							TypeName    string `json:"__typename"`
							Number      int    `json:"number"`
							State       string `json:"state"`
							BaseRefName string `json:"baseRefName"`
							MergedAt    string `json:"mergedAt"`
							Author      *struct {
								Login string `json:"login"`
							} `json:"author"`
							Repository *struct {
								NameWithOwner string `json:"nameWithOwner"`
							} `json:"repository"`
						} `json:"source"`
					} `json:"nodes"`
				} `json:"timelineItems"`
			} `json:"issue"`
		} `json:"repository"`
	} `json:"data"`
}

func (g *github) closeContext(number int) (closeContext, error) {
	owner, name, ok := strings.Cut(g.repo, "/")
	if !ok || owner == "" || name == "" {
		return closeContext{}, fmt.Errorf("invalid repository %q", g.repo)
	}

	var ctx closeContext
	var cursor string
	for {
		args := []string{
			"api", "graphql",
			"-f", "query=" + closeContextQuery,
			"-f", "owner=" + owner,
			"-f", "name=" + name,
			"-F", "number=" + strconv.Itoa(number),
		}
		if cursor != "" {
			args = append(args, "-f", "endCursor="+cursor)
		}
		out, err := g.run(args...)
		if err != nil {
			return closeContext{}, err
		}
		var page graphQLPage
		if err := json.Unmarshal([]byte(out), &page); err != nil {
			return closeContext{}, fmt.Errorf("decode close context for #%d: %w", number, err)
		}
		repo := page.Data.Repository
		if repo == nil || repo.Issue == nil {
			return closeContext{}, fmt.Errorf("issue #%d not found in %s", number, g.repo)
		}
		if ctx.DefaultBranch == "" {
			if repo.DefaultBranchRef == nil || repo.DefaultBranchRef.Name == "" {
				return closeContext{}, fmt.Errorf("%s has no default branch", g.repo)
			}
			ctx = closeContext{
				State:         repo.Issue.State,
				DefaultBranch: repo.DefaultBranchRef.Name,
				Assignees:     repo.Issue.Assignees.Nodes,
			}
		}
		for _, node := range repo.Issue.TimelineItems.Nodes {
			src := node.Source
			if src == nil || src.TypeName != "PullRequest" {
				continue
			}
			pr := pullRequestView{
				Number:     src.Number,
				State:      src.State,
				BaseBranch: src.BaseRefName,
				MergedAt:   src.MergedAt,
			}
			if src.Author != nil {
				pr.Author = src.Author.Login
			}
			if src.Repository != nil {
				pr.Repository = src.Repository.NameWithOwner
			}
			ctx.PullRequests = append(ctx.PullRequests, pr)
		}
		pi := repo.Issue.TimelineItems.PageInfo
		if !pi.HasNextPage {
			return ctx, nil
		}
		if pi.EndCursor == "" {
			return closeContext{}, fmt.Errorf("timeline for #%d has next page without cursor", number)
		}
		cursor = pi.EndCursor
	}
}

type environment struct {
	number   int
	body     string
	user     string
	userType string
	repo     string
}

func environmentFromOS() (environment, error) {
	number, err := strconv.Atoi(strings.TrimSpace(os.Getenv("ISSUE_NUMBER")))
	if err != nil || number <= 0 {
		return environment{}, fmt.Errorf("invalid ISSUE_NUMBER %q", os.Getenv("ISSUE_NUMBER"))
	}
	env := environment{
		number:   number,
		body:     os.Getenv("COMMENT_BODY"),
		user:     os.Getenv("COMMENT_USER"),
		userType: os.Getenv("COMMENT_USER_TYPE"),
		repo:     os.Getenv("GITHUB_REPOSITORY"),
	}
	if env.user == "" {
		return environment{}, fmt.Errorf("COMMENT_USER is empty")
	}
	owner, name, ok := strings.Cut(env.repo, "/")
	if !ok || owner == "" || name == "" {
		return environment{}, fmt.Errorf("invalid GITHUB_REPOSITORY %q", env.repo)
	}
	return env, nil
}

func handle(env environment, gh *github) (string, error) {
	cmd := detectCommand(env.body)
	if cmd == "" {
		return "ignored", nil
	}
	if strings.EqualFold(env.userType, "Bot") || strings.HasSuffix(strings.ToLower(env.user), "[bot]") {
		return "ignored-bot", nil
	}
	switch cmd {
	case commandClaim:
		return claim(env, gh)
	case commandUnclaim:
		return unclaim(env, gh)
	default:
		return closeIssue(env, gh)
	}
}

func claim(env environment, gh *github) (string, error) {
	view, err := gh.issue(env.number)
	if err != nil {
		return "", err
	}
	if view.State != "OPEN" {
		return "closed", gh.comment(env.number, fmt.Sprintf("@%s，#%d 已关闭，无法认领。", env.user, env.number))
	}
	if len(view.Assignees) > 0 {
		if len(view.Assignees) == 1 && sameLogin(view.Assignees[0].Login, env.user) {
			return "already-claimed", gh.comment(env.number, fmt.Sprintf("@%s 你已认领 #%d，无需重复认领。", env.user, env.number))
		}
		names := make([]string, 0, len(view.Assignees))
		for _, a := range view.Assignees {
			names = append(names, "@"+a.Login)
		}
		return "already-claimed", gh.comment(env.number, fmt.Sprintf("@%s 该 Issue 已被认领：%s", env.user, strings.Join(names, ", ")))
	}
	if err := gh.addAssignee(env.number, env.user); err != nil {
		if cErr := gh.comment(env.number, fmt.Sprintf("@%s 无法自动将你设为 #%d 的认领人，请维护者手动指派。", env.user, env.number)); cErr != nil {
			return "", cErr
		}
		return "", fmt.Errorf("assign #%d to %s: %w", env.number, env.user, err)
	}
	return "claimed", gh.comment(env.number, fmt.Sprintf("@%s 已认领 #%d，可以开始处理。", env.user, env.number))
}

func unclaim(env environment, gh *github) (string, error) {
	view, err := gh.issue(env.number)
	if err != nil {
		return "", err
	}
	if view.State != "OPEN" {
		return "already-closed", nil
	}
	claimed := false
	for _, a := range view.Assignees {
		if sameLogin(a.Login, env.user) {
			claimed = true
			break
		}
	}
	if !claimed {
		return "not-assignee", gh.comment(env.number, fmt.Sprintf("@%s 你当前未认领 #%d，无法取消认领。", env.user, env.number))
	}
	if err := gh.removeAssignee(env.number, env.user); err != nil {
		return "", err
	}
	return "unclaimed", gh.comment(env.number, fmt.Sprintf("@%s 已取消认领 #%d，其他贡献者现在可以认领。", env.user, env.number))
}

func closeIssue(env environment, gh *github) (string, error) {
	ctx, err := gh.closeContext(env.number)
	if err != nil {
		return "", err
	}
	if ctx.State != "OPEN" {
		return "already-closed", nil
	}
	claimed := false
	for _, a := range ctx.Assignees {
		if sameLogin(a.Login, env.user) {
			claimed = true
			break
		}
	}
	if !claimed {
		return "not-assignee", gh.comment(env.number, fmt.Sprintf("@%s 只有当前认领人才能执行 `/close`。", env.user))
	}
	pr, ok := mergedPullRequest(ctx.PullRequests, env.user, env.repo, ctx.DefaultBranch)
	if !ok {
		return "no-merged-pull-request", gh.comment(env.number, fmt.Sprintf(
			"@%s 暂无法关闭 #%d：未找到由你提交、已合入 `%s` 且跨引用关联此 Issue 的 PR。",
			env.user, env.number, ctx.DefaultBranch))
	}
	return "closed", gh.close(env.number, fmt.Sprintf("@%s 关联 PR #%d 已合入，关闭 #%d。", env.user, pr.Number, env.number))
}

func mergedPullRequest(prs []pullRequestView, user, repo, defaultBranch string) (pullRequestView, bool) {
	var candidates []pullRequestView
	for _, pr := range prs {
		if pr.State != "MERGED" ||
			pr.Repository != repo ||
			pr.BaseBranch != defaultBranch ||
			!sameLogin(pr.Author, user) {
			continue
		}
		candidates = append(candidates, pr)
	}
	if len(candidates) == 0 {
		return pullRequestView{}, false
	}
	sort.Slice(candidates, func(i, j int) bool {
		return candidates[i].MergedAt > candidates[j].MergedAt
	})
	return candidates[0], true
}

func sameLogin(a, b string) bool {
	return a != "" && strings.EqualFold(a, b)
}

func main() {
	env, err := environmentFromOS()
	if err != nil {
		fmt.Fprintln(os.Stderr, "issuecommands:", err)
		os.Exit(1)
	}
	status, err := handle(env, newGitHub(env.repo, nil))
	if err != nil {
		fmt.Fprintln(os.Stderr, "issuecommands:", err)
		os.Exit(1)
	}
	fmt.Println("issuecommands:", status)
}
