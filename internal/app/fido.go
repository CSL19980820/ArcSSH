package app

import (
	"arcssh/internal/fidoaskpass"
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/google/uuid"
)

const fidoAskpassTimeout = 3 * time.Minute

type fidoPromptReply struct {
	secret    string
	cancelled bool
}

// FidoAskpassChallenge describes an interactive FIDO2/U2F PIN or touch prompt
// forwarded from the ssh-agent askpass pipe to the frontend.
type FidoAskpassChallenge struct {
	ChallengeID string `json:"challengeId"`
	Host        string `json:"host,omitempty"`
	Port        int    `json:"port,omitempty"`
	Username    string `json:"username,omitempty"`
	Prompt      string `json:"prompt"`
}

type fidoAskpassState struct {
	mu      sync.Mutex
	pending map[string]chan fidoPromptReply
}

var (
	fidoStateMu sync.Mutex
	fidoByApp   = make(map[*App]*fidoAskpassState)
)

func (a *App) fidoState() *fidoAskpassState {
	fidoStateMu.Lock()
	defer fidoStateMu.Unlock()
	st, ok := fidoByApp[a]
	if !ok {
		st = &fidoAskpassState{
			pending: make(map[string]chan fidoPromptReply),
		}
		fidoByApp[a] = st
	}
	return st
}

func (a *App) shutdownFidoState() {
	fidoStateMu.Lock()
	st := fidoByApp[a]
	delete(fidoByApp, a)
	fidoStateMu.Unlock()
	if st == nil {
		return
	}
	st.mu.Lock()
	for id, ch := range st.pending {
		select {
		case ch <- fidoPromptReply{cancelled: true}:
		default:
		}
		delete(st.pending, id)
	}
	st.mu.Unlock()
}

// promptFidoChallenge registers a FIDO2 askpass challenge, emits both the dedicated
// "fido:askpass" event and the compatible "auth:prompt" event, and waits for
// RespondFidoAskpass or RespondAuthPrompt to resolve it.
func (a *App) promptFidoChallenge(ctx context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
	if ch.ChallengeID == "" {
		ch.ChallengeID = uuid.NewString()
	}
	promptText := ch.Instruction
	if promptText == "" && len(ch.Questions) > 0 {
		promptText = ch.Questions[0].Prompt
	}
	if promptText == "" {
		promptText = "请输入硬件安全密钥口令或触碰安全密钥确认"
	}

	replyCh := make(chan fidoPromptReply, 1)
	st := a.fidoState()
	st.mu.Lock()
	if a.ctx != nil && a.ctx.Err() != nil {
		st.mu.Unlock()
		return nil, false, errors.New("application is shutting down")
	}
	st.pending[ch.ChallengeID] = replyCh
	st.mu.Unlock()

	defer func() {
		st.mu.Lock()
		delete(st.pending, ch.ChallengeID)
		st.mu.Unlock()
	}()

	if a.emit != nil {
		a.emit("fido:askpass", FidoAskpassChallenge{
			ChallengeID: ch.ChallengeID,
			Host:        ch.Host,
			Port:        ch.Port,
			Username:    ch.Username,
			Prompt:      promptText,
		})
		a.emit("auth:prompt", ch)
	}

	timer := time.NewTimer(fidoAskpassTimeout)
	defer timer.Stop()

	var appDone <-chan struct{}
	if a.ctx != nil {
		appDone = a.ctx.Done()
	}
	select {
	case rep := <-replyCh:
		if rep.cancelled {
			return nil, false, nil
		}
		return []string{rep.secret}, true, nil
	case <-ctx.Done():
		return nil, false, ctx.Err()
	case <-appDone:
		return nil, false, errors.New("application is shutting down")
	case <-timer.C:
		return nil, false, errors.New("FIDO2 askpass prompt timed out")
	}
}

func (a *App) resolveFidoChallenge(challengeID, secret string, cancelled bool) bool {
	st := a.fidoState()
	st.mu.Lock()
	replyCh, ok := st.pending[challengeID]
	if ok {
		delete(st.pending, challengeID)
	}
	st.mu.Unlock()
	if !ok {
		return false
	}
	replyCh <- fidoPromptReply{secret: secret, cancelled: cancelled}
	return true
}

// RespondFidoAskpass delivers the user's FIDO2/U2F PIN/passphrase or cancellation
// to a waiting SSH_ASKPASS challenge.
func (a *App) RespondFidoAskpass(challengeID, secret string, cancelled bool) error {
	if a.resolveFidoChallenge(challengeID, secret, cancelled) {
		return nil
	}
	if a.sessions != nil {
		var answers []string
		if !cancelled {
			answers = []string{secret}
		}
		return a.sessions.RespondAuthPrompt(challengeID, answers, !cancelled)
	}
	return fmt.Errorf("FIDO2 askpass challenge %q expired or already answered", challengeID)
}

// ServeFidoAskpassConn bridges a raw fidoaskpass IPC connection into App's askpass
// prompt pipeline, validating the per-agent token before prompting the UI.
func (a *App) ServeFidoAskpassConn(ctx context.Context, conn fidoaskpass.Conn, expectedToken, host string, port int, username string) {
	if conn == nil {
		return
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(fidoAskpassTimeout))
	var req fidoaskpass.Request
	if err := json.NewDecoder(conn).Decode(&req); err != nil {
		return
	}
	if expectedToken != "" && req.Token != expectedToken {
		_ = json.NewEncoder(conn).Encode(fidoaskpass.Response{})
		return
	}
	answers, accepted, err := a.promptFidoChallenge(ctx, model.AuthPromptChallenge{
		ChallengeID: uuid.NewString(),
		Host:        host,
		Port:        port,
		Username:    username,
		Title:       "security-key",
		Instruction: req.Prompt,
		Questions:   []model.AuthPromptQuestion{{Prompt: req.Prompt, Echo: false}},
	})
	if err != nil || !accepted {
		_ = json.NewEncoder(conn).Encode(fidoaskpass.Response{})
		return
	}
	secret := ""
	if len(answers) > 0 {
		secret = answers[0]
	}
	_ = json.NewEncoder(conn).Encode(fidoaskpass.Response{OK: true, Response: secret})
}
