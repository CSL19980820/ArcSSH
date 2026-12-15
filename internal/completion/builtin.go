package completion

import "sync"

var (
	builtinOnce sync.Once
	builtinCat  *Catalog
)

// BuiltinCatalog returns the shared lightweight built-in dictionary of common
// operations & developer CLIs and wrapper commands.
func BuiltinCatalog() *Catalog {
	builtinOnce.Do(func() {
		builtinCat = NewCatalog(
			// Wrappers
			&Node{
				Token: "sudo",
				Desc:  "Execute a command as another user",
				Flags: []Flag{
					{Short: "u", Long: "user", Desc: "Run command as specified user", Value: true, Values: []Value{{Text: "root"}, {Text: "www-data"}, {Text: "postgres"}}},
					{Short: "g", Long: "group", Desc: "Run command as specified group", Value: true},
					{Short: "e", Long: "edit", Desc: "Edit files instead of running a command"},
					{Short: "i", Long: "login", Desc: "Run target user's login shell"},
					{Short: "s", Long: "shell", Desc: "Run shell as target user"},
					{Short: "E", Long: "preserve-env", Desc: "Preserve user environment"},
					{Short: "H", Long: "set-home", Desc: "Set HOME to target user"},
					{Short: "n", Long: "non-interactive", Desc: "Non-interactive mode"},
				},
			},
			&Node{
				Token: "doas",
				Desc:  "Execute commands as another user",
				Flags: []Flag{
					{Short: "u", Desc: "Execute command as user", Value: true, Values: []Value{{Text: "root"}}},
					{Short: "n", Desc: "Non-interactive mode"},
					{Short: "s", Desc: "Execute shell"},
				},
			},
			&Node{
				Token: "env",
				Desc:  "Run a program in a modified environment",
				Flags: []Flag{
					{Short: "i", Long: "ignore-environment", Desc: "Start with an empty environment"},
					{Short: "u", Long: "unset", Desc: "Remove variable from environment", Value: true, Repeatable: true},
				},
			},
			&Node{
				Token: "timeout",
				Desc:  "Run a command with a time limit",
				Flags: []Flag{
					{Short: "s", Long: "signal", Desc: "Specify signal to send on timeout", Value: true, Values: []Value{{Text: "TERM"}, {Text: "KILL"}, {Text: "HUP"}, {Text: "INT"}}},
					{Short: "k", Long: "kill-after", Desc: "Also send KILL after duration", Value: true},
					{Long: "preserve-status", Desc: "Exit with the same status as command"},
				},
			},
			&Node{
				Token: "watch",
				Desc:  "Execute a program periodically",
				Flags: []Flag{
					{Short: "n", Long: "interval", Desc: "Seconds to wait between updates", Value: true, Values: []Value{{Text: "1"}, {Text: "2"}, {Text: "5"}}},
					{Short: "d", Long: "differences", Desc: "Highlight changes between updates"},
					{Short: "t", Long: "no-title", Desc: "Turn off header"},
					{Short: "x", Long: "exec", Desc: "Pass command to exec instead of sh -c"},
				},
			},
			&Node{
				Token: "xargs",
				Desc:  "Build and execute command lines from standard input",
				Flags: []Flag{
					{Short: "0", Long: "null", Desc: "Items are separated by a null"},
					{Short: "I", Long: "replace", Desc: "Replace occurrences of replace-str", Value: true, Values: []Value{{Text: "{}"}}},
					{Short: "P", Long: "max-procs", Desc: "Run up to max-procs processes at a time", Value: true},
					{Short: "n", Long: "max-args", Desc: "Use at most max-args arguments per command line", Value: true},
					{Short: "t", Long: "verbose", Desc: "Print commands before executing them"},
					{Short: "r", Long: "no-run-if-empty", Desc: "Do not run command if input is empty"},
				},
			},
			&Node{Token: "nohup", Desc: "Run a command immune to hangups"},
			&Node{
				Token: "nice",
				Desc:  "Run a program with modified scheduling priority",
				Flags: []Flag{{Short: "n", Long: "adjustment", Desc: "Add integer to niceness", Value: true}},
			},

			// Containers
			containerCommandSpec("docker", "Container runtime CLI"),
			containerCommandSpec("podman", "Daemonless container engine CLI"),
			containerCommandSpec("nerdctl", "Docker-compatible CLI for containerd"),

			// Git
			&Node{
				Token: "git",
				Desc:  "Distributed version control system",
				Flags: []Flag{
					{Short: "C", Desc: "Run as if git was started in path", Value: true, Persistent: true},
				},
				Children: []*Node{
					{Token: "status", Desc: "Show the working tree status", Flags: []Flag{{Short: "s", Long: "short", Desc: "Short output"}, {Long: "branch", Desc: "Show branch info"}}},
					{Token: "checkout", Desc: "Switch branches or restore working tree files", Flags: []Flag{{Short: "b", Desc: "Create new branch", Value: true}}},
					{Token: "switch", Desc: "Switch branches", Flags: []Flag{{Short: "c", Long: "create", Desc: "Create and switch to new branch", Value: true}}},
					{Token: "pull", Desc: "Fetch from and integrate with another repository", Flags: []Flag{{Long: "rebase", Desc: "Rebase instead of merge"}, {Long: "ff-only", Desc: "Refuse to merge unless fast-forward"}}},
					{Token: "push", Desc: "Update remote refs along with associated objects", Flags: []Flag{{Short: "f", Long: "force", Desc: "Force updates"}, {Short: "u", Long: "set-upstream", Desc: "Set upstream tracking"}, {Long: "force-with-lease", Desc: "Safe force push"}}},
					{Token: "commit", Desc: "Record changes to the repository", Flags: []Flag{{Short: "m", Long: "message", Desc: "Commit message", Value: true}, {Short: "a", Long: "all", Desc: "Stage all modified/deleted files"}, {Long: "amend", Desc: "Amend previous commit"}}},
					{Token: "log", Desc: "Show commit logs", Flags: []Flag{{Long: "oneline", Desc: "Compact single-line commits"}, {Short: "n", Long: "max-count", Desc: "Limit number of commits", Value: true}, {Long: "graph", Desc: "Draw ASCII commit graph"}}},
					{Token: "diff", Desc: "Show changes between commits and working tree", Flags: []Flag{{Long: "staged", Desc: "Diff staged changes"}, {Long: "stat", Desc: "Generate diffstat"}}},
					{Token: "branch", Desc: "List, create, or delete branches", Flags: []Flag{{Short: "a", Long: "all", Desc: "List remote and local branches"}, {Short: "d", Long: "delete", Desc: "Delete branch", Value: true}, {Short: "D", Desc: "Force delete branch", Value: true}}},
					{Token: "fetch", Desc: "Download objects and refs from another repository", Flags: []Flag{{Long: "all", Desc: "Fetch all remotes"}, {Short: "p", Long: "prune", Desc: "Prune deleted remote refs"}}},
					{Token: "rebase", Desc: "Reapply commits on top of another base tip", Flags: []Flag{{Short: "i", Long: "interactive", Desc: "Interactive rebase"}, {Long: "continue", Desc: "Continue rebase"}, {Long: "abort", Desc: "Abort rebase"}}},
					{Token: "stash", Desc: "Stash changes in a dirty working directory", Children: []*Node{
						{Token: "push", Desc: "Save local modifications"},
						{Token: "pop", Desc: "Apply and remove last stash"},
						{Token: "list", Desc: "List stash entries"},
					}},
				},
			},

			// Kubernetes
			&Node{
				Token:   "kubectl",
				Aliases: []string{"k"},
				Desc:    "Kubernetes cluster control CLI",
				Flags: []Flag{
					{Short: "n", Long: "namespace", Desc: "Target namespace", Value: true, Persistent: true},
					{Short: "A", Long: "all-namespaces", Desc: "List across all namespaces", Persistent: true},
					{Short: "o", Long: "output", Desc: "Output format", Value: true, Persistent: true, Values: []Value{{Text: "wide"}, {Text: "yaml"}, {Text: "json"}, {Text: "name"}}},
				},
				Children: []*Node{
					{Token: "get", Desc: "Display one or many resources", Children: k8sResources()},
					{Token: "describe", Desc: "Show details of a specific resource", Children: k8sResources()},
					{Token: "logs", Desc: "Print logs for a container in a pod", Flags: []Flag{{Short: "f", Long: "follow", Desc: "Stream logs"}, {Long: "tail", Desc: "Lines of recent log output", Value: true}, {Short: "c", Long: "container", Desc: "Container name", Value: true}, {Short: "p", Long: "previous", Desc: "Previous terminated container"}}},
					{Token: "exec", Desc: "Execute a command in a container", Flags: []Flag{{Short: "i", Long: "stdin", Desc: "Pass stdin to container"}, {Short: "t", Long: "tty", Desc: "Allocate pseudo-TTY"}, {Short: "c", Long: "container", Desc: "Container name", Value: true}}},
					{Token: "apply", Desc: "Apply a configuration to a resource", Flags: []Flag{{Short: "f", Long: "filename", Desc: "Config file or directory", Value: true}}},
					{Token: "delete", Desc: "Delete resources", Flags: []Flag{{Short: "f", Long: "filename", Desc: "Config file", Value: true}, {Long: "force", Desc: "Immediate deletion"}}},
					{Token: "rollout", Desc: "Manage rollout of a resource", Children: []*Node{
						{Token: "status", Desc: "Show status of rollout"},
						{Token: "restart", Desc: "Restart a resource"},
						{Token: "undo", Desc: "Undo previous rollout"},
					}},
				},
			},

			// Systemd & Journald
			&Node{
				Token: "systemctl",
				Desc:  "Control the systemd system and service manager",
				Flags: []Flag{
					{Long: "no-pager", Desc: "Do not pipe output into a pager", Persistent: true},
					{Long: "user", Desc: "Talk to the service manager of the calling user", Persistent: true},
				},
				Children: []*Node{
					{Token: "status", Desc: "Show runtime status of one or more units"},
					{Token: "start", Desc: "Start (activate) one or more units"},
					{Token: "stop", Desc: "Stop (deactivate) one or more units"},
					{Token: "restart", Desc: "Restart one or more units"},
					{Token: "reload", Desc: "Reload configuration of one or more units"},
					{Token: "enable", Desc: "Enable one or more unit files", Flags: []Flag{{Long: "now", Desc: "Also start unit immediately"}}},
					{Token: "disable", Desc: "Disable one or more unit files", Flags: []Flag{{Long: "now", Desc: "Also stop unit immediately"}}},
					{Token: "is-active", Desc: "Check whether units are active"},
					{Token: "daemon-reload", Desc: "Reload systemd manager configuration"},
					{Token: "list-units", Desc: "List units currently in memory", Flags: []Flag{{Long: "failed", Desc: "Show failed units"}, {Short: "t", Long: "type", Desc: "Filter by unit type", Value: true, Values: []Value{{Text: "service"}, {Text: "socket"}, {Text: "timer"}}}}},
				},
			},
			&Node{
				Token: "journalctl",
				Desc:  "Query the systemd journal",
				Flags: []Flag{
					{Short: "u", Long: "unit", Desc: "Show logs from specified unit", Value: true, Repeatable: true},
					{Short: "f", Long: "follow", Desc: "Follow the journal"},
					{Short: "n", Long: "lines", Desc: "Number of journal entries to show", Value: true, Values: []Value{{Text: "50"}, {Text: "100"}, {Text: "200"}}},
					{Short: "p", Long: "priority", Desc: "Filter output by message priorities", Value: true, Values: []Value{{Text: "err"}, {Text: "warning"}, {Text: "info"}}},
					{Short: "e", Long: "pager-end", Desc: "Immediately jump to the end"},
					{Long: "since", Desc: "Show entries not older than date", Value: true, Values: []Value{{Text: "today"}, {Text: "yesterday"}}},
					{Long: "no-pager", Desc: "Do not pipe output into a pager"},
				},
			},

			// Networking, Transfer & Archives
			&Node{
				Token: "ss",
				Desc:  "Utility to investigate sockets",
				Flags: []Flag{
					{Short: "t", Long: "tcp", Desc: "Display TCP sockets"},
					{Short: "u", Long: "udp", Desc: "Display UDP sockets"},
					{Short: "l", Long: "listening", Desc: "Display listening sockets"},
					{Short: "n", Long: "numeric", Desc: "Do not resolve service names"},
					{Short: "p", Long: "processes", Desc: "Show process using socket"},
					{Short: "a", Long: "all", Desc: "Display all sockets"},
				},
			},
			&Node{
				Token: "curl",
				Desc:  "Transfer data from or to a server",
				Flags: []Flag{
					{Short: "X", Long: "request", Desc: "Specify request method", Value: true, Values: []Value{{Text: "GET"}, {Text: "POST"}, {Text: "PUT"}, {Text: "DELETE"}, {Text: "PATCH"}}},
					{Short: "H", Long: "header", Desc: "Pass custom header(s) to server", Value: true, Repeatable: true},
					{Short: "d", Long: "data", Desc: "HTTP POST data", Value: true},
					{Short: "I", Long: "head", Desc: "Show document info only"},
					{Short: "L", Long: "location", Desc: "Follow redirects"},
					{Short: "s", Long: "silent", Desc: "Silent mode"},
					{Short: "v", Long: "verbose", Desc: "Make the operation more talkative"},
					{Short: "k", Long: "insecure", Desc: "Allow insecure server connections"},
					{Short: "o", Long: "output", Desc: "Write output to file", Value: true},
				},
			},
			&Node{
				Token: "tar",
				Desc:  "An archiving utility",
				Flags: []Flag{
					{Short: "c", Long: "create", Desc: "Create a new archive"},
					{Short: "x", Long: "extract", Desc: "Extract files from an archive"},
					{Short: "t", Long: "list", Desc: "List the contents of an archive"},
					{Short: "z", Long: "gzip", Desc: "Filter the archive through gzip"},
					{Short: "j", Long: "bzip2", Desc: "Filter the archive through bzip2"},
					{Short: "J", Long: "xz", Desc: "Filter the archive through xz"},
					{Short: "v", Long: "verbose", Desc: "Verbosely list files processed"},
					{Short: "f", Long: "file", Desc: "Use archive file", Value: true},
					{Short: "C", Long: "directory", Desc: "Change to directory", Value: true},
				},
			},
			&Node{
				Token: "ssh",
				Desc:  "OpenSSH remote login client",
				Flags: []Flag{
					{Short: "i", Desc: "Identity (private key) file", Value: true},
					{Short: "p", Desc: "Port to connect to on remote host", Value: true},
					{Short: "l", Desc: "User to log in as", Value: true},
					{Short: "J", Desc: "Jump host", Value: true},
					{Short: "L", Desc: "Local port forwarding", Value: true},
					{Short: "R", Desc: "Remote port forwarding", Value: true},
					{Short: "N", Desc: "Do not execute a remote command"},
					{Short: "v", Desc: "Verbose mode"},
				},
			},
			&Node{
				Token: "scp",
				Desc:  "OpenSSH secure file copy",
				Flags: []Flag{
					{Short: "r", Desc: "Recursively copy entire directories"},
					{Short: "P", Desc: "Port to connect to on remote host", Value: true},
					{Short: "i", Desc: "Identity file", Value: true},
					{Short: "C", Desc: "Compression enable"},
					{Short: "v", Desc: "Verbose mode"},
				},
			},
			&Node{
				Token: "rsync",
				Desc:  "Fast, versatile remote file-copying tool",
				Flags: []Flag{
					{Short: "a", Long: "archive", Desc: "Archive mode"},
					{Short: "v", Long: "verbose", Desc: "Increase verbosity"},
					{Short: "z", Long: "compress", Desc: "Compress file data during transfer"},
					{Short: "P", Desc: "Show progress and keep partial files"},
					{Long: "delete", Desc: "Delete extraneous files from dest dirs"},
					{Long: "dry-run", Desc: "Perform trial run with no changes made"},
				},
			},
			&Node{
				Token: "nginx",
				Desc:  "HTTP and reverse proxy server",
				Flags: []Flag{
					{Short: "t", Desc: "Test configuration and exit"},
					{Short: "T", Desc: "Test configuration, dump it and exit"},
					{Short: "s", Desc: "Send signal to a master process", Value: true, Values: []Value{{Text: "reload"}, {Text: "stop"}, {Text: "quit"}, {Text: "reopen"}}},
				},
			},
			&Node{
				Token: "tmux",
				Desc:  "Terminal multiplexer",
				Children: []*Node{
					{Token: "new-session", Aliases: []string{"new"}, Desc: "Create a new session"},
					{Token: "attach-session", Aliases: []string{"attach", "a"}, Desc: "Attach to an existing session"},
					{Token: "list-sessions", Aliases: []string{"ls"}, Desc: "List all sessions"},
					{Token: "kill-session", Desc: "Destroy a session"},
				},
			},
			&Node{
				Token: "grep",
				Desc:  "Print lines that match patterns",
				Flags: []Flag{
					{Short: "r", Long: "recursive", Desc: "Read all files under each directory"},
					{Short: "i", Long: "ignore-case", Desc: "Ignore case distinctions"},
					{Short: "n", Long: "line-number", Desc: "Prefix each line with line number"},
					{Short: "E", Long: "extended-regexp", Desc: "Interpret patterns as extended regex"},
					{Short: "v", Long: "invert-match", Desc: "Invert the sense of matching"},
					{Short: "l", Long: "files-with-matches", Desc: "Print only names of matching files"},
				},
			},
			&Node{
				Token: "find",
				Desc:  "Search for files in a directory hierarchy",
				Flags: []Flag{
					{Short: "name", Desc: "Base of file name matches pattern", Value: true},
					{Short: "type", Desc: "File is of type", Value: true, Values: []Value{{Text: "f", Desc: "regular file"}, {Text: "d", Desc: "directory"}, {Text: "l", Desc: "symbolic link"}}},
					{Short: "maxdepth", Desc: "Descend at most levels directories", Value: true},
				},
			},
			&Node{
				Token: "ps",
				Desc:  "Report a snapshot of current processes",
				Flags: []Flag{
					{Short: "e", Desc: "Select all processes"},
					{Short: "f", Desc: "Full-format listing"},
					{Short: "o", Desc: "User-defined format", Value: true},
				},
			},
			&Node{
				Token: "ls",
				Desc:  "List directory contents",
				Flags: []Flag{
					{Short: "l", Desc: "Use a long listing format"},
					{Short: "a", Long: "all", Desc: "Do not ignore entries starting with ."},
					{Short: "h", Long: "human-readable", Desc: "Print sizes like 1K 234M"},
					{Short: "t", Desc: "Sort by modification time, newest first"},
					{Short: "r", Long: "reverse", Desc: "Reverse order while sorting"},
				},
			},
			&Node{
				Token: "apt",
				Desc:  "Debian package management interface",
				Children: []*Node{
					{Token: "update", Desc: "Update list of available packages"},
					{Token: "upgrade", Desc: "Upgrade the system by installing/upgrading packages"},
					{Token: "install", Desc: "Install packages"},
					{Token: "remove", Desc: "Remove packages"},
					{Token: "search", Desc: "Search in package descriptions"},
					{Token: "show", Desc: "Show package details"},
				},
			},
			&Node{Token: "chmod", Desc: "Change file mode bits", Flags: []Flag{{Short: "R", Long: "recursive", Desc: "Change files and directories recursively"}}},
			&Node{Token: "chown", Desc: "Change file owner and group", Flags: []Flag{{Short: "R", Long: "recursive", Desc: "Operate on files and directories recursively"}}},
		)
	})
	return builtinCat
}

func containerCommandSpec(name, desc string) *Node {
	return &Node{
		Token: name,
		Desc:  desc,
		Children: []*Node{
			{
				Token: "ps",
				Desc:  "List containers",
				Flags: []Flag{
					{Short: "a", Long: "all", Desc: "Show all containers (default shows just running)"},
					{Short: "q", Long: "quiet", Desc: "Only display container IDs"},
					{Long: "format", Desc: "Pretty-print containers using a Go template", Value: true},
					{Short: "f", Long: "filter", Desc: "Filter output based on conditions", Value: true, Repeatable: true},
				},
			},
			{
				Token: "logs",
				Desc:  "Fetch the logs of a container",
				Flags: []Flag{
					{Short: "f", Long: "follow", Desc: "Follow log output"},
					{Short: "n", Long: "tail", Desc: "Number of lines to show from the end", Value: true, Values: []Value{{Text: "50"}, {Text: "100"}, {Text: "500"}}},
					{Short: "t", Long: "timestamps", Desc: "Show timestamps"},
				},
			},
			{
				Token: "exec",
				Desc:  "Execute a command in a running container",
				Flags: []Flag{
					{Short: "i", Long: "interactive", Desc: "Keep STDIN open even if not attached"},
					{Short: "t", Long: "tty", Desc: "Allocate a pseudo-TTY"},
					{Short: "u", Long: "user", Desc: "Username or UID", Value: true},
					{Short: "w", Long: "workdir", Desc: "Working directory inside container", Value: true},
				},
			},
			{Token: "images", Desc: "List images", Flags: []Flag{{Short: "a", Long: "all", Desc: "Show all images"}, {Short: "q", Long: "quiet", Desc: "Only show image IDs"}}},
			{Token: "build", Desc: "Build an image from a Dockerfile", Flags: []Flag{{Short: "t", Long: "tag", Desc: "Name and optionally tag", Value: true, Repeatable: true}, {Short: "f", Long: "file", Desc: "Name of Dockerfile", Value: true}, {Long: "no-cache", Desc: "Do not use cache when building"}}},
			{Token: "run", Desc: "Create and run a new container from an image", Flags: []Flag{{Short: "d", Long: "detach", Desc: "Run container in background"}, {Short: "i", Long: "interactive", Desc: "Keep STDIN open"}, {Short: "t", Long: "tty", Desc: "Allocate a pseudo-TTY"}, {Short: "p", Long: "publish", Desc: "Publish a container's port", Value: true, Repeatable: true}, {Short: "v", Long: "volume", Desc: "Bind mount a volume", Value: true, Repeatable: true}, {Long: "rm", Desc: "Automatically remove container when it exits"}, {Long: "name", Desc: "Assign a name to the container", Value: true}}},
			{Token: "inspect", Desc: "Return low-level information on container objects", Flags: []Flag{{Short: "f", Long: "format", Desc: "Format output using a Go template", Value: true}}},
			{Token: "start", Desc: "Start one or more stopped containers"},
			{Token: "stop", Desc: "Stop one or more running containers", Flags: []Flag{{Short: "t", Long: "time", Desc: "Seconds to wait before killing", Value: true}}},
			{Token: "restart", Desc: "Restart one or more containers", Flags: []Flag{{Short: "t", Long: "time", Desc: "Seconds to wait before killing", Value: true}}},
			{Token: "rm", Desc: "Remove one or more containers", Flags: []Flag{{Short: "f", Long: "force", Desc: "Force removal"}, {Short: "v", Long: "volumes", Desc: "Remove anonymous volumes"}}},
			{Token: "compose", Desc: "Define and run multi-container applications", Children: []*Node{
				{Token: "up", Desc: "Create and start containers", Flags: []Flag{{Short: "d", Long: "detach", Desc: "Detached mode"}, {Long: "build", Desc: "Build images before starting"}}},
				{Token: "down", Desc: "Stop and remove containers/networks", Flags: []Flag{{Short: "v", Long: "volumes", Desc: "Remove named volumes"}}},
				{Token: "ps", Desc: "List containers"},
				{Token: "logs", Desc: "View output from containers", Flags: []Flag{{Short: "f", Long: "follow", Desc: "Follow log output"}, {Long: "tail", Desc: "Number of lines", Value: true}}},
			}},
		},
	}
}

func k8sResources() []*Node {
	return []*Node{
		{Token: "pods", Aliases: []string{"pod", "po"}, Desc: "Pods"},
		{Token: "deployments", Aliases: []string{"deployment", "deploy"}, Desc: "Deployments"},
		{Token: "services", Aliases: []string{"service", "svc"}, Desc: "Services"},
		{Token: "nodes", Aliases: []string{"node", "no"}, Desc: "Cluster nodes"},
		{Token: "namespaces", Aliases: []string{"namespace", "ns"}, Desc: "Namespaces"},
		{Token: "configmaps", Aliases: []string{"configmap", "cm"}, Desc: "ConfigMaps"},
		{Token: "secrets", Aliases: []string{"secret"}, Desc: "Secrets"},
		{Token: "ingresses", Aliases: []string{"ingress", "ing"}, Desc: "Ingresses"},
	}
}
