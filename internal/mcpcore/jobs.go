package mcpcore

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

const (
	maxExecJobs          = 32
	maxJobBufferBytes    = 1 << 20 // 1 MiB retained tail per async job
	jobRetentionDuration = 15 * time.Minute
	defaultPollMaxBytes  = 64 * 1024
	maxPollMaxBytes      = 256 * 1024
)

type execJob struct {
	mu           sync.Mutex
	id           string
	callerSource string
	hostID       string
	hostName     string
	command      string
	status       string // running | completed | failed | stopped
	exitCode     int
	errText      string
	startedAt    int64
	endedAt      int64
	buf          []byte
	baseOffset   int64
	totalBytes   int64
	cancel       context.CancelFunc
	done         chan struct{}
}

func (j *execJob) appendOutput(chunk string) {
	if chunk == "" {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.buf = append(j.buf, chunk...)
	j.totalBytes += int64(len(chunk))
	if len(j.buf) > maxJobBufferBytes {
		excess := len(j.buf) - maxJobBufferBytes
		// Advance excess to the next valid UTF-8 rune start so retained tail never begins mid-rune.
		for excess < len(j.buf) && !utf8.RuneStart(j.buf[excess]) {
			excess++
		}
		remain := len(j.buf) - excess
		next := make([]byte, remain)
		copy(next, j.buf[excess:])
		j.buf = next
		j.baseOffset += int64(excess)
	}
}

func (j *execJob) finish(exitCode int, runErr error, stopped bool) {
	j.mu.Lock()
	j.exitCode = exitCode
	j.endedAt = time.Now().UnixMilli()
	switch {
	case stopped:
		j.status = "stopped"
		if runErr != nil && !errors.Is(runErr, context.Canceled) {
			j.errText = runErr.Error()
		}
	case runErr != nil:
		j.status = "failed"
		j.errText = runErr.Error()
	default:
		j.status = "completed"
	}
	j.mu.Unlock()
	close(j.done)
}

// ExecJobManager tracks asynchronous long-running MCP shell executions with
// bounded tail retention, per-caller-source isolation, and cancellation.
type ExecJobManager struct {
	mu   sync.Mutex
	jobs map[string]*execJob
}

func NewExecJobManager() *ExecJobManager {
	return &ExecJobManager{jobs: map[string]*execJob{}}
}

func (m *ExecJobManager) pruneLocked(now time.Time) {
	cutoff := now.Add(-jobRetentionDuration).UnixMilli()
	for id, job := range m.jobs {
		job.mu.Lock()
		expired := job.status != "running" && job.endedAt > 0 && job.endedAt < cutoff
		job.mu.Unlock()
		if expired {
			delete(m.jobs, id)
		}
	}
	if len(m.jobs) < maxExecJobs {
		return
	}
	// Evict oldest finished job first when hitting cap.
	var oldestID string
	var oldestEnded int64 = 1<<62 - 1
	for id, job := range m.jobs {
		job.mu.Lock()
		if job.status != "running" && job.endedAt > 0 && job.endedAt < oldestEnded {
			oldestEnded = job.endedAt
			oldestID = id
		}
		job.mu.Unlock()
	}
	if oldestID != "" {
		delete(m.jobs, oldestID)
	}
}

// Start launches an asynchronous command job in the background and returns immediately.
func (m *ExecJobManager) Start(
	parent context.Context,
	callerSource, hostID, hostName, command string,
	timeout time.Duration,
	runner func(ctx context.Context, emit func(chunk string)) (int, error),
) (map[string]any, error) {
	m.mu.Lock()
	m.pruneLocked(time.Now())
	if len(m.jobs) >= maxExecJobs {
		m.mu.Unlock()
		return nil, fmt.Errorf("too many active async exec jobs (limit %d); stop or wait for existing jobs", maxExecJobs)
	}
	var jobCtx context.Context
	var cancel context.CancelFunc
	if timeout > 0 {
		jobCtx, cancel = context.WithTimeout(parent, timeout)
	} else {
		jobCtx, cancel = context.WithCancel(parent)
	}
	job := &execJob{
		id:           "job-" + uuid.NewString()[:12],
		callerSource: callerSource,
		hostID:       hostID,
		hostName:     hostName,
		command:      command,
		status:       "running",
		startedAt:    time.Now().UnixMilli(),
		cancel:       cancel,
		done:         make(chan struct{}),
	}
	m.jobs[job.id] = job
	m.mu.Unlock()

	go func() {
		defer cancel()
		exitCode, err := runner(jobCtx, job.appendOutput)
		stopped := errors.Is(jobCtx.Err(), context.Canceled)
		job.finish(exitCode, err, stopped)
	}()

	return map[string]any{
		"jobId":     job.id,
		"hostId":    hostID,
		"hostName":  hostName,
		"status":    "running",
		"startedAt": job.startedAt,
	}, nil
}

// Poll reads incremental output from offsetBytes onward for a job owned by callerSource.
func (m *ExecJobManager) Poll(callerSource, jobID string, offsetBytes int64, maxBytes int) (map[string]any, string, error) {
	m.mu.Lock()
	job, ok := m.jobs[jobID]
	m.mu.Unlock()
	if !ok {
		return nil, "", fmt.Errorf("unknown async job %q", jobID)
	}
	if callerSource != "" && job.callerSource != "" && job.callerSource != callerSource {
		return nil, "", fmt.Errorf("async job %q belongs to another caller", jobID)
	}
	if offsetBytes < 0 {
		offsetBytes = 0
	}
	if maxBytes <= 0 {
		maxBytes = defaultPollMaxBytes
	}
	if maxBytes > maxPollMaxBytes {
		maxBytes = maxPollMaxBytes
	}

	job.mu.Lock()
	defer job.mu.Unlock()

	outputTruncated := false
	effectiveOffset := offsetBytes
	if effectiveOffset < job.baseOffset {
		effectiveOffset = job.baseOffset
		outputTruncated = true
	}
	startIdx := int(effectiveOffset - job.baseOffset)
	if startIdx < 0 {
		startIdx = 0
	}
	if startIdx > len(job.buf) {
		startIdx = len(job.buf)
	}
	for startIdx > 0 && startIdx < len(job.buf) && !utf8.RuneStart(job.buf[startIdx]) {
		startIdx++
	}
	endIdx := startIdx + maxBytes
	if endIdx > len(job.buf) {
		endIdx = len(job.buf)
	}
	if endIdx < len(job.buf) {
		for endIdx > startIdx && !utf8.RuneStart(job.buf[endIdx]) {
			endIdx--
		}
		// Prevent stalling if maxBytes is smaller than a single multi-byte rune.
		if endIdx == startIdx && startIdx < len(job.buf) {
			_, runeSize := utf8.DecodeRune(job.buf[startIdx:])
			if runeSize > 0 && startIdx+runeSize <= len(job.buf) {
				endIdx = startIdx + runeSize
			} else {
				endIdx = startIdx + 1
			}
		}
	} else if job.status == "running" && endIdx > startIdx {
		// Hold back incomplete trailing multi-byte UTF-8 rune prefix until remaining bytes arrive.
		tailStart := endIdx - 1
		for tailStart > startIdx && endIdx-tailStart < utf8.UTFMax && !utf8.RuneStart(job.buf[tailStart]) {
			tailStart--
		}
		if utf8.RuneStart(job.buf[tailStart]) && !utf8.FullRune(job.buf[tailStart:endIdx]) {
			endIdx = tailStart
		}
	}
	chunk := string(job.buf[startIdx:endIdx])
	nextOffset := job.baseOffset + int64(endIdx)
	completed := job.status != "running"

	res := map[string]any{
		"jobId":            job.id,
		"hostId":           job.hostID,
		"hostName":         job.hostName,
		"status":           job.status,
		"completed":        completed,
		"exitCode":         job.exitCode,
		"output":           chunk,
		"nextOffset":       nextOffset,
		"outputBaseOffset": job.baseOffset,
		"totalBytes":       job.totalBytes,
		"outputTruncated":  outputTruncated,
		"hasMore":          endIdx < len(job.buf),
		"startedAt":        job.startedAt,
	}
	if job.endedAt > 0 {
		res["endedAt"] = job.endedAt
	}
	if job.errText != "" {
		res["error"] = job.errText
	}
	return res, job.hostID, nil
}

// Stop cancels a running async job owned by callerSource and waits briefly for cleanup.
func (m *ExecJobManager) Stop(callerSource, jobID string) (map[string]any, string, error) {
	m.mu.Lock()
	job, ok := m.jobs[jobID]
	m.mu.Unlock()
	if !ok {
		return nil, "", fmt.Errorf("unknown async job %q", jobID)
	}
	if callerSource != "" && job.callerSource != "" && job.callerSource != callerSource {
		return nil, "", fmt.Errorf("async job %q belongs to another caller", jobID)
	}
	job.cancel()
	select {
	case <-job.done:
	case <-time.After(3 * time.Second):
	}
	job.mu.Lock()
	defer job.mu.Unlock()
	return map[string]any{
		"jobId":    job.id,
		"hostId":   job.hostID,
		"hostName": job.hostName,
		"status":   job.status,
		"exitCode": job.exitCode,
		"endedAt":  job.endedAt,
	}, job.hostID, nil
}

// StopAll cancels every active job during shutdown.
func (m *ExecJobManager) StopAll() {
	if m == nil {
		return
	}
	m.mu.Lock()
	live := make([]*execJob, 0, len(m.jobs))
	for _, job := range m.jobs {
		live = append(live, job)
		job.cancel()
	}
	m.mu.Unlock()
	for _, job := range live {
		select {
		case <-job.done:
		case <-time.After(2 * time.Second):
		}
	}
}
