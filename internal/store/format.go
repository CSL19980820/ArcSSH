package store

import (
	"arcssh/internal/model"
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"strings"
)

const (
	CurrentSchemaVersion = 1
	CurrentFormat        = 1
)

var ErrFormatTooNew = errors.New("store: config format requires a newer version of ArcSSH (locked read-only)")

// FormatTooNewError indicates a persisted JSON config declares minFormat > CurrentFormat.
type FormatTooNewError struct {
	File            string
	FoundFormat     int
	SupportedFormat int
}

func (e *FormatTooNewError) Error() string {
	return fmt.Sprintf("%s (%s requires minFormat %d, current version supports <= %d)",
		ErrFormatTooNew.Error(), e.File, e.FoundFormat, e.SupportedFormat)
}

func (e *FormatTooNewError) Is(target error) bool {
	return target == ErrFormatTooNew
}

type formatMeta struct {
	SchemaVersion int `json:"schemaVersion"`
	MinFormat     int `json:"minFormat"`
}

// quarantineCorruptFile renames an unreadable JSON file to <path>.corrupt,
// or <path>.corrupt.2, <path>.corrupt.3, ... without overwriting any earlier
// corrupt snapshot.
func quarantineCorruptFile(path string) (string, error) {
	kept := path + ".corrupt"
	for n := 2; ; n++ {
		if _, err := os.Lstat(kept); errors.Is(err, fs.ErrNotExist) {
			break
		}
		kept = fmt.Sprintf("%s.corrupt.%d", path, n)
	}
	if err := os.Rename(path, kept); err != nil {
		return "", err
	}
	return kept, nil
}

func (s *Store) setFormatReadOnlyLocked(err error) {
	if err == nil {
		return
	}
	s.formatReadOnly = true
	if s.formatErr == nil {
		s.formatErr = err
	}
}

// IsFormatReadOnly reports whether the store was locked read-only because a
// config file declared minFormat > CurrentFormat.
func (s *Store) IsFormatReadOnly() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.formatReadOnly
}

// FormatReadOnlyError returns the reason the store is locked read-only, if any.
func (s *Store) FormatReadOnlyError() error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.formatErr
}

// KeptCorruptFiles returns the paths of corrupt config files quarantined during Open.
func (s *Store) KeptCorruptFiles() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, len(s.keptCorrupt))
	copy(out, s.keptCorrupt)
	return out
}

func (s *Store) checkWritableLocked() error {
	if s.lock == nil {
		return os.ErrClosed
	}
	if s.formatReadOnly {
		if s.formatErr != nil {
			return s.formatErr
		}
		return ErrFormatTooNew
	}
	return nil
}

func jsonFieldNames(v any) map[string]struct{} {
	t := reflect.TypeOf(v)
	for t.Kind() == reflect.Ptr {
		t = t.Elem()
	}
	if t.Kind() != reflect.Struct {
		return nil
	}
	fields := make(map[string]struct{}, t.NumField())
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() {
			continue
		}
		tag := f.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name, _, _ := strings.Cut(tag, ",")
		if name == "" {
			name = f.Name
		}
		fields[name] = struct{}{}
	}
	return fields
}

func extractUnknownMap(rawObj map[string]json.RawMessage, known map[string]struct{}) map[string]json.RawMessage {
	var extra map[string]json.RawMessage
	for k, v := range rawObj {
		if k == "schemaVersion" || k == "minFormat" {
			continue
		}
		if _, ok := known[k]; ok {
			continue
		}
		if extra == nil {
			extra = make(map[string]json.RawMessage)
		}
		extra[k] = append([]byte(nil), v...)
	}
	return extra
}

// 逐个检查字段名并统计实际条数，忽略已知字段的值。
// 只在确有扩展字段或非常规格式时才构建逐项原文映射。
func countKnownItems(raw []byte, known map[string]struct{}) (int, bool) {
	d := jsontext.NewDecoder(bytes.NewBuffer(raw), jsontext.AllowDuplicateNames(true), jsontext.AllowInvalidUTF8(true))
	if tok, err := d.ReadToken(); err != nil || tok.Kind() != '[' {
		return 0, false
	}
	count := 0
	for d.PeekKind() != ']' {
		count++
		if tok, err := d.ReadToken(); err != nil || tok.Kind() != '{' {
			return 0, false
		}
		for d.PeekKind() != '}' {
			key, err := d.ReadToken()
			if err != nil {
				return 0, false
			}
			if _, ok := known[key.String()]; !ok {
				return 0, false
			}
			if _, err = d.ReadValue(); err != nil {
				return 0, false
			}
		}
		if _, err := d.ReadToken(); err != nil {
			return 0, false
		}
	}
	return count, true
}

func captureSliceItemUnknowns(rawSlice json.RawMessage, sampleElem any) (map[string]map[string]json.RawMessage, int) {
	if len(bytes.TrimSpace(rawSlice)) == 0 {
		return nil, 0
	}
	known := jsonFieldNames(sampleElem)
	if count, ok := countKnownItems(rawSlice, known); ok {
		return nil, count
	}
	var items []map[string]json.RawMessage
	if err := json.Unmarshal(rawSlice, &items); err != nil {
		return nil, 0
	}
	var out map[string]map[string]json.RawMessage
	for _, item := range items {
		var id string
		if rawID, ok := item["id"]; ok {
			_ = json.Unmarshal(rawID, &id)
		}
		if id == "" {
			continue
		}
		extra := extractUnknownMap(item, known)
		if len(extra) > 0 {
			if out == nil {
				out = make(map[string]map[string]json.RawMessage)
			}
			out[id] = extra
		}
	}
	return out, len(items)
}

func mergeSliceItemUnknowns(rawSlice json.RawMessage, saved map[string]map[string]json.RawMessage) json.RawMessage {
	if len(saved) == 0 || len(bytes.TrimSpace(rawSlice)) == 0 {
		return rawSlice
	}
	var items []map[string]json.RawMessage
	if err := json.Unmarshal(rawSlice, &items); err != nil {
		return rawSlice
	}
	changed := false
	for i, item := range items {
		var id string
		if rawID, ok := item["id"]; ok {
			_ = json.Unmarshal(rawID, &id)
		}
		if id == "" {
			continue
		}
		extra, ok := saved[id]
		if !ok || len(extra) == 0 {
			continue
		}
		for k, v := range extra {
			if _, exists := item[k]; !exists {
				item[k] = v
				changed = true
			}
		}
		items[i] = item
	}
	if !changed {
		return rawSlice
	}
	b, err := json.Marshal(items)
	if err != nil {
		return rawSlice
	}
	return b
}

// readObjectFile loads an object JSON file (vault.json, prefs.json, keychain.json, sync.json)
// with schemaVersion/minFormat inspection, unknown-field preservation, and corrupt quarantine.
func (s *Store) readObjectFile(name string, dest any, arrayPreserve map[string]any) error {
	base := filepath.Base(name)
	data, err := os.ReadFile(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}

	trimmed := bytes.TrimSpace(data)
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &rawMap); err != nil {
		if kept, kErr := quarantineCorruptFile(name); kErr == nil && kept != "" {
			s.keptCorrupt = append(s.keptCorrupt, kept)
		}
		return fmt.Errorf("read %s: %w", base, err)
	}

	var meta formatMeta
	_ = json.Unmarshal(trimmed, &meta)
	if s.loadedSchema == nil {
		s.loadedSchema = make(map[string]int)
	}
	if meta.SchemaVersion > s.loadedSchema[base] {
		s.loadedSchema[base] = meta.SchemaVersion
	}

	if meta.MinFormat > CurrentFormat {
		s.setFormatReadOnlyLocked(&FormatTooNewError{
			File:            base,
			FoundFormat:     meta.MinFormat,
			SupportedFormat: CurrentFormat,
		})
		// Best-effort decode compatible fields for read-only viewing; never quarantine
		// newer-format files as corrupt even if a newer field shape differs.
		_ = json.Unmarshal(trimmed, dest)
		return nil
	}

	for fieldKey, sample := range arrayPreserve {
		if rawArr, ok := rawMap[fieldKey]; ok {
			itemExtras, count := captureSliceItemUnknowns(rawArr, sample)
			// 大型主机记录逐次扩容会反复复制之前的配置。
			if v, ok := dest.(*vault); ok && fieldKey == "hosts" && count > 0 {
				v.Hosts = make([]model.HostConfig, 0, count)
			}
			if len(itemExtras) > 0 {
				if s.unknownItems == nil {
					s.unknownItems = make(map[string]map[string]map[string]json.RawMessage)
				}
				s.unknownItems[base+":"+fieldKey] = itemExtras
			}
		}
	}

	if err := json.Unmarshal(trimmed, dest); err != nil {
		if kept, kErr := quarantineCorruptFile(name); kErr == nil && kept != "" {
			s.keptCorrupt = append(s.keptCorrupt, kept)
		}
		return fmt.Errorf("read %s: %w", base, err)
	}

	if s.unknownTop == nil {
		s.unknownTop = make(map[string]map[string]json.RawMessage)
	}
	known := jsonFieldNames(dest)
	if extra := extractUnknownMap(rawMap, known); len(extra) > 0 {
		s.unknownTop[base] = extra
	}
	return nil
}

// writeObjectFileLocked atomically persists an object JSON file while enforcing
// format read-only lock, stamping schemaVersion/minFormat, and restoring any
// preserved unknown fields.
func (s *Store) writeObjectFileLocked(name string, value any, arrayFields []string) error {
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	base := filepath.Base(name)
	schemaVer := max(CurrentSchemaVersion, s.loadedSchema[base])
	// 保持磁盘字段顺序与旧版一致。只有需要合并扩展字段时才把整库转成原文映射。
	if v, ok := value.(vault); ok && len(s.unknownTop[base]) == 0 && len(s.unknownItems[base+":groups"]) == 0 && len(s.unknownItems[base+":hosts"]) == 0 {
		return writeJSON(name, struct {
			vault
			MinFormat     int `json:"minFormat"`
			SchemaVersion int `json:"schemaVersion"`
		}{v, CurrentFormat, schemaVer})
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	var outMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &outMap); err != nil {
		return err
	}
	for k, v := range s.unknownTop[base] {
		if _, exists := outMap[k]; !exists {
			outMap[k] = v
		}
	}
	for _, fieldKey := range arrayFields {
		if rawArr, ok := outMap[fieldKey]; ok {
			if savedItems := s.unknownItems[base+":"+fieldKey]; len(savedItems) > 0 {
				outMap[fieldKey] = mergeSliceItemUnknowns(rawArr, savedItems)
			}
		}
	}
	svBytes, _ := json.Marshal(schemaVer)
	mfBytes, _ := json.Marshal(CurrentFormat)
	outMap["schemaVersion"] = svBytes
	outMap["minFormat"] = mfBytes

	formatted, err := json.MarshalIndent(outMap, "", "  ")
	if err != nil {
		return err
	}
	return WriteAtomic(name, formatted)
}

// readListManaged loads either a legacy JSON array ([...]) or a wrapped envelope
// ({"schemaVersion":...,"minFormat":...,"items":[...]}) while preserving unknown
// item fields, checking minFormat, and quarantining corrupt files on writable Open.
func readListManaged[T any](s *Store, file string) ([]T, bool, error) {
	base := filepath.Base(file)
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, false, err
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) > 0 && trimmed[0] == '{' {
		var envelope struct {
			SchemaVersion int             `json:"schemaVersion"`
			MinFormat     int             `json:"minFormat"`
			Items         json.RawMessage `json:"items"`
		}
		if err := json.Unmarshal(trimmed, &envelope); err != nil {
			if s != nil {
				if kept, kErr := quarantineCorruptFile(file); kErr == nil && kept != "" {
					s.keptCorrupt = append(s.keptCorrupt, kept)
				}
			}
			return nil, false, err
		}
		if s != nil {
			if s.loadedSchema == nil {
				s.loadedSchema = make(map[string]int)
			}
			if envelope.SchemaVersion > s.loadedSchema[base] {
				s.loadedSchema[base] = envelope.SchemaVersion
			}
			var rawTop map[string]json.RawMessage
			if _ = json.Unmarshal(trimmed, &rawTop); rawTop != nil {
				if s.unknownTop == nil {
					s.unknownTop = make(map[string]map[string]json.RawMessage)
				}
				if extra := extractUnknownMap(rawTop, map[string]struct{}{"items": {}}); len(extra) > 0 {
					s.unknownTop[base] = extra
				}
			}
			if envelope.MinFormat > CurrentFormat {
				s.setFormatReadOnlyLocked(&FormatTooNewError{
					File:            base,
					FoundFormat:     envelope.MinFormat,
					SupportedFormat: CurrentFormat,
				})
				var list []T
				_ = json.Unmarshal(envelope.Items, &list)
				if list == nil {
					list = []T{}
				}
				return list, true, nil
			}
		}
		var list []T
		if err := json.Unmarshal(envelope.Items, &list); err != nil {
			if s != nil {
				if kept, kErr := quarantineCorruptFile(file); kErr == nil && kept != "" {
					s.keptCorrupt = append(s.keptCorrupt, kept)
				}
			}
			return nil, false, err
		}
		if list == nil {
			return nil, false, fmt.Errorf("%s: expected array", base)
		}
		if s != nil {
			var sample T
			if itemExtras, _ := captureSliceItemUnknowns(envelope.Items, sample); len(itemExtras) > 0 {
				if s.unknownItems == nil {
					s.unknownItems = make(map[string]map[string]map[string]json.RawMessage)
				}
				s.unknownItems[base+":items"] = itemExtras
			}
		}
		return list, true, nil
	}

	var list []T
	if err := json.Unmarshal(trimmed, &list); err != nil {
		if s != nil {
			if kept, kErr := quarantineCorruptFile(file); kErr == nil && kept != "" {
				s.keptCorrupt = append(s.keptCorrupt, kept)
			}
		}
		return nil, false, err
	}
	if list == nil {
		if s != nil {
			if kept, kErr := quarantineCorruptFile(file); kErr == nil && kept != "" {
				s.keptCorrupt = append(s.keptCorrupt, kept)
			}
		}
		return nil, false, fmt.Errorf("%s: expected array", base)
	}
	if s != nil {
		var sample T
		if itemExtras, _ := captureSliceItemUnknowns(trimmed, sample); len(itemExtras) > 0 {
			if s.unknownItems == nil {
				s.unknownItems = make(map[string]map[string]map[string]json.RawMessage)
			}
			s.unknownItems[base+":items"] = itemExtras
		}
	}
	return list, false, nil
}

func (s *Store) writeListFileLocked(file string, items any) error {
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	base := filepath.Base(file)
	rawArr, err := json.Marshal(items)
	if err != nil {
		return err
	}
	if savedItems := s.unknownItems[base+":items"]; len(savedItems) > 0 {
		rawArr = mergeSliceItemUnknowns(rawArr, savedItems)
	}
	if s.listEnveloped[base] {
		outMap := make(map[string]json.RawMessage)
		for k, v := range s.unknownTop[base] {
			outMap[k] = v
		}
		schemaVer := CurrentSchemaVersion
		if prev := s.loadedSchema[base]; prev > schemaVer {
			schemaVer = prev
		}
		outMap["schemaVersion"], _ = json.Marshal(schemaVer)
		outMap["minFormat"], _ = json.Marshal(CurrentFormat)
		outMap["items"] = rawArr
		formatted, err := json.MarshalIndent(outMap, "", "  ")
		if err != nil {
			return err
		}
		return WriteAtomic(file, formatted)
	}
	var buf bytes.Buffer
	if err := json.Indent(&buf, rawArr, "", "  "); err != nil {
		return err
	}
	return WriteAtomic(file, buf.Bytes())
}

// cloneRawMap returns a deep-enough copy of unknown raw JSON entries.
func cloneRawMap(src map[string]json.RawMessage) map[string]json.RawMessage {
	if len(src) == 0 {
		return nil
	}
	return maps.Clone(src)
}
