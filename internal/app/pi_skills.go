package app

import (
	"arcssh/internal/model"
	"arcssh/internal/piagent"
	"errors"
	"strings"
)

func (a *App) ListPiSkills() ([]model.PiSkillInfo, error) {
	return a.pi.ListSkills()
}

func (a *App) SetPiSkillEnabled(id string, enabled bool) ([]model.PiSkillInfo, error) {
	_, done, err := a.backgroundWork()
	if err != nil {
		return nil, err
	}
	defer done()
	return a.pi.SetSkillEnabled(id, enabled)
}

func (a *App) ImportPiSkillDialog() ([]model.PiSkillInfo, error) {
	_, done, err := a.backgroundWork()
	if err != nil {
		return nil, err
	}
	defer done()

	var selected []string
	switch {
	case a.dialogs.SelectSkill != nil:
		chosen, err := a.dialogs.SelectSkill()
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(chosen) != "" {
			selected = []string{chosen}
		}
	case a.dialogs.SelectUploads != nil:
		files, err := a.dialogs.SelectUploads()
		if err != nil {
			return nil, err
		}
		selected = files
	case a.dialogs.SelectDirectory != nil:
		dir, err := a.dialogs.SelectDirectory()
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(dir) != "" {
			selected = []string{dir}
		}
	default:
		return nil, errors.New("当前环境不支持原生文件选择弹窗")
	}

	if len(selected) == 0 {
		return a.pi.ListSkills()
	}

	var latest []model.PiSkillInfo
	for _, p := range selected {
		if strings.TrimSpace(p) == "" {
			continue
		}
		latest, err = a.pi.ImportCustomSkill(p)
		if err != nil {
			return nil, err
		}
	}
	if latest == nil {
		return a.pi.ListSkills()
	}
	return latest, nil
}

func (a *App) DeleteCustomPiSkill(id string) ([]model.PiSkillInfo, error) {
	_, done, err := a.backgroundWork()
	if err != nil {
		return nil, err
	}
	defer done()
	return a.pi.DeleteCustomSkill(id)
}

func (a *App) ReadPiSkillContent(id string) (string, error) {
	return a.pi.ReadSkillContent(id)
}

// ============================================================================
// AI Agent 自动探测 / 协助安装引导 / ACP 驱动配置 / 多轮会话持久化绑定
// ============================================================================

func (a *App) DetectAgentEnvironment() (model.AgentEnvironmentCheck, error) {
	return a.pi.DetectEnvironment(), nil
}

func (a *App) GetAgentInstallGuide(toolID string) (map[string]string, error) {
	env := a.pi.DetectEnvironment()
	cmd, hint, err := piagent.RecommendInstallCommand(toolID, env)
	if err != nil {
		return nil, err
	}
	return map[string]string{
		"toolId":     strings.TrimSpace(toolID),
		"installCmd": cmd,
		"hint":       hint,
	}, nil
}

func (a *App) ListAgentDrivers() ([]model.AgentDriverConfig, error) {
	cfg, err := a.pi.Config.Get()
	if err != nil {
		return nil, err
	}
	return cfg.Drivers, nil
}

func (a *App) SaveAgentDriver(driver model.AgentDriverConfig) (model.PiConfigView, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.PiConfigView{}, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.PiConfigView{}, err
	}
	defer done()
	view, err := a.pi.Config.SaveDriver(driver)
	if err == nil {
		a.pi.InvalidateModelCache(driver.ID)
	}
	return view, err
}

func (a *App) DeleteAgentDriver(id string) (model.PiConfigView, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.PiConfigView{}, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.PiConfigView{}, err
	}
	defer done()
	view, err := a.pi.Config.DeleteDriver(id)
	if err == nil {
		a.pi.InvalidateModelCache(id)
	}
	return view, err
}

func (a *App) SetActiveAgentDriver(id string) (model.PiConfigView, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.PiConfigView{}, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.PiConfigView{}, err
	}
	defer done()
	view, err := a.pi.Config.SetActiveDriver(id)
	if err == nil {
		locale := strings.TrimSpace(a.store.AppPrefs().Language)
		if locale != "" && !strings.EqualFold(locale, "auto") {
			go a.pi.WarmupDriver(a.ctx, id, locale)
		}
	}
	return view, err
}

// WarmupAgentDriver triggers non-blocking background pre-warming of the active ACP process.
func (a *App) WarmupAgentDriver(driverID, locale string) error {
	if err := a.AppLockGuard(); err != nil {
		return nil
	}
	effLocale := strings.TrimSpace(locale)
	if effLocale == "" {
		effLocale = strings.TrimSpace(a.store.AppPrefs().Language)
	}
	go a.pi.WarmupDriver(a.ctx, strings.TrimSpace(driverID), effLocale)
	return nil
}

func (a *App) AutoDetectAgentDrivers() (model.AutoDetectDriversResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.AutoDetectDriversResult{}, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.AutoDetectDriversResult{}, err
	}
	defer done()
	return a.pi.AutoDetectAndSyncDrivers()
}

func (a *App) ListAgentModels(driverID string, forceRefresh bool) (model.AgentModelListResult, error) {
	ctx, done, err := a.backgroundWork()
	if err != nil {
		return model.AgentModelListResult{}, err
	}
	defer done()
	return a.pi.ListDriverModels(ctx, driverID, forceRefresh)
}

func (a *App) SetAgentDriverModel(driverID, modelID, thinking string) (model.PiConfigView, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.PiConfigView{}, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.PiConfigView{}, err
	}
	defer done()
	return a.pi.Config.SetDriverModel(driverID, modelID, thinking)
}

func (a *App) ListAiSessions(query string) ([]model.AiSessionSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	return a.pi.ListSessions(query)
}

func (a *App) CreateAiSession(title, hostID, driverID string) (model.AiSessionSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.AiSessionSummary{}, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.AiSessionSummary{}, err
	}
	defer done()
	return a.pi.CreateSession(title, hostID, driverID)
}

func (a *App) GetAiSessionMessages(id string) ([]model.AiMessage, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	_, msgs, err := a.pi.GetSessionMessages(id)
	return msgs, err
}

func (a *App) RenameAiSession(id, title string) (model.AiSessionSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.AiSessionSummary{}, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.AiSessionSummary{}, err
	}
	defer done()
	return a.pi.RenameSession(id, title)
}

func (a *App) DeleteAiSession(id string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return err
	}
	defer done()
	return a.pi.DeleteSession(id)
}

func (a *App) UndoAiSessionLastTurn(id string) ([]model.AiMessage, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return nil, err
	}
	defer done()
	return a.pi.UndoLastTurn(id)
}
