use rusqlite::{Connection, Result};
use std::path::{Path, PathBuf};

pub fn backup_database(db_path: &PathBuf) -> std::result::Result<(), String> {
    if !db_path.exists() {
        return Ok(());
    }
    
    let parent_dir = db_path.parent().unwrap_or(Path::new(""));
    let backups_dir = parent_dir.join("backups");
    std::fs::create_dir_all(&backups_dir).map_err(|e| e.to_string())?;
    
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let backup_filename = format!("skillhub_{}.sqlite.bak", today);
    let backup_path = backups_dir.join(&backup_filename);
    
    // 只有今天没有日常备份过才备份
    if !backup_path.exists() {
        std::fs::copy(db_path, &backup_path).map_err(|e| e.to_string())?;
    }
    
    // 仅清理超过 7 份的日常启动备份（严格限定 skillhub_ 前缀，避免按字母序误删 pre_restore_ 恢复前保护快照）
    prune_backups_with_prefix(&backups_dir, "skillhub_", 7);
    
    Ok(())
}

/// 在执行“恢复备份”覆盖数据库前，基于当前活跃连接强制生成带精确时间戳的一致性保护快照
pub fn backup_database_before_restore(
    conn: &Connection,
    db_path: &Path,
) -> std::result::Result<PathBuf, String> {
    let parent_dir = db_path.parent().unwrap_or(Path::new(""));
    let backups_dir = parent_dir.join("backups");
    std::fs::create_dir_all(&backups_dir).map_err(|e| e.to_string())?;

    let stamp = chrono::Local::now().format("%Y-%m-%d_%H%M%S").to_string();
    let mut backup_path = backups_dir.join(format!("pre_restore_{}.sqlite.bak", stamp));
    let mut seq = 1usize;
    while backup_path.exists() {
        backup_path = backups_dir.join(format!("pre_restore_{}_{}.sqlite.bak", stamp, seq));
        seq += 1;
    }

    let backup_str = backup_path.to_string_lossy().to_string();
    if let Err(vacuum_err) = conn.execute("VACUUM INTO ?1", rusqlite::params![backup_str]) {
        // 若当前数据库为空或特殊状态下 VACUUM INTO 失败，回退为直接文件拷贝
        if db_path.exists() {
            std::fs::copy(db_path, &backup_path)
                .map_err(|e| format!("{} (fallback copy error: {})", vacuum_err, e))?;
        } else {
            return Err(vacuum_err.to_string());
        }
    }

    // 独立保留最近 5 份恢复前保护快照，与日常启动备份互不干扰
    prune_backups_with_prefix(&backups_dir, "pre_restore_", 5);

    Ok(backup_path)
}

fn prune_backups_with_prefix(backups_dir: &Path, prefix: &str, keep: usize) {
    let mut backups = vec![];
    if let Ok(entries) = std::fs::read_dir(backups_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if fname.starts_with(prefix) && fname.ends_with(".sqlite.bak") {
                backups.push(path);
            }
        }
    }

    backups.sort();

    if backups.len() > keep {
        let count_to_remove = backups.len() - keep;
        for path in backups.into_iter().take(count_to_remove) {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub fn init_db(db_path: &PathBuf) -> Result<Connection> {
    let mut conn = Connection::open(db_path)?;

    // Create tables if they don't exist
    conn.execute(
        "CREATE TABLE IF NOT EXISTS source_directories (
            id TEXT PRIMARY KEY,
            path TEXT NOT NULL UNIQUE,
            label TEXT NOT NULL,
            source_type TEXT NOT NULL,
            is_default BOOLEAN NOT NULL DEFAULT 0,
            icon TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_protected BOOLEAN NOT NULL DEFAULT 0,
            added_at DATETIME NOT NULL
        )",
        [],
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS repositories (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            github_url TEXT,
            local_path TEXT NOT NULL UNIQUE,
            source_dir_id TEXT NOT NULL,
            source_type TEXT NOT NULL,
            current_branch TEXT,
            current_commit TEXT,
            last_checked DATETIME,
            has_updates BOOLEAN NOT NULL DEFAULT 0,
            added_at DATETIME NOT NULL,
            FOREIGN KEY (source_dir_id) REFERENCES source_directories(id)
        )",
        [],
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS skills (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            local_path TEXT NOT NULL UNIQUE,
            repo_id TEXT,
            source_dir_id TEXT NOT NULL,
            relative_path TEXT NOT NULL,
            source_type TEXT NOT NULL,
            installed_at DATETIME NOT NULL,
            updated_at DATETIME NOT NULL,
            is_active BOOLEAN NOT NULL DEFAULT 1,
            category TEXT NOT NULL DEFAULT 'Other',
            tags TEXT,
            skill_scope TEXT NOT NULL DEFAULT 'repo',
            online_url TEXT,
            is_favorite BOOLEAN NOT NULL DEFAULT 0,
            use_count INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY (repo_id) REFERENCES repositories(id),
            FOREIGN KEY (source_dir_id) REFERENCES source_directories(id)
        )",
        [],
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS agent_configs (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL,
            config_path TEXT NOT NULL,
            skills_path TEXT NOT NULL,
            sync_method TEXT NOT NULL,
            version TEXT,
            is_enabled BOOLEAN NOT NULL DEFAULT 1
        )",
        [],
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS sync_records (
            skill_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            sync_type TEXT NOT NULL,
            synced_path TEXT NOT NULL,
            synced_at DATETIME NOT NULL,
            status TEXT NOT NULL,
            PRIMARY KEY (skill_id, agent_id),
            FOREIGN KEY (skill_id) REFERENCES skills(id),
            FOREIGN KEY (agent_id) REFERENCES agent_configs(id)
        )",
        [],
    )?;
    
    // Prompt 分组表
    conn.execute(
        "CREATE TABLE IF NOT EXISTS prompt_groups (
            id         TEXT PRIMARY KEY,
            name       TEXT NOT NULL,
            icon       TEXT,
            color      TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL
        )",
        [],
    )?;

    // 提示词主表
    conn.execute(
        "CREATE TABLE IF NOT EXISTS prompts (
            id          TEXT PRIMARY KEY,
            title       TEXT NOT NULL,
            content     TEXT NOT NULL,
            description TEXT,
            group_id    TEXT,
            tags        TEXT,
            is_favorite BOOLEAN NOT NULL DEFAULT 0,
            use_count   INTEGER NOT NULL DEFAULT 0,
            variables   TEXT,
            version     INTEGER NOT NULL DEFAULT 1,
            created_at  DATETIME NOT NULL,
            updated_at  DATETIME NOT NULL,
            deleted_at  DATETIME,
            FOREIGN KEY (group_id) REFERENCES prompt_groups(id) ON DELETE SET NULL
        )",
        [],
    )?;

    // 提示词版本历史表
    conn.execute(
        "CREATE TABLE IF NOT EXISTS prompt_versions (
            id          TEXT PRIMARY KEY,
            prompt_id   TEXT NOT NULL,
            content     TEXT NOT NULL,
            version     INTEGER NOT NULL,
            change_note TEXT,
            created_at  DATETIME NOT NULL,
            FOREIGN KEY (prompt_id) REFERENCES prompts(id) ON DELETE CASCADE
        )",
        [],
    )?;

    // 通用偏好设置表
    conn.execute(
        "CREATE TABLE IF NOT EXISTS app_settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )",
        [],
    )?;

    // 资源中心：订阅的远程技能仓库表
    conn.execute(
        "CREATE TABLE IF NOT EXISTS subscribed_repos (
            id              TEXT PRIMARY KEY,
            host            TEXT NOT NULL DEFAULT 'github.com',
            owner           TEXT NOT NULL,
            repo            TEXT NOT NULL,
            branch          TEXT NOT NULL DEFAULT '',
            enabled         BOOLEAN NOT NULL DEFAULT 1,
            last_commit_sha TEXT,
            skill_count     INTEGER NOT NULL DEFAULT 0,
            last_synced_at  DATETIME,
            created_at      DATETIME NOT NULL
        )",
        [],
    )?;

    // 资源中心：订阅仓库扫描出的技能索引缓存表
    conn.execute(
        "CREATE TABLE IF NOT EXISTS subscribed_repo_skills (
            id            TEXT PRIMARY KEY,
            repo_id       TEXT NOT NULL,
            skill_name    TEXT NOT NULL,
            display_name  TEXT,
            description   TEXT NOT NULL DEFAULT '',
            subpath       TEXT NOT NULL,
            skill_md_path TEXT NOT NULL,
            tree_sha      TEXT,
            tags          TEXT,
            FOREIGN KEY (repo_id) REFERENCES subscribed_repos(id) ON DELETE CASCADE
        )",
        [],
    )?;

    // 资源中心：通用远程数据缓存表（Linkly AI 每日榜单 CSV、Git Tree 等）
    conn.execute(
        "CREATE TABLE IF NOT EXISTS resource_cache (
            cache_key   TEXT PRIMARY KEY,
            payload     TEXT NOT NULL,
            etag_or_sha TEXT,
            updated_at  DATETIME NOT NULL
        )",
        [],
    )?;

    // 资源中心：多站点只读访问令牌表（如 github.com、自建 GitLab）
    conn.execute(
        "CREATE TABLE IF NOT EXISTS host_tokens (
            host       TEXT PRIMARY KEY,
            token      TEXT NOT NULL,
            updated_at DATETIME NOT NULL
        )",
        [],
    )?;

    // 执行数据库迁移
    run_migrations(&mut conn)?;

    Ok(conn)
}

fn run_migrations(conn: &mut Connection) -> Result<()> {
    let mut user_version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    
    if user_version == 0 {
        migrate_v0_to_v1(conn)?;
        conn.execute("PRAGMA user_version = 1", [])?;
        user_version = 1;
    }

    if user_version < 2 {
        migrate_v1_to_v2(conn)?;
        conn.execute("PRAGMA user_version = 2", [])?;
        user_version = 2;
        let _ = user_version;
    }
    
    // Future migrations go here:
    // if user_version < 3 { ... }
    
    Ok(())
}

/// v1 -> v2：为 agent_configs 增加 is_enabled 字段以支持非破坏性启停开关
fn migrate_v1_to_v2(conn: &Connection) -> Result<()> {
    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(agent_configs)") {
        let mut has_is_enabled = false;
        if let Ok(rows_iter) = stmt.query_map([], |row| row.get::<_, String>(1)) {
            for name in rows_iter.flatten() {
                if name == "is_enabled" {
                    has_is_enabled = true;
                }
            }
        }
        if !has_is_enabled {
            let _ = conn.execute(
                "ALTER TABLE agent_configs ADD COLUMN is_enabled BOOLEAN NOT NULL DEFAULT 1",
                [],
            );
        }
    }
    Ok(())
}

fn migrate_v0_to_v1(conn: &Connection) -> Result<()> {
    // skills 迁移
    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(skills)") {
        let mut has_category = false;
        let mut has_tags = false;
        let mut has_skill_scope = false;
        let mut has_online_url = false;
        let mut has_is_favorite = false;
        let mut has_use_count = false;
        
        let rows = stmt.query_map([], |row| {
            let name: String = row.get(1)?;
            Ok(name)
        });
        
        if let Ok(rows_iter) = rows {
            for name_result in rows_iter {
                if let Ok(name) = name_result {
                    if name == "category" { has_category = true; }
                    if name == "tags" { has_tags = true; }
                    if name == "skill_scope" { has_skill_scope = true; }
                    if name == "online_url" { has_online_url = true; }
                    if name == "is_favorite" { has_is_favorite = true; }
                    if name == "use_count" { has_use_count = true; }
                }
            }
        }
        
        if !has_category { let _ = conn.execute("ALTER TABLE skills ADD COLUMN category TEXT NOT NULL DEFAULT 'Other'", []); }
        if !has_tags { let _ = conn.execute("ALTER TABLE skills ADD COLUMN tags TEXT", []); }
        if !has_skill_scope { let _ = conn.execute("ALTER TABLE skills ADD COLUMN skill_scope TEXT NOT NULL DEFAULT 'repo'", []); }
        if !has_online_url { let _ = conn.execute("ALTER TABLE skills ADD COLUMN online_url TEXT", []); }
        if !has_is_favorite { let _ = conn.execute("ALTER TABLE skills ADD COLUMN is_favorite BOOLEAN NOT NULL DEFAULT 0", []); }
        if !has_use_count { let _ = conn.execute("ALTER TABLE skills ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0", []); }
    }

    // source_directories 迁移
    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(source_directories)") {
        let mut has_icon = false;
        let mut has_sort_order = false;
        let mut has_is_protected = false;
        
        let rows = stmt.query_map([], |row| {
            let name: String = row.get(1)?;
            Ok(name)
        });
        
        if let Ok(rows_iter) = rows {
            for name_result in rows_iter {
                if let Ok(name) = name_result {
                    if name == "icon" { has_icon = true; }
                    if name == "sort_order" { has_sort_order = true; }
                    if name == "is_protected" { has_is_protected = true; }
                }
            }
        }
        
        if !has_icon { let _ = conn.execute("ALTER TABLE source_directories ADD COLUMN icon TEXT", []); }
        if !has_sort_order { let _ = conn.execute("ALTER TABLE source_directories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0", []); }
        if !has_is_protected { let _ = conn.execute("ALTER TABLE source_directories ADD COLUMN is_protected BOOLEAN NOT NULL DEFAULT 0", []); }
    }

    // prompts 迁移
    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(prompts)") {
        let mut has_deleted_at = false;
        let rows = stmt.query_map([], |row| {
            let name: String = row.get(1)?;
            Ok(name)
        });
        
        if let Ok(rows_iter) = rows {
            for name_result in rows_iter {
                if let Ok(name) = name_result {
                    if name == "deleted_at" { has_deleted_at = true; }
                }
            }
        }
        
        if !has_deleted_at { let _ = conn.execute("ALTER TABLE prompts ADD COLUMN deleted_at DATETIME", []); }
    }

    Ok(())
}

use crate::models::{Skill, SourceDirectory};
use rusqlite::params;
use crate::scanner::ScannedSkill;

pub fn get_all_skills(db: &Connection) -> Result<Vec<Skill>, String> {
    let mut stmt = db.prepare("SELECT id, name, description, local_path, repo_id, source_dir_id, relative_path, source_type, installed_at, updated_at, is_active, category, tags, skill_scope, online_url, is_favorite, use_count FROM skills").map_err(|e| e.to_string())?;
    let skill_iter = stmt.query_map([], |row| {
        Ok(Skill {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            local_path: row.get(3)?,
            repo_id: row.get(4)?,
            source_dir_id: row.get(5)?,
            relative_path: row.get(6)?,
            source_type: row.get(7)?,
            installed_at: row.get(8)?,
            updated_at: row.get(9)?,
            is_active: row.get(10)?,
            category: row.get(11)?,
            tags: row.get(12)?,
            skill_scope: row.get::<_, Option<String>>(13)?.unwrap_or_else(|| "repo".to_string()),
            online_url: row.get(14)?,
            is_favorite: row.get(15)?,
            use_count: row.get(16)?,
        })
    }).map_err(|e| e.to_string())?;
    
    let mut skills = Vec::new();
    for skill in skill_iter {
        skills.push(skill.map_err(|e| e.to_string())?);
    }
    Ok(skills)
}

use crate::models::GroupedRepo;
use std::collections::HashMap;

pub fn get_repositories_with_skills(db: &Connection) -> Result<Vec<GroupedRepo>, String> {
    let skills = get_all_skills(db)?;
    let dirs = get_source_directories(db)?;
    
    let mut dir_map = HashMap::new();
    for dir in dirs {
        dir_map.insert(dir.id.clone(), dir);
    }

    let mut repo_map: HashMap<String, GroupedRepo> = HashMap::new();

    for skill in skills {
        let mut repo_name = skill.name.clone();
        let mut repo_path = skill.local_path.clone();

        if let Some(dir) = dir_map.get(&skill.source_dir_id) {
            if skill.local_path.starts_with(&dir.path) {
                let relative_path = &skill.local_path[dir.path.len()..];
                let parts: Vec<&str> = relative_path.split(|c| c == '/' || c == '\\').filter(|s| !s.is_empty()).collect();
                if !parts.is_empty() {
                    repo_name = parts[0].to_string();
                    let separator = if dir.path.contains('\\') { "\\" } else { "/" };
                    let safe_dir = if dir.path.ends_with(separator) {
                        &dir.path[..dir.path.len() - 1]
                    } else {
                        &dir.path
                    };
                    repo_path = format!("{}{}{}", safe_dir, separator, repo_name);
                } else {
                    repo_path = dir.path.clone();
                    repo_name = dir.path.split(|c| c == '/' || c == '\\').filter(|s| !s.is_empty()).last().unwrap_or(&dir.path).to_string();
                }
            }
        }

        let exists = std::path::Path::new(&repo_path).exists();
        let repo = repo_map.entry(repo_path.clone()).or_insert_with(|| GroupedRepo {
            id: repo_path.clone(),
            name: repo_name.clone(),
            path: repo_path.clone(),
            source_type: skill.source_type.clone(),
            source_dir_id: Some(skill.source_dir_id.clone()),
            installed_at: skill.installed_at.clone(),
            updated_at: skill.updated_at.clone(),
            skills: Vec::new(),
            category: None,
            is_missing: !exists,
            repo_type: "single".to_string(), // 在所有技能收集完后再推断
            author: None,
        });

        if !repo.skills.iter().any(|s| s.id == skill.id) {
            repo.skills.push(skill.clone());
        }
        if skill.updated_at > repo.updated_at {
            repo.updated_at = skill.updated_at.clone();
        }
        if skill.installed_at < repo.installed_at {
            repo.installed_at = skill.installed_at.clone();
        }
    }
    
    for dir in dir_map.values() {
        let _exists = std::path::Path::new(&dir.path).exists();
        // Here we do not add empty source directories as repos anymore.
        // The is_missing status for SourceDirectories is returned via get_source_directories
    }

    let mut result: Vec<GroupedRepo> = repo_map.into_values().collect();

    for repo in &mut result {
        repo.category = None;
        repo.skills.sort_by(|a, b| a.name.cmp(&b.name));
        
        // 推断 repo_type
        if repo.skills.len() >= 2 {
            repo.repo_type = "collection".to_string();
        } else {
            repo.repo_type = "single".to_string();
        }

        // 解析远程来源作者（优先兼容单技能溯源文件 .skillhub-source.json，其次回退 .git/config）
        if let Some(meta) = crate::resource_hub::read_source_meta(std::path::Path::new(&repo.path)) {
            if !meta.owner.trim().is_empty() {
                repo.author = Some(meta.owner);
            }
            if repo.source_type == "local" {
                repo.source_type = "github".to_string();
            }
        } else if repo.source_type == "github" {
            let git_config_path = std::path::Path::new(&repo.path).join(".git/config");
            if let Ok(config_content) = std::fs::read_to_string(git_config_path) {
                // 简单查找 url = https://github.com/owner/repo.git 或者 git@github.com:owner/repo.git
                for line in config_content.lines() {
                    let line = line.trim();
                    if line.starts_with("url = ") {
                        let url = line.trim_start_matches("url = ");
                        if let Some(owner) = extract_github_owner(url) {
                            repo.author = Some(owner);
                            break;
                        }
                    }
                }
            }
        }
    }

    result.sort_by(|a, b| b.installed_at.cmp(&a.installed_at));

    Ok(result)
}

fn extract_github_owner(url: &str) -> Option<String> {
    // 提取类似 https://github.com/owner/repo.git 或者 git@github.com:owner/repo.git 中的 owner
    if url.starts_with("https://github.com/") {
        let path = url.trim_start_matches("https://github.com/");
        return path.split('/').next().map(|s| s.to_string());
    } else if url.starts_with("git@github.com:") {
        let path = url.trim_start_matches("git@github.com:");
        return path.split('/').next().map(|s| s.to_string());
    }
    None
}

pub fn update_skill_metadata(db: &Connection, id: &str, name: &str, description: &str, category: &str, tags: Option<&str>) -> Result<(), String> {
    db.execute(
        "UPDATE skills SET name = ?1, description = ?2, category = ?3, tags = ?4, updated_at = ?5 WHERE id = ?6",
        params![name, description, category, tags, chrono::Utc::now().to_rfc3339(), id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn update_skill_tags(db: &Connection, id: &str, tags: Option<&str>) -> Result<(), String> {
    db.execute(
        "UPDATE skills SET tags = ?1, updated_at = ?2 WHERE id = ?3",
        params![tags, chrono::Utc::now().to_rfc3339(), id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn increment_skill_use_count(db: &Connection, id: &str) -> Result<(), String> {
    db.execute(
        "UPDATE skills SET use_count = use_count + 1, updated_at = ?1 WHERE id = ?2",
        params![chrono::Utc::now().to_rfc3339(), id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn toggle_skill_favorite(db: &Connection, id: &str) -> Result<(), String> {
    db.execute(
        "UPDATE skills SET is_favorite = NOT is_favorite, updated_at = ?1 WHERE id = ?2",
        params![chrono::Utc::now().to_rfc3339(), id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn update_source_directory_icon(db: &Connection, id: &str, icon: Option<String>) -> Result<(), String> {
    db.execute(
        "UPDATE source_directories SET icon = ?1 WHERE id = ?2",
        rusqlite::params![icon, id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn update_source_directories_order(db: &Connection, ids: Vec<String>) -> Result<(), String> {
    for (i, id) in ids.iter().enumerate() {
        db.execute(
            "UPDATE source_directories SET sort_order = ?1 WHERE id = ?2",
            rusqlite::params![i as i64, id],
        )
        .map_err(|e| format!("Failed to update sort_order: {}", e))?;
    }
    Ok(())
}

pub fn rename_source_directory(db: &Connection, id: &str, new_label: &str) -> Result<(), String> {
    db.execute(
        "UPDATE source_directories SET label = ?1 WHERE id = ?2",
        rusqlite::params![new_label, id],
    )
    .map_err(|e| format!("Failed to update label: {}", e))?;
    Ok(())
}

pub fn get_sync_records_for_source_directory(db: &Connection, source_dir_id: &str) -> Result<Vec<SyncRecord>, String> {
    let mut stmt = db.prepare(
        "SELECT sr.skill_id, sr.agent_id, sr.sync_type, sr.synced_path, sr.synced_at, sr.status
         FROM sync_records sr
         INNER JOIN skills s ON sr.skill_id = s.id
         WHERE s.source_dir_id = ?1"
    ).map_err(|e| e.to_string())?;

    let iter = stmt.query_map(params![source_dir_id], |row| {
        Ok(SyncRecord {
            skill_id: row.get(0)?,
            agent_id: row.get(1)?,
            sync_type: row.get(2)?,
            synced_path: row.get(3)?,
            synced_at: row.get(4)?,
            status: row.get(5)?,
        })
    }).map_err(|e| e.to_string())?;

    let mut records = Vec::new();
    for r in iter {
        records.push(r.map_err(|e| e.to_string())?);
    }
    Ok(records)
}

pub fn remove_source_directory(db: &Connection, id: &str) -> Result<(), String> {
    // 先清理该技能库下技能关联的 Agent 同步记录，避免残留孤儿记录
    db.execute(
        "DELETE FROM sync_records WHERE skill_id IN (SELECT id FROM skills WHERE source_dir_id = ?1)",
        rusqlite::params![id],
    ).map_err(|e| format!("Failed to delete sync records: {}", e))?;

    db.execute(
        "DELETE FROM skills WHERE source_dir_id = ?1",
        rusqlite::params![id],
    ).map_err(|e| format!("Failed to delete skills: {}", e))?;

    db.execute(
        "DELETE FROM repositories WHERE source_dir_id = ?1",
        rusqlite::params![id],
    ).map_err(|e| format!("Failed to delete repositories: {}", e))?;

    db.execute(
        "DELETE FROM source_directories WHERE id = ?1",
        rusqlite::params![id],
    ).map_err(|e| format!("Failed to delete source directory: {}", e))?;
    Ok(())
}

pub fn get_source_directory_by_id(db: &Connection, id: &str) -> Result<Option<crate::models::SourceDirectory>, String> {
    let mut stmt = db.prepare("SELECT id, path, label, source_type, is_default, icon, sort_order, is_protected, added_at FROM source_directories WHERE id = ?1").map_err(|e| e.to_string())?;
    let mut dir_iter = stmt.query_map(rusqlite::params![id], |row| {
        let path_str: String = row.get(1)?;
        Ok(crate::models::SourceDirectory {
            id: row.get(0)?,
            path: path_str.clone(),
            label: row.get(2)?,
            source_type: row.get(3)?,
            is_default: row.get(4)?,
            icon: row.get(5)?,
            sort_order: row.get(6)?,
            is_protected: row.get(7)?,
            is_missing: !std::path::Path::new(&path_str).exists(),
            added_at: row.get(8)?,
        })
    }).map_err(|e| e.to_string())?;
    
    if let Some(dir) = dir_iter.next() {
        Ok(Some(dir.map_err(|e| e.to_string())?))
    } else {
        Ok(None)
    }
}
pub fn get_source_directories(db: &Connection) -> Result<Vec<SourceDirectory>, String> {
    let mut stmt = db.prepare("SELECT id, path, label, source_type, is_default, icon, sort_order, is_protected, added_at FROM source_directories ORDER BY sort_order ASC, added_at DESC").map_err(|e| e.to_string())?;
    let dir_iter = stmt.query_map([], |row| {
        let path_str: String = row.get(1)?;
        Ok(SourceDirectory {
            id: row.get(0)?,
            path: path_str.clone(),
            label: row.get(2)?,
            source_type: row.get(3)?,
            is_default: row.get(4)?,
            icon: row.get(5)?,
            sort_order: row.get(6)?,
            is_protected: row.get(7)?,
            is_missing: !std::path::Path::new(&path_str).exists(),
            added_at: row.get(8)?,
        })
    }).map_err(|e| e.to_string())?;
    
    let mut dirs = Vec::new();
    for dir in dir_iter {
        dirs.push(dir.map_err(|e| e.to_string())?);
    }
    Ok(dirs)
}

pub fn insert_source_directory(db: &Connection, path: &str, dir_type: &str) -> Result<String, String> {
    // 如果已经存在该路径，则直接复用返回其 ID
    if let Ok(existing_id) = db.query_row::<String, _, _>(
        "SELECT id FROM source_directories WHERE path = ?1",
        rusqlite::params![path],
        |row| row.get(0)
    ) {
        return Ok(existing_id);
    }

    let id = uuid::Uuid::new_v4().to_string();
    let added_at = chrono::Utc::now().to_rfc3339();
    let label = std::path::PathBuf::from(path).file_name().unwrap_or_default().to_string_lossy().to_string();
    
    db.execute(
        "INSERT INTO source_directories (id, path, label, source_type, is_default, icon, sort_order, is_protected, added_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        rusqlite::params![
            id,
            path,
            label,
            dir_type,
            false,
            Option::<String>::None,
            0,
            false,
            added_at
        ],
    ).map_err(|e| e.to_string())?;
    
    Ok(id)
}

fn is_in_git_repo(path: &std::path::Path) -> bool {
    let mut current = path;
    loop {
        if current.join(".git").exists() || current.join(".skillhub-source.json").exists() {
            return true;
        }
        match current.parent() {
            Some(p) => current = p,
            None => return false,
        }
    }
}

pub fn insert_skill(db: &Connection, skill: &ScannedSkill, source_dir_id: &str, source_type: &str) -> Result<(), String> {
    let id = uuid::Uuid::new_v4().to_string();
    let installed_at = chrono::Utc::now().to_rfc3339();
    let updated_at = &skill.updated_at;
    
    let mut actual_source_type = source_type.to_string();
    if actual_source_type == "local" {
        if is_in_git_repo(std::path::Path::new(&skill.local_path)) {
            actual_source_type = "github".to_string();
        }
    }

    db.execute(
        "INSERT INTO skills (id, name, description, local_path, repo_id, source_dir_id, relative_path, source_type, installed_at, updated_at, is_active, category, tags, skill_scope, is_favorite, use_count) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, 0)
         ON CONFLICT(local_path) DO UPDATE SET name=excluded.name, description=excluded.description, updated_at=excluded.updated_at, source_type=excluded.source_type, category=excluded.category, skill_scope=excluded.skill_scope, source_dir_id=excluded.source_dir_id",
        params![
            id,
            skill.name,
            skill.description,
            skill.local_path,
            None::<String>, // repo_id
            source_dir_id, // source_dir_id
            skill.relative_path,
            actual_source_type,
            installed_at,
            updated_at,
            true,
            skill.category,
            skill.tags,
            skill.skill_scope
        ],
    ).map_err(|e| e.to_string())?;
    
    Ok(())
}

pub fn add_online_skill(
    db: &Connection,
    id: &str,
    url: &str,
    name: &str,
    description: &str,
    source_dir_id: &str,
    now: &str,
) -> Result<(), String> {
    db.execute(
        "INSERT INTO skills (id, name, description, local_path, repo_id, source_dir_id, relative_path, source_type, installed_at, updated_at, is_active, category, tags, skill_scope, online_url, is_favorite, use_count) 
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 0, 0)
         ON CONFLICT(local_path) DO UPDATE SET name=excluded.name, description=excluded.description, updated_at=excluded.updated_at, online_url=excluded.online_url",
        params![
            id,
            name,
            description,
            url, // local_path 用 url 代替
            None::<String>,
            source_dir_id,
            "", // relative_path
            "online", // source_type
            now,
            now,
            true,
            "Other",
            None::<String>,
            "repo",
            url
        ],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

use crate::models::{AgentConfig, SyncRecord};

pub fn get_all_agents(db: &Connection) -> Result<Vec<AgentConfig>, String> {
    let mut stmt = db.prepare(
        "SELECT id, name, display_name, config_path, skills_path, sync_method, version, COALESCE(is_enabled, 1) FROM agent_configs ORDER BY rowid ASC"
    ).map_err(|e| e.to_string())?;
    let iter = stmt.query_map([], |row| {
        let enabled_int: i64 = row.get(7)?;
        Ok(AgentConfig {
            id: row.get(0)?,
            name: row.get(1)?,
            display_name: row.get(2)?,
            config_path: row.get(3)?,
            skills_path: row.get(4)?,
            sync_method: row.get(5)?,
            version: row.get(6)?,
            is_enabled: enabled_int != 0,
        })
    }).map_err(|e| e.to_string())?;
    
    let mut agents = Vec::new();
    for a in iter {
        agents.push(a.map_err(|e| e.to_string())?);
    }
    Ok(agents)
}

pub fn insert_agent_config(db: &Connection, agent: &AgentConfig) -> Result<(), String> {
    db.execute(
        "INSERT INTO agent_configs (id, name, display_name, config_path, skills_path, sync_method, version, is_enabled) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(name) DO UPDATE SET display_name=excluded.display_name, config_path=excluded.config_path, skills_path=excluded.skills_path, sync_method=excluded.sync_method, version=excluded.version, is_enabled=excluded.is_enabled",
        params![
            agent.id,
            agent.name,
            agent.display_name,
            agent.config_path,
            agent.skills_path,
            agent.sync_method,
            agent.version,
            if agent.is_enabled { 1 } else { 0 },
        ],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// 按 ID 更新已存在的客户端配置（带唯一标识重名校验）
pub fn update_agent_config(db: &Connection, agent: &AgentConfig) -> Result<(), String> {
    let conflict_count: i64 = db.query_row(
        "SELECT COUNT(1) FROM agent_configs WHERE LOWER(name) = LOWER(?1) AND id != ?2",
        params![agent.name, agent.id],
        |row| row.get(0),
    ).map_err(|e| e.to_string())?;
    if conflict_count > 0 {
        return Err("已存在相同标识的客户端，请换一个标识".to_string());
    }

    let affected = db.execute(
        "UPDATE agent_configs SET name = ?1, display_name = ?2, config_path = ?3, skills_path = ?4, sync_method = ?5, version = ?6, is_enabled = ?7 WHERE id = ?8",
        params![
            agent.name,
            agent.display_name,
            agent.config_path,
            agent.skills_path,
            agent.sync_method,
            agent.version,
            if agent.is_enabled { 1 } else { 0 },
            agent.id,
        ],
    ).map_err(|e| e.to_string())?;

    if affected == 0 {
        return Err("未找到对应的客户端配置".to_string());
    }
    Ok(())
}

/// 更新客户端启用状态
pub fn set_agent_enabled(db: &Connection, id: &str, is_enabled: bool) -> Result<(), String> {
    let affected = db.execute(
        "UPDATE agent_configs SET is_enabled = ?1 WHERE id = ?2",
        params![if is_enabled { 1 } else { 0 }, id],
    ).map_err(|e| e.to_string())?;
    if affected == 0 {
        return Err("未找到对应的客户端配置".to_string());
    }
    Ok(())
}

/// 清空某个客户端下的全部同步记录
pub fn clear_sync_records_for_agent(db: &Connection, agent_id: &str) -> Result<(), String> {
    db.execute("DELETE FROM sync_records WHERE agent_id = ?1", params![agent_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_agent_config(db: &Connection, id: &str) -> Result<(), String> {
    // Delete related sync records first
    db.execute("DELETE FROM sync_records WHERE agent_id = ?1", params![id]).map_err(|e| e.to_string())?;
    db.execute("DELETE FROM agent_configs WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn get_sync_records_for_skill(db: &Connection, skill_id: &str) -> Result<Vec<SyncRecord>, String> {
    let mut stmt = db.prepare("SELECT skill_id, agent_id, sync_type, synced_path, synced_at, status FROM sync_records WHERE skill_id = ?1 ORDER BY synced_at DESC").map_err(|e| e.to_string())?;
    let iter = stmt.query_map(params![skill_id], |row| {
        Ok(SyncRecord {
            skill_id: row.get(0)?,
            agent_id: row.get(1)?,
            sync_type: row.get(2)?,
            synced_path: row.get(3)?,
            synced_at: row.get(4)?,
            status: row.get(5)?,
        })
    }).map_err(|e| e.to_string())?;
    
    let mut records = Vec::new();
    let mut invalid_records = Vec::new();

    for r in iter {
        let record = r.map_err(|e| e.to_string())?;
        if std::path::Path::new(&record.synced_path).exists() {
            records.push(record);
        } else {
            invalid_records.push((record.skill_id, record.agent_id));
        }
    }

    // 自动清理已经失效的同步记录（用户在文件系统上手动删除了软链接）
    for (s_id, a_id) in invalid_records {
        let _ = remove_sync_record(db, &s_id, &a_id);
    }

    Ok(records)
}

pub fn get_sync_records_for_agent(db: &Connection, agent_id: &str) -> Result<Vec<SyncRecord>, String> {
    let mut stmt = db.prepare("SELECT skill_id, agent_id, sync_type, synced_path, synced_at, status FROM sync_records WHERE agent_id = ?1").map_err(|e| e.to_string())?;
    let iter = stmt.query_map(params![agent_id], |row| {
        Ok(SyncRecord {
            skill_id: row.get(0)?,
            agent_id: row.get(1)?,
            sync_type: row.get(2)?,
            synced_path: row.get(3)?,
            synced_at: row.get(4)?,
            status: row.get(5)?,
        })
    }).map_err(|e| e.to_string())?;
    
    let mut records = Vec::new();
    let mut invalid_records = Vec::new();

    for r in iter {
        let record = r.map_err(|e| e.to_string())?;
        if std::path::Path::new(&record.synced_path).exists() {
            records.push(record);
        } else {
            invalid_records.push((record.skill_id, record.agent_id));
        }
    }

    // 自动清理已经失效的同步记录（用户在文件系统上手动删除了软链接）
    for (s_id, a_id) in invalid_records {
        let _ = remove_sync_record(db, &s_id, &a_id);
    }

    Ok(records)
}

pub fn insert_sync_record(db: &Connection, record: &SyncRecord) -> Result<(), String> {
    db.execute(
        "INSERT INTO sync_records (skill_id, agent_id, sync_type, synced_path, synced_at, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(skill_id, agent_id) DO UPDATE SET sync_type=excluded.sync_type, synced_path=excluded.synced_path, synced_at=excluded.synced_at, status=excluded.status",
        params![
            record.skill_id,
            record.agent_id,
            record.sync_type,
            record.synced_path,
            record.synced_at,
            record.status,
        ],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn remove_sync_record(db: &Connection, skill_id: &str, agent_id: &str) -> Result<(), String> {
    db.execute(
        "DELETE FROM sync_records WHERE skill_id = ?1 AND agent_id = ?2",
        params![skill_id, agent_id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    let mut stmt = conn.prepare("SELECT value FROM app_settings WHERE key = ?1")?;
    let mut rows = stmt.query([key])?;
    if let Some(row) = rows.next()? {
        Ok(Some(row.get(0)?))
    } else {
        Ok(None)
    }
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
    )?;
    Ok(())
}

#[cfg(test)]
mod agent_tests {
    use super::*;

    #[test]
    fn test_agent_v2_migration_update_and_toggle() {
        let mut conn = Connection::open_in_memory().unwrap();
        // 模拟旧版 v1 数据库（agent_configs 尚未包含 is_enabled 字段）
        conn.execute(
            "CREATE TABLE agent_configs (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                display_name TEXT NOT NULL,
                config_path TEXT NOT NULL,
                skills_path TEXT NOT NULL,
                sync_method TEXT NOT NULL,
                version TEXT
            )",
            [],
        )
        .unwrap();
        conn.execute("PRAGMA user_version = 1", []).unwrap();
        conn.execute(
            "INSERT INTO agent_configs (id, name, display_name, config_path, skills_path, sync_method, version)
             VALUES ('a1', 'codex', 'Codex', '', '/tmp/old', 'symlink', NULL)",
            [],
        )
        .unwrap();

        run_migrations(&mut conn).unwrap();

        let all = get_all_agents(&conn).unwrap();
        assert_eq!(all.len(), 1);
        assert!(all[0].is_enabled);

        // 测试停用与启用
        set_agent_enabled(&conn, "a1", false).unwrap();
        assert!(!get_all_agents(&conn).unwrap()[0].is_enabled);
        set_agent_enabled(&conn, "a1", true).unwrap();
        assert!(get_all_agents(&conn).unwrap()[0].is_enabled);

        // 插入第二个客户端，测试编辑更新与重名保护
        insert_agent_config(
            &conn,
            &AgentConfig {
                id: "a2".to_string(),
                name: "kiro".to_string(),
                display_name: "Kiro".to_string(),
                config_path: String::new(),
                skills_path: "/tmp/kiro".to_string(),
                sync_method: "symlink".to_string(),
                version: None,
                is_enabled: true,
            },
        )
        .unwrap();

        let dup_err = update_agent_config(
            &conn,
            &AgentConfig {
                id: "a2".to_string(),
                name: "CODEX".to_string(),
                display_name: "冲突测试".to_string(),
                config_path: String::new(),
                skills_path: "/tmp/kiro".to_string(),
                sync_method: "symlink".to_string(),
                version: None,
                is_enabled: true,
            },
        );
        assert!(dup_err.is_err());

        update_agent_config(
            &conn,
            &AgentConfig {
                id: "a2".to_string(),
                name: "kiro-ide".to_string(),
                display_name: "Kiro IDE".to_string(),
                config_path: String::new(),
                skills_path: "/tmp/kiro-new".to_string(),
                sync_method: "symlink".to_string(),
                version: None,
                is_enabled: true,
            },
        )
        .unwrap();
        let updated = get_all_agents(&conn).unwrap();
        assert_eq!(updated[1].name, "kiro-ide");
        assert_eq!(updated[1].display_name, "Kiro IDE");
        assert_eq!(updated[1].skills_path, "/tmp/kiro-new");
    }

    #[test]
    fn test_remove_source_directory_cleans_sync_records() {
        let dir = std::env::temp_dir().join(format!("skillhub_db_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.sqlite");
        let conn = init_db(&db_path).unwrap();

        let dir_id = insert_source_directory(&conn, "/tmp/lib-a", "local").unwrap();
        conn.execute(
            "INSERT INTO skills (id, name, description, local_path, source_dir_id, relative_path, source_type, installed_at, updated_at)
             VALUES ('s1', 'demo', 'desc', '/tmp/lib-a/demo', ?1, 'demo', 'local', '2026-01-01', '2026-01-01')",
            params![dir_id],
        ).unwrap();
        insert_agent_config(
            &conn,
            &AgentConfig {
                id: "a1".to_string(),
                name: "cursor".to_string(),
                display_name: "Cursor".to_string(),
                config_path: String::new(),
                skills_path: "/tmp/cursor-skills".to_string(),
                sync_method: "symlink".to_string(),
                version: None,
                is_enabled: true,
            },
        ).unwrap();
        insert_sync_record(
            &conn,
            &SyncRecord {
                skill_id: "s1".to_string(),
                agent_id: "a1".to_string(),
                sync_type: "symlink".to_string(),
                synced_path: "/tmp/cursor-skills/demo".to_string(),
                synced_at: "2026-01-01".to_string(),
                status: "active".to_string(),
            },
        ).unwrap();

        let syncs = get_sync_records_for_source_directory(&conn, &dir_id).unwrap();
        assert_eq!(syncs.len(), 1);
        assert_eq!(syncs[0].synced_path, "/tmp/cursor-skills/demo");

        remove_source_directory(&conn, &dir_id).unwrap();

        assert!(get_source_directories(&conn).unwrap().is_empty());
        assert!(get_all_skills(&conn).unwrap().is_empty());
        assert!(get_sync_records_for_agent(&conn, "a1").unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_pre_restore_backup_not_skipped_or_pruned_by_daily_backups() {
        let dir = std::env::temp_dir().join(format!("skillhub_backup_retention_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("skillhub.sqlite");
        let conn = init_db(&db_path).unwrap();
        set_setting(&conn, "close_action", "tray").unwrap();

        // 1. 先执行当天日常备份
        backup_database(&db_path).unwrap();

        // 2. 同日修改数据并执行恢复前强制快照，不应被跳过且必须包含最新数据
        set_setting(&conn, "close_action", "quit").unwrap();
        let pre_bak = backup_database_before_restore(&conn, &db_path).unwrap();
        assert!(pre_bak.exists());

        let bak_conn = Connection::open(&pre_bak).unwrap();
        assert_eq!(get_setting(&bak_conn, "close_action").unwrap().as_deref(), Some("quit"));
        drop(bak_conn);

        // 3. 模拟产生超过 7 份日常备份（skillhub_*），验证字母序靠前的 pre_restore_* 绝不会被误删
        let backups_dir = dir.join("backups");
        for day in 1..=9 {
            let fake_daily = backups_dir.join(format!("skillhub_2026-01-0{}.sqlite.bak", day));
            std::fs::write(&fake_daily, b"dummy").unwrap();
        }
        backup_database(&db_path).unwrap();
        assert!(pre_bak.exists(), "日常备份淘汰策略不得误删 pre_restore_ 恢复前保护快照");

        let _ = std::fs::remove_dir_all(&dir);
    }
}


