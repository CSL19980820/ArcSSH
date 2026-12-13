package app

import (
	"arcssh/internal/model"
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
