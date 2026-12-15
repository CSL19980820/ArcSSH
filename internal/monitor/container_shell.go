package monitor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"golang.org/x/crypto/ssh"
)

var (
	ErrNoContainerRuntime = errors.New("monitor: neither docker, podman nor nerdctl is installed")
	ErrNoContainerShell   = errors.New("monitor: no supported shell (sh, bash, ash) found in container")

	containerHexIDRe      = regexp.MustCompile(`^[0-9a-fA-F]{12,64}$`)
	containerPlainShellRe = regexp.MustCompile(`^[A-Za-z0-9._/+:-]{1,64}$`)
)

const (
	containerCmdFull8   = `%s ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.State}}|{{.Ports}}|{{.Networks}}|{{json .Labels}}' 2>&1`
	containerCmdPorts7  = `%s ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.State}}|{{.Ports}}|{{.Labels}}' 2>&1`
	containerCmdStd6    = `%s ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.State}}|{{.Ports}}' 2>&1`
	containerCmdLegacy4 = `%s ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}' 2>&1`
	containerCmdNerdctl = `nerdctl ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}|{{.Label "nerdctl/networks"}}' 2>&1`
)

// OpsRunner abstracts remote command execution so container tooling, runtime probes,
// and shell builders can be tested both over SSH and deterministically in unit tests.
type OpsRunner interface {
	RunCommand(ctx context.Context, cmd string) ([]byte, error)
}

type sshOpsRunner struct {
	client *ssh.Client
}

func (r sshOpsRunner) RunCommand(ctx context.Context, cmd string) ([]byte, error) {
	return run(ctx, r.client, cmd)
}

func normalizeContainerRuntime(rt string) string {
	switch strings.ToLower(strings.TrimSpace(rt)) {
	case "docker", "podman", "nerdctl":
		return strings.ToLower(strings.TrimSpace(rt))
	default:
		return "docker"
	}
}

func missingContainerRuntimeErr(output []byte) bool {
	s := strings.ToLower(string(output))
	return strings.Contains(s, "command not found") ||
		strings.Contains(s, "not found") ||
		strings.Contains(s, "no such file or directory")
}

func missingTemplateField(output []byte, field string) bool {
	s := string(output)
	return strings.Contains(s, "can't evaluate field "+field) ||
		strings.Contains(s, "Template parsing error") && strings.Contains(s, field)
}

func templateFieldError(output []byte) bool {
	s := string(output)
	return strings.Contains(s, "Template parsing error") ||
		strings.Contains(s, "can't evaluate field") ||
		strings.Contains(s, "not defined") ||
		strings.Contains(s, "function \"")
}

// ListContainersWithRunner detects docker, podman, or nerdctl on the target host and lists
// containers with progressive template fallback for legacy Docker/Podman/nerdctl versions.
func ListContainersWithRunner(ctx context.Context, runner OpsRunner) ([]ContainerInfo, error) {
	if runner == nil {
		return nil, errors.New("monitor: command runner is nil")
	}
	probeOut, err := runner.RunCommand(ctx, `for rt in docker podman nerdctl; do if command -v "$rt" >/dev/null 2>&1; then printf '%s\n' "$rt"; break; fi; done`)
	if err != nil && len(probeOut) == 0 {
		return nil, err
	}
	rt := strings.TrimSpace(string(probeOut))
	if rt == "" {
		return []ContainerInfo{}, nil
	}
	return ListContainersForRuntime(ctx, runner, rt)
}

// ListContainersForRuntime executes progressively degraded ps templates for runtimeName
// ("docker", "podman", or "nerdctl").
func ListContainersForRuntime(ctx context.Context, runner OpsRunner, runtimeName string) ([]ContainerInfo, error) {
	rt := normalizeContainerRuntime(runtimeName)
	if rt == "nerdctl" {
		out, err := runner.RunCommand(ctx, containerCmdNerdctl)
		if err != nil && templateFieldError(out) {
			out, err = runner.RunCommand(ctx, fmt.Sprintf(containerCmdLegacy4, "nerdctl"))
			if err == nil {
				return parseNerdctlLegacyContainers(out), nil
			}
		}
		if err != nil {
			if missingContainerRuntimeErr(out) {
				return nil, ErrNoContainerRuntime
			}
			return nil, wrapContainerCmdErr(out, err)
		}
		return ParseNerdctlContainers(string(out)), nil
	}

	out, err := runner.RunCommand(ctx, fmt.Sprintf(containerCmdFull8, rt))
	if err == nil {
		return parseContainersWithMode(string(out), rt, "full8"), nil
	}
	if missingTemplateField(out, "Networks") || strings.Contains(string(out), `function "json" not defined`) {
		out, err = runner.RunCommand(ctx, fmt.Sprintf(containerCmdPorts7, rt))
		if err == nil {
			return parseContainersWithMode(string(out), rt, "ports7"), nil
		}
	}
	if missingTemplateField(out, "Ports") || missingTemplateField(out, "Labels") || strings.Contains(string(out), `function "json" not defined`) {
		out, err = runner.RunCommand(ctx, fmt.Sprintf(containerCmdStd6, rt))
		if err == nil {
			return parseContainersWithMode(string(out), rt, "std6"), nil
		}
	}
	if missingTemplateField(out, "State") || templateFieldError(out) {
		out, err = runner.RunCommand(ctx, fmt.Sprintf(containerCmdLegacy4, rt))
		if err == nil {
			return parseContainersWithMode(string(out), rt, "legacy4"), nil
		}
	}
	if missingContainerRuntimeErr(out) {
		return nil, ErrNoContainerRuntime
	}
	return nil, wrapContainerCmdErr(out, err)
}

func wrapContainerCmdErr(out []byte, err error) error {
	line, _, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
	if line != "" {
		return fmt.Errorf("%w: %s", err, line)
	}
	return err
}

// ParseNerdctlContainers parses nerdctl ps output (8-column compose/network labels,
// or 4-column legacy format).
func ParseNerdctlContainers(raw string) []ContainerInfo {
	var out []ContainerInfo
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.SplitN(line, "|", 8)
		if len(cols) == 8 {
			status := strings.TrimSpace(cols[3])
			out = append(out, ContainerInfo{
				ID:             strings.TrimSpace(cols[0]),
				Name:           strings.TrimSpace(cols[1]),
				Image:          strings.TrimSpace(cols[2]),
				Status:         status,
				State:          stateFromContainerStatus(status),
				Ports:          strings.TrimSpace(cols[4]),
				ComposeProject: strings.TrimSpace(cols[5]),
				ComposeService: strings.TrimSpace(cols[6]),
				Networks:       nerdctlNetworkNames(cols[7]),
				Runtime:        "nerdctl",
			})
			continue
		}
		if len(cols) == 4 {
			status := strings.TrimSpace(cols[3])
			out = append(out, ContainerInfo{
				ID:      strings.TrimSpace(cols[0]),
				Name:    strings.TrimSpace(cols[1]),
				Image:   strings.TrimSpace(cols[2]),
				Status:  status,
				State:   stateFromContainerStatus(status),
				Runtime: "nerdctl",
			})
		}
	}
	sortContainersRunningFirst(out)
	return out
}

func parseNerdctlLegacyContainers(raw []byte) []ContainerInfo {
	var out []ContainerInfo
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.SplitN(line, "|", 4)
		if len(cols) != 4 {
			continue
		}
		status := strings.TrimSpace(cols[3])
		out = append(out, ContainerInfo{
			ID:      strings.TrimSpace(cols[0]),
			Name:    strings.TrimSpace(cols[1]),
			Image:   strings.TrimSpace(cols[2]),
			Status:  status,
			State:   stateFromContainerStatus(status),
			Runtime: "nerdctl",
		})
	}
	sortContainersRunningFirst(out)
	return out
}

func nerdctlNetworkNames(label string) string {
	label = strings.TrimSpace(label)
	if label == "" || label == "<no value>" {
		return ""
	}
	var names []string
	if err := json.Unmarshal([]byte(label), &names); err != nil {
		return ""
	}
	clean := names[:0]
	for _, n := range names {
		if n = strings.TrimSpace(n); n != "" {
			clean = append(clean, n)
		}
	}
	return strings.Join(clean, ", ")
}

func stateFromContainerStatus(status string) string {
	s := strings.ToLower(strings.TrimSpace(status))
	switch {
	case strings.HasPrefix(s, "up"):
		if strings.Contains(s, "(paused)") {
			return "paused"
		}
		return "running"
	case strings.HasPrefix(s, "exited"):
		return "exited"
	case strings.HasPrefix(s, "created"):
		return "created"
	case strings.HasPrefix(s, "restarting"):
		return "restarting"
	case strings.HasPrefix(s, "dead"):
		return "dead"
	case strings.HasPrefix(s, "removing"):
		return "removing"
	case strings.HasPrefix(s, "paused"):
		return "paused"
	default:
		return "unknown"
	}
}

func parseContainersWithMode(raw, runtimeName, mode string) []ContainerInfo {
	if runtimeName == "nerdctl" {
		return ParseNerdctlContainers(raw)
	}
	var out []ContainerInfo
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		switch mode {
		case "full8":
			cols := strings.SplitN(line, "|", 8)
			if len(cols) == 8 {
				project, service := parseComposeLabels(cols[7])
				out = append(out, ContainerInfo{
					ID:             strings.TrimSpace(cols[0]),
					Name:           strings.TrimSpace(cols[1]),
					Image:          strings.TrimSpace(cols[2]),
					Status:         strings.TrimSpace(cols[3]),
					State:          strings.TrimSpace(cols[4]),
					Ports:          strings.TrimSpace(cols[5]),
					Networks:       strings.TrimSpace(cols[6]),
					ComposeProject: project,
					ComposeService: service,
					Runtime:        runtimeName,
				})
				continue
			}
		case "ports7":
			cols := strings.SplitN(line, "|", 7)
			if len(cols) == 7 {
				project, service := parseComposeLabels(cols[6])
				out = append(out, ContainerInfo{
					ID:             strings.TrimSpace(cols[0]),
					Name:           strings.TrimSpace(cols[1]),
					Image:          strings.TrimSpace(cols[2]),
					Status:         strings.TrimSpace(cols[3]),
					State:          strings.TrimSpace(cols[4]),
					Ports:          strings.TrimSpace(cols[5]),
					ComposeProject: project,
					ComposeService: service,
					Runtime:        runtimeName,
				})
				continue
			}
		case "legacy4":
			cols := strings.SplitN(line, "|", 4)
			if len(cols) == 4 {
				status := strings.TrimSpace(cols[3])
				out = append(out, ContainerInfo{
					ID:      strings.TrimSpace(cols[0]),
					Name:    strings.TrimSpace(cols[1]),
					Image:   strings.TrimSpace(cols[2]),
					Status:  status,
					State:   stateFromContainerStatus(status),
					Runtime: runtimeName,
				})
				continue
			}
		}
		// Fallback to general multi-column parser (supports 6, 5, and 4 columns gracefully).
		if item, ok := parseContainerLineAuto(line, runtimeName); ok {
			out = append(out, item)
		}
	}
	sortContainersRunningFirst(out)
	return out
}

func parseContainerLineAuto(line, runtimeName string) (ContainerInfo, bool) {
	cols := strings.Split(line, "|")
	switch {
	case len(cols) >= 8:
		project, service := parseComposeLabels(strings.Join(cols[7:], "|"))
		return ContainerInfo{
			ID:             strings.TrimSpace(cols[0]),
			Name:           strings.TrimSpace(cols[1]),
			Image:          strings.TrimSpace(cols[2]),
			Status:         strings.TrimSpace(cols[3]),
			State:          strings.TrimSpace(cols[4]),
			Ports:          strings.TrimSpace(cols[5]),
			Networks:       strings.TrimSpace(cols[6]),
			ComposeProject: project,
			ComposeService: service,
			Runtime:        runtimeName,
		}, true
	case len(cols) == 7:
		project, service := parseComposeLabels(cols[6])
		return ContainerInfo{
			ID:             strings.TrimSpace(cols[0]),
			Name:           strings.TrimSpace(cols[1]),
			Image:          strings.TrimSpace(cols[2]),
			Status:         strings.TrimSpace(cols[3]),
			State:          strings.TrimSpace(cols[4]),
			Ports:          strings.TrimSpace(cols[5]),
			ComposeProject: project,
			ComposeService: service,
			Runtime:        runtimeName,
		}, true
	case len(cols) >= 5:
		ports := ""
		if len(cols) >= 6 {
			ports = strings.TrimSpace(cols[5])
		}
		return ContainerInfo{
			ID:      strings.TrimSpace(cols[0]),
			Name:    strings.TrimSpace(cols[1]),
			Image:   strings.TrimSpace(cols[2]),
			Status:  strings.TrimSpace(cols[3]),
			State:   strings.TrimSpace(cols[4]),
			Ports:   ports,
			Runtime: runtimeName,
		}, true
	case len(cols) == 4:
		status := strings.TrimSpace(cols[3])
		return ContainerInfo{
			ID:      strings.TrimSpace(cols[0]),
			Name:    strings.TrimSpace(cols[1]),
			Image:   strings.TrimSpace(cols[2]),
			Status:  status,
			State:   stateFromContainerStatus(status),
			Runtime: runtimeName,
		}, true
	default:
		return ContainerInfo{}, false
	}
}

func parseComposeLabels(raw string) (project, service string) {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "<no value>" {
		return "", ""
	}
	if strings.HasPrefix(raw, "{") {
		var m map[string]string
		if json.Unmarshal([]byte(raw), &m) == nil {
			return strings.TrimSpace(m["com.docker.compose.project"]), strings.TrimSpace(m["com.docker.compose.service"])
		}
	}
	for _, entry := range strings.Split(raw, ",") {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		switch k {
		case "com.docker.compose.project":
			project = v
		case "com.docker.compose.service":
			service = v
		}
	}
	return project, service
}

func sortContainersRunningFirst(list []ContainerInfo) {
	sort.SliceStable(list, func(i, j int) bool {
		ri := strings.EqualFold(list[i].State, "running")
		rj := strings.EqualFold(list[j].State, "running")
		return ri && !rj
	})
}

// ResolveContainerID validates id and expands a short container identifier to its full
// 64-character hex container ID via `<runtime> inspect --format '{{.Id}}'`.
func ResolveContainerID(ctx context.Context, runner OpsRunner, runtimeName, id string) (string, error) {
	id = strings.TrimSpace(id)
	if !safeContainerIDRe.MatchString(id) {
		return "", fmt.Errorf("%w: %q", ErrInvalidContainerID, id)
	}
	if len(id) == 64 && containerHexIDRe.MatchString(id) {
		return strings.ToLower(id), nil
	}
	rt := normalizeContainerRuntime(runtimeName)
	out, err := runner.RunCommand(ctx, fmt.Sprintf("%s inspect --format '{{.Id}}' %s 2>&1", rt, posixQuote(id)))
	if err != nil {
		return "", wrapContainerCmdErr(out, err)
	}
	full := strings.ToLower(strings.TrimSpace(string(out)))
	if len(full) != 64 || !containerHexIDRe.MatchString(full) {
		return "", fmt.Errorf("%w: resolved unexpected container id %q", ErrInvalidContainerID, full)
	}
	return full, nil
}

func missingContainerShellErr(shell string, out []byte) bool {
	msg := strings.ToLower(string(out))
	if strings.Contains(msg, `exec: "`+strings.ToLower(shell)+`"`) &&
		(strings.Contains(msg, "executable file not found") || strings.Contains(msg, "no such file or directory")) {
		return true
	}
	// crun quotes missing executables with backticks.
	return strings.Contains(msg, "executable file `"+strings.ToLower(shell)+"` not found") ||
		strings.Contains(msg, "oci runtime exec failed") && strings.Contains(msg, "no such file or directory")
}

// BuildContainerShellCommand probes available interactive shells inside container id
// (expanding short IDs to 64-char hex IDs first), trying preferredShell (when given)
// followed by sh, bash, ash, and constructs `<rt> exec -it <64id> <shell>`.
func BuildContainerShellCommand(ctx context.Context, runner OpsRunner, runtimeName, id, preferredShell string) (string, error) {
	rt := normalizeContainerRuntime(runtimeName)
	fullID, err := ResolveContainerID(ctx, runner, rt, id)
	if err != nil {
		return "", err
	}
	candidates := make([]string, 0, 4)
	if pref := strings.TrimSpace(preferredShell); pref != "" {
		if !containerPlainShellRe.MatchString(pref) {
			return "", fmt.Errorf("monitor: invalid shell token %q", pref)
		}
		candidates = append(candidates, pref)
	}
	for _, fallback := range []string{"sh", "bash", "ash"} {
		if fallback != strings.TrimSpace(preferredShell) {
			candidates = append(candidates, fallback)
		}
	}
	for _, shell := range candidates {
		out, err := runner.RunCommand(ctx, fmt.Sprintf("%s exec %s %s -c : 2>&1", rt, fullID, posixQuote(shell)))
		if err == nil {
			return fmt.Sprintf("%s exec -it %s %s", rt, fullID, posixQuoteIfNeeded(shell)), nil
		}
		if missingContainerShellErr(shell, out) {
			continue
		}
		return "", wrapContainerCmdErr(out, err)
	}
	return "", ErrNoContainerShell
}

// ContainerShellCommand is an SSH convenience wrapper around BuildContainerShellCommand.
func ContainerShellCommand(ctx context.Context, client *ssh.Client, runtimeName, id, preferredShell string) (string, error) {
	return BuildContainerShellCommand(ctx, sshOpsRunner{client: client}, runtimeName, id, preferredShell)
}

// BuildContainerExecCommand resolves the full 64-char container ID and parses/quotes a
// custom command line safely into `<rt> exec -it <64id> <args...>`.
func BuildContainerExecCommand(ctx context.Context, runner OpsRunner, runtimeName, id, customCmd string) (string, error) {
	rt := normalizeContainerRuntime(runtimeName)
	args, ok := ParseCustomShellCommand(customCmd)
	if !ok {
		return "", errors.New("monitor: invalid or unbalanced custom container command")
	}
	fullID, err := ResolveContainerID(ctx, runner, rt, id)
	if err != nil {
		return "", err
	}
	quoted := make([]string, len(args))
	for i, arg := range args {
		quoted[i] = posixQuoteIfNeeded(arg)
	}
	return fmt.Sprintf("%s exec -it %s %s", rt, fullID, strings.Join(quoted, " ")), nil
}

const maxCustomContainerCmdLen = 1024

// ParseCustomShellCommand splits a single-line container command into argv tokens
// following POSIX quoting rules while rejecting control bytes or unbalanced quotes.
func ParseCustomShellCommand(command string) ([]string, bool) {
	command = strings.TrimSpace(command)
	if command == "" || len(command) > maxCustomContainerCmdLen {
		return nil, false
	}
	for i := 0; i < len(command); i++ {
		b := command[i]
		if (b < 0x20 && b != '\t') || b == 0x7f {
			return nil, false
		}
	}
	var args []string
	var cur strings.Builder
	inToken, inSingle, inDouble := false, false, false
	for i := 0; i < len(command); i++ {
		c := command[i]
		switch {
		case inSingle:
			if c == '\'' {
				inSingle = false
			} else {
				cur.WriteByte(c)
			}
		case inDouble:
			if c == '"' {
				inDouble = false
			} else if c == '\\' && i+1 < len(command) {
				next := command[i+1]
				if next == '"' || next == '\\' || next == '$' || next == '`' {
					cur.WriteByte(next)
					i++
				} else {
					cur.WriteByte(c)
				}
			} else {
				cur.WriteByte(c)
			}
		default:
			switch c {
			case ' ', '\t':
				if inToken {
					args = append(args, cur.String())
					cur.Reset()
					inToken = false
				}
			case '\'':
				inSingle = true
				inToken = true
			case '"':
				inDouble = true
				inToken = true
			case '\\':
				if i+1 >= len(command) {
					return nil, false
				}
				i++
				cur.WriteByte(command[i])
				inToken = true
			default:
				cur.WriteByte(c)
				inToken = true
			}
		}
	}
	if inSingle || inDouble {
		return nil, false
	}
	if inToken {
		args = append(args, cur.String())
	}
	if len(args) == 0 || args[0] == "" {
		return nil, false
	}
	return args, true
}

func posixQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func posixQuoteIfNeeded(s string) string {
	if containerPlainShellRe.MatchString(s) {
		return s
	}
	return posixQuote(s)
}

func ownProcessPipeline(command string) bool {
	trimmed := strings.TrimSpace(command)
	return strings.Contains(trimmed, "arcssh-ps-probe") ||
		strings.Contains(trimmed, "ps -eo pid=,user=,pcpu=") ||
		strings.Contains(trimmed, "ps -eo pid=,user=,pcpu=,pmem=") ||
		strings.Contains(trimmed, "LC_ALL=C ps aux") ||
		strings.HasPrefix(trimmed, "head -n ") ||
		strings.HasPrefix(trimmed, "sort -k") ||
		strings.HasPrefix(trimmed, "cut -c1-")
}
