// Package fidoaskpass carries the request an OpenSSH askpass helper makes to
// the running application. OpenSSH invokes SSH_ASKPASS as a child process with
// the prompt in argv, so the helper cannot call into the application directly;
// this small line protocol over a private local socket/named pipe carries the
// prompt and the answer back without putting either on a command line.
package fidoaskpass

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

// Environment variable names passed to the SSH_ASKPASS child process.
const (
	EnvFlag   = "ARCSSH_FIDO_ASKPASS"
	EnvSocket = "ARCSSH_FIDO_ASKPASS_SOCKET"
	EnvToken  = "ARCSSH_FIDO_ASKPASS_TOKEN"
)

// Request is one askpass prompt. Token authenticates the helper to the
// application; it is random per agent.
type Request struct {
	Token  string `json:"token"`
	Prompt string `json:"prompt"`
}

// Response is the answer, or failure when the user cancelled.
type Response struct {
	OK       bool   `json:"ok"`
	Response string `json:"response"`
}

// Listen opens the private local channel in dir and returns its address for
// Dial. The address is a Unix socket or a Windows named pipe restricted to the
// current user.
func Listen(dir string) (ListenCloser, string, error) {
	return listen(dir)
}

// Dial connects an askpass helper to the address Listen returned.
func Dial(address string) (Conn, error) {
	return dial(address)
}

// HandleCLI executes the SSH_ASKPASS child helper mode, forwarding the prompt
// over the private local channel to the parent process and writing the secret
// answer to out.
func HandleCLI(args []string, out io.Writer) int {
	if strings.EqualFold(strings.TrimSpace(os.Getenv("SSH_ASKPASS_PROMPT")), "none") {
		return 0
	}
	prompt := strings.TrimSpace(strings.Join(args, " "))
	if prompt == "" {
		prompt = strings.TrimSpace(os.Getenv("SSH_ASKPASS_PROMPT"))
	}
	address := os.Getenv(EnvSocket)
	token := os.Getenv(EnvToken)
	if address == "" || token == "" {
		return 1
	}
	connection, err := Dial(address)
	if err != nil {
		return 1
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(3 * time.Minute))
	if err := json.NewEncoder(connection).Encode(Request{Token: token, Prompt: prompt}); err != nil {
		return 1
	}
	var response Response
	if err := json.NewDecoder(connection).Decode(&response); err != nil || !response.OK {
		return 1
	}
	_, _ = fmt.Fprintln(out, response.Response)
	return 0
}
