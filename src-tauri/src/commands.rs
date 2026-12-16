use tauri::State;
use crate::models::{Skill, SourceDirectory};
use crate::scanner;
use std::path::Path;
use crate::AppState;

#[derive(serde::Serialize)]
pub struct GitRepoInfo {
    pub name: String,
    pub path: String,
}

#[derive(serde::Serialize)]
pub struct SkillFile {
    pub name: String,
    pub content: String,
    pub absolute_path: String,
}

fn read_file_case_insensitive_with_name(dir: &Path, name: &str) -> Option<(String, String, String)> {
    let lower_name = name.to_lowercase();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Some(fname) = entry.file_name().to_str() {
                if fname.to_lowercase() == lower_name {
                    let path_buf = entry.path();
                    if let Ok(content) = std::fs::read_to_string(&path_buf) {
                        return Some((fname.to_string(), content, path_buf.to_string_lossy().into_owned()));
                    }
                }
            }
        }
    }
    None
}

fn is_single_skill_repo(skill_dir: &Path) -> bool {
    if let Some(parent) = skill_dir.parent() {
        if let Ok(entries) = std::fs::read_dir(parent) {
            let mut dir_count = 0;
            for entry in entries.flatten() {
                if let Ok(file_type) = entry.file_type() {
                    if file_type.is_dir() {
                        let fname = entry.file_name();
                        let fname_str = fname.to_string_lossy();
                        if !fname_str.starts_with('.') {
                            dir_count += 1;
                        }
                    }
                }
            }
            return dir_count <= 1;
        }
    }
    true
}

fn find_file_in_tree(start_dir: &Path, name: &str, is_skill: bool, is_single_skill: bool) -> Option<(String, String, String)> {
    let mut current_dir = start_dir;
    let mut max_depth = if is_skill || !is_single_skill { 0 } else { 3 }; 

    loop {
        if let Some(res) = read_file_case_insensitive_with_name(current_dir, name) {
            return Some(res);
        }
        if max_depth == 0 {
            break;
        }
        if let Some(parent) = current_dir.parent() {
            current_dir = parent;
            max_depth -= 1;
        } else {
            break;
        }
    }
    None
}

#[tauri::command]
pub fn get_git_repos_in_directory(path: String) -> Result<Vec<GitRepoInfo>, String> {
    let target_path = Path::new(&path);
    let mut repos = Vec::new();

    // 如果根目录本身就是 Git 仓库或单技能溯源目录
    if target_path.join(".git").exists()
        || target_path.join(crate::resource_hub::SOURCE_META_FILENAME).exists()
    {
        if let Some(name) = target_path.file_name().and_then(|n| n.to_str()) {
            repos.push(GitRepoInfo {
                name: name.to_string(),
                path: path.clone(),
            });
        }
        return Ok(repos);
    }

    // 否则扫描其直接子目录（兼容标准 .git 仓库与资源中心精准安装的单技能目录）
    if let Ok(entries) = std::fs::read_dir(target_path) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir()
                && (p.join(".git").exists()
                    || p.join(crate::resource_hub::SOURCE_META_FILENAME).exists())
            {
                if let (Some(name), Some(path_str)) = (p.file_name().and_then(|n| n.to_str()), p.to_str()) {
                    repos.push(GitRepoInfo {
                        name: name.to_string(),
                        path: path_str.to_string(),
                    });
                }
            }
        }
    }

    Ok(repos)
}

#[tauri::command]
pub async fn pull_single_repo(state: State<'_, AppState>, path: String) -> Result<String, String> {
    let target = std::path::Path::new(&path);
    // 完整 Git 仓库（含 .git/objects）优先走增量 git pull；仅无 .git 对象库的提取型单技能走子目录更新
    if !target.join(".git").join("objects").exists()
        && target.join(crate::resource_hub::SOURCE_META_FILENAME).exists()
    {
        return crate::resource_hub::update_installed_subskill(&state, target).await;
    }
    crate::git_engine::pull_repository(target).await
}

#[tauri::command]
pub fn get_git_remote_url(path: String) -> Result<String, String> {
    // 优先兼容单技能溯源文件 .skillhub-source.json，直达精确上游子目录
    if let Some(meta) = crate::resource_hub::read_source_meta(Path::new(&path)) {
        return Ok(crate::resource_hub::build_remote_browse_url(&meta));
    }

    // 其次直接解析 .git/config，无需启动子进程且兼容 ZIP 降级下载的仓库
    let raw_url = if let Some(u) = crate::git_engine::read_remote_url_from_git_config(Path::new(&path)) {
        Some(u)
    } else {
        let output = std::process::Command::new("git")
            .current_dir(&path)
            .args(["config", "--get", "remote.origin.url"])
            .output()
            .ok();
        output.and_then(|o| {
            if o.status.success() {
                let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
                if !s.is_empty() { Some(s) } else { None }
            } else {
                None
            }
        })
    };

    if let Some(url) = raw_url {
        // 如果是 SSH 格式的 URL (git@github.com:user/repo.git)，转成 HTTPS 格式以便浏览器打开
        if url.starts_with("git@") {
            let https_url = url.replace(":", "/").replace("git@", "https://");
            let clean_url = if https_url.ends_with(".git") {
                https_url[..https_url.len()-4].to_string()
            } else {
                https_url
            };
            Ok(clean_url)
        } else {
            let clean_url = if url.ends_with(".git") {
                url[..url.len()-4].to_string()
            } else {
                url
            };
            Ok(clean_url)
        }
    } else {
        Err("Failed to get remote url".to_string())
    }
}

#[tauri::command]
pub fn delete_skill_by_path(app: tauri::AppHandle, state: State<'_, AppState>, path: String) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    
    // `path` 是前端传入的仓库目录路径，我们需要匹配所有 `local_path` 在该目录下的技能
    let path_prefix_slash = format!("{}/%", path);
    let path_prefix_backslash = format!("{}\\%", path); // For windows
    
    let mut stmt = db.prepare("SELECT id FROM skills WHERE local_path = ?1 OR local_path LIKE ?2 OR local_path LIKE ?3").map_err(|e| e.to_string())?;
    let skill_ids: Vec<String> = stmt.query_map(rusqlite::params![path, path_prefix_slash, path_prefix_backslash], |row| row.get(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    drop(stmt);
    
    for skill_id in skill_ids {
        // 清理绑定的 Agent 同步记录和软链接
        let records = crate::db::get_sync_records_for_skill(&db, &skill_id).unwrap_or_default();
        for record in records {
            let _ = crate::agent_sync::remove_symlink(&record.synced_path);
            let _ = crate::db::remove_sync_record(&db, &skill_id, &record.agent_id);
        }
        
        // 删除数据库中的技能记录
        let _ = db.execute("DELETE FROM skills WHERE id = ?1", rusqlite::params![skill_id]);
    }

    // 清理 repositories 表中对应仓库的记录（无论是仓库根目录本身还是其子路径）
    let _ = db.execute(
        "DELETE FROM repositories WHERE local_path = ?1 OR local_path LIKE ?2 OR local_path LIKE ?3",
        rusqlite::params![path, path_prefix_slash, path_prefix_backslash],
    );
    
    // 尝试删除可能直接注册为 source_directory 的目录记录
    let _ = db.execute("DELETE FROM source_directories WHERE path = ?1", rusqlite::params![path]);
    drop(db);
    
    // 物理删除目录
    let p = Path::new(&path);
    if p.exists() && p.is_dir() {
        std::fs::remove_dir_all(p).map_err(|e| format!("无法删除目录: {}", e))?;
    }

    crate::emit_data_changed(&app, "skills", "mutation");
    
    Ok(())
}

#[tauri::command]
pub fn get_skills(state: State<'_, AppState>) -> Result<Vec<Skill>, String> {
    let db = state.db.lock().unwrap();
    crate::db::get_all_skills(&db)
}

#[tauri::command]
pub fn get_source_directories(state: State<'_, AppState>) -> Result<Vec<SourceDirectory>, String> {
    let db = state.db.lock().unwrap();
    let dirs = crate::db::get_source_directories(&db)?;

    // Windows 端存量资源库图标自愈：若目录存在但尚未生成 .skillhub_icon.ico 或 desktop.ini，自动补刷
    #[cfg(target_os = "windows")]
    {
        for dir in &dirs {
            let normalized = normalize_folder_path(&dir.path).replace('/', "\\");
            let p = Path::new(&normalized);
            if p.exists() && p.is_dir() {
                if !p.join(".skillhub_icon.ico").exists() || !p.join("desktop.ini").exists() {
                    set_folder_icon(&normalized);
                }
            }
        }
    }

    Ok(dirs)
}

use crate::models::GroupedRepo;

#[tauri::command]
pub fn get_repositories_with_skills(state: State<'_, AppState>) -> Result<Vec<GroupedRepo>, String> {
    let db = state.db.lock().unwrap();
    crate::db::get_repositories_with_skills(&db)
}

#[tauri::command]
pub fn update_skill_metadata(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    name: String,
    description: String,
    category: String,
    tags: Option<String>,
) -> Result<(), String> {
    {
        let db = state.db.lock().unwrap();
        crate::db::update_skill_metadata(&db, &id, &name, &description, &category, tags.as_deref())?;
    }
    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(())
}

#[tauri::command]
pub fn update_skill_tags(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    tags: Option<String>,
) -> Result<(), String> {
    {
        let db = state.db.lock().unwrap();
        crate::db::update_skill_tags(&db, &id, tags.as_deref())?;
    }
    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(())
}

#[tauri::command]
pub fn increment_skill_use_count(app: tauri::AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    {
        let db = state.db.lock().unwrap();
        crate::db::increment_skill_use_count(&db, &id)?;
    }
    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(())
}

#[tauri::command]
pub fn toggle_skill_favorite(app: tauri::AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    {
        let db = state.db.lock().unwrap();
        crate::db::toggle_skill_favorite(&db, &id)?;
    }
    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(())
}

#[tauri::command]
pub fn add_source_directory(app: tauri::AppHandle, state: State<'_, AppState>, path: String, dir_type: String) -> Result<String, String> {
    let normalized = normalize_folder_path(&path);
    let result = {
        let db = state.db.lock().unwrap();
        crate::db::insert_source_directory(&db, &normalized, &dir_type)
    };

    if result.is_ok() {
        ensure_folder_icon(&normalized);
        crate::emit_data_changed(&app, "skills", "mutation");
    }

    result
}

use tauri::Manager;
use std::io;
use std::path::PathBuf;

fn copy_dir_all(src: impl AsRef<Path>, dst: impl AsRef<Path>) -> io::Result<()> {
    std::fs::create_dir_all(&dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let fname = entry.file_name();
        let fname_str = fname.to_string_lossy();
        
        // 跳过体积大且无关的目录
        if ty.is_dir() && (fname_str == "node_modules" || fname_str == ".git" || fname_str == "dist" || fname_str == "build" || fname_str == "target") {
            continue;
        }
        // 跳过文件夹自定义图标与系统隐藏元数据文件，避免污染目标目录
        if !ty.is_dir() && is_folder_icon_metadata_file(&fname_str) {
            continue;
        }
        
        if ty.is_dir() {
            copy_dir_all(entry.path(), dst.as_ref().join(&fname))?;
        } else {
            std::fs::copy(entry.path(), dst.as_ref().join(&fname))?;
        }
    }
    Ok(())
}


#[tauri::command]
pub async fn import_skills_to_directory(
    paths: Vec<String>,
    target_dir: String,
    strategy: String
) -> Result<(), String> {
    let base_target_dir = PathBuf::from(target_dir);
    if !base_target_dir.exists() {
        return Err("目标技能库不存在".into());
    }

    for path in paths {
        let src_path = Path::new(&path);
        
        // 防止无限套娃：禁止将技能文件夹导入到它自身或其子目录中
        if base_target_dir.starts_with(&src_path) {
            return Err("不能将技能文件夹导入到其自身或其子目录中".into());
        }

        // 只接受文件夹（非文件）
        if !src_path.is_dir() {
            let name = src_path.file_name().unwrap_or_default().to_string_lossy();
            return Err(format!("「{}」是文件而非文件夹，请拖入技能文件夹", name));
        }



        let file_name = src_path.file_name().ok_or("无效的文件名")?;
        let mut final_target_dir = base_target_dir.join(file_name);
        
        // Handle name collision
        let mut counter = 1;
        while final_target_dir.exists() {
            let name_str = file_name.to_string_lossy();
            let new_name = if src_path.is_file() {
                let stem = src_path.file_stem().unwrap_or_default().to_string_lossy();
                let ext = src_path.extension().unwrap_or_default().to_string_lossy();
                if ext.is_empty() {
                    format!("{}-{}", stem, counter)
                } else {
                    format!("{}-{}.{}", stem, counter, ext)
                }
            } else {
                format!("{}-{}", name_str, counter)
            };
            final_target_dir = base_target_dir.join(new_name);
            counter += 1;
        }

        if strategy == "copy" || strategy == "move" {
            if src_path.is_dir() {
                copy_dir_all(&src_path, &final_target_dir).map_err(|e| e.to_string())?;
                if strategy == "move" {
                    std::fs::remove_dir_all(&src_path).map_err(|e| e.to_string())?;
                }
                
                #[cfg(target_os = "macos")]
                {
                    remove_folder_icon(&final_target_dir.to_string_lossy());
                }
            } else {
                std::fs::copy(&src_path, &final_target_dir).map_err(|e| e.to_string())?;
                if strategy == "move" {
                    std::fs::remove_file(&src_path).map_err(|e| e.to_string())?;
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn scan_and_add_source_directory(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
    dir_type: String,
    strategy: Option<String>,
    target_dir: Option<String>
) -> Result<String, String> {
    let mut final_path = path.clone();

    if let Some(strat) = strategy {
        if strat == "copy" || strat == "move" {
            let base_target_dir = if let Some(td) = target_dir {
                PathBuf::from(td)
            } else {
                let app_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
                app_data_dir.join("local_skills")
            };
            std::fs::create_dir_all(&base_target_dir).map_err(|e| e.to_string())?;
            
            let src_path = PathBuf::from(&path);
            let dir_name = src_path.file_name().ok_or("Invalid directory name")?.to_owned();
            let mut final_target_dir = base_target_dir.join(&dir_name);
            
            // Handle name collision
            let mut counter = 1;
            while final_target_dir.exists() {
                let new_name = format!("{}-{}", dir_name.to_string_lossy(), counter);
                final_target_dir = base_target_dir.join(new_name);
                counter += 1;
            }

            let src_clone = src_path.clone();
            let target_clone = final_target_dir.clone();
            let strat_clone = strat.clone();
            
            tauri::async_runtime::spawn_blocking(move || {
                if strat_clone == "copy" {
                    copy_dir_all(&src_clone, &target_clone).map_err(|e| e.to_string())
                } else if strat_clone == "move" {
                    if std::fs::rename(&src_clone, &target_clone).is_err() {
                        copy_dir_all(&src_clone, &target_clone).map_err(|e| e.to_string())?;
                        std::fs::remove_dir_all(&src_clone).map_err(|e| e.to_string())?;
                    }
                    Ok(())
                } else {
                    Ok(())
                }
            })
            .await
            .map_err(|e| format!("Task panicked: {}", e))?
            ?;
            
            final_path = final_target_dir.to_string_lossy().to_string();
        }
    }

    let final_path = normalize_folder_path(&final_path);
    let path_clone = final_path.clone();
    
    // Scan for skills in a background thread
    let skills = tauri::async_runtime::spawn_blocking(move || {
        scanner::scan_directory(Path::new(&path_clone))
    })
    .await
    .map_err(|e| format!("Scan task panicked: {}", e))?
    ?;
    
    let dir_id = {
        let mut db = state.db.lock().unwrap();
        
        // 1. Insert directory using the final_path
        let dir_id = crate::db::insert_source_directory(&db, &final_path, &dir_type)?;
        
        // 2. Begin transaction and insert skills
        let tx = db.transaction().map_err(|e| e.to_string())?;
        for skill in skills {
            crate::db::insert_skill(&tx, &skill, &dir_id, &dir_type)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        dir_id
    };

    // 在释放数据库锁后再补齐文件夹图标，避免阻塞并发数据库操作
    ensure_folder_icon(&final_path);
    crate::emit_data_changed(&app, "skills", "mutation");
    
    Ok(dir_id)
}


#[tauri::command]
pub async fn add_github_repository(app: tauri::AppHandle, state: State<'_, AppState>, url: String, target_dir: String, parent_dir: String) -> Result<(), String> {
    let target_path = std::path::PathBuf::from(&target_dir);
    if target_path.exists() {
        let repo_name = target_path.file_name().unwrap_or_default().to_string_lossy();
        return Err(format!("目标目录「{}」已存在，请选择其他路径或先重命名已有的文件夹", repo_name));
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut tokens = state.clone_cancel_tokens.lock().unwrap();
        tokens.insert(target_dir.clone(), tx);
    }
    
    let url_clone = url.clone();
    
    let clone_future = crate::git_engine::clone_repository(Some(&app), &url_clone, &target_path);
    
    let res = tokio::select! {
        res = clone_future => res,
        _ = rx => {
            let _ = std::fs::remove_dir_all(&target_path);
            Err("克隆已被取消".to_string())
        }
    };
    
    {
        let mut tokens = state.clone_cancel_tokens.lock().unwrap();
        tokens.remove(&target_dir);
    }
    
    res?;
    
    let _ = scan_and_add_source_directory(app, state, parent_dir, "github".to_string(), None, None).await?;
    
    Ok(())
}

#[tauri::command]
pub async fn cancel_github_clone(state: State<'_, AppState>, target_dir: String) -> Result<(), String> {
    // 1. 发送取消信号，终止正在运行的 git clone 子进程
    {
        let mut tokens = state.clone_cancel_tokens.lock().unwrap();
        if let Some(tx) = tokens.remove(&target_dir) {
            let _ = tx.send(());
        }
    }

    // 2. 稍等子进程退出释放句柄，然后强力删除本地已拉取的文件夹
    tokio::time::sleep(tokio::time::Duration::from_millis(150)).await;
    let target_path = std::path::PathBuf::from(&target_dir);
    if target_path.exists() {
        for _ in 0..5 {
            if std::fs::remove_dir_all(&target_path).is_ok() {
                break;
            }
            tokio::time::sleep(tokio::time::Duration::from_millis(150)).await;
        }
    }

    // 3. 清理可能已写入数据库的记录
    let db = state.db.lock().unwrap();
    let target_str = target_dir.replace('\\', "/");
    let _ = db.execute(
        "DELETE FROM skills WHERE local_path = ?1 OR local_path LIKE ?2",
        rusqlite::params![target_str, format!("{}/%", target_str)],
    );
    let _ = db.execute(
        "DELETE FROM repositories WHERE local_path = ?1 OR local_path LIKE ?2",
        rusqlite::params![target_str, format!("{}/%", target_str)],
    );
    let _ = db.execute(
        "DELETE FROM source_directories WHERE path = ?1",
        rusqlite::params![target_str],
    );

    Ok(())
}


#[tauri::command]
pub async fn import_local_skills_to_workspace(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
    strategy: Option<String>,
    target_dir: Option<String>,
    source_dir_id: String
) -> Result<(), String> {
    let mut final_path = path.clone();

    if let Some(strat) = strategy {
        if strat == "copy" || strat == "move" {
            let base_target_dir = PathBuf::from(target_dir.ok_or("Missing target_dir for copy/move")?);
            std::fs::create_dir_all(&base_target_dir).map_err(|e| e.to_string())?;
            
            let src_path = PathBuf::from(&path);
            let dir_name = src_path.file_name().ok_or("Invalid directory name")?.to_owned();
            let final_target_dir = base_target_dir.join(&dir_name);
            
            // 如果已存在同名目录，直接拦截报错，不加 _1
            if final_target_dir.exists() {
                return Err(format!("当前技能库中已存在同名技能/技能包「{}」，无需重复导入", dir_name.to_string_lossy()));
            }

            let src_clone = src_path.clone();
            let target_clone = final_target_dir.clone();
            let strat_clone = strat.clone();
            
            tauri::async_runtime::spawn_blocking(move || {
                if strat_clone == "copy" {
                    copy_dir_all(&src_clone, &target_clone).map_err(|e| e.to_string())
                } else if strat_clone == "move" {
                    if std::fs::rename(&src_clone, &target_clone).is_err() {
                        copy_dir_all(&src_clone, &target_clone).map_err(|e| e.to_string())?;
                        std::fs::remove_dir_all(&src_clone).map_err(|e| e.to_string())?;
                    }
                    Ok(())
                } else {
                    Ok(())
                }
            })
            .await
            .map_err(|e| format!("Task panicked: {}", e))??;
            
            final_path = final_target_dir.to_string_lossy().to_string();
        }
    }

    {
        let db = state.db.lock().unwrap();
        let existing: bool = db.query_row(
            "SELECT 1 FROM repositories WHERE source_dir_id = ?1 AND local_path = ?2
             UNION
             SELECT 1 FROM skills WHERE source_dir_id = ?1 AND local_path = ?2",
            rusqlite::params![source_dir_id, final_path],
            |_| Ok(true)
        ).unwrap_or(false);
        if existing {
            if Path::new(&final_path).exists() {
                return Err("该技能/技能包已在当前技能库中，无需重复导入".to_string());
            } else {
                let _ = db.execute(
                    "DELETE FROM repositories WHERE source_dir_id = ?1 AND local_path = ?2",
                    rusqlite::params![source_dir_id, final_path],
                );
                let _ = db.execute(
                    "DELETE FROM skills WHERE source_dir_id = ?1 AND (local_path = ?2 OR local_path LIKE ?3)",
                    rusqlite::params![source_dir_id, final_path, format!("{}/%", final_path)],
                );
            }
        }
    }

    let path_clone = final_path.clone();
    
    // Scan for skills in a background thread
    let skills = tauri::async_runtime::spawn_blocking(move || {
        scanner::scan_directory(Path::new(&path_clone))
    })
    .await
    .map_err(|e| format!("Scan task panicked: {}", e))??;
    
    let mut db = state.db.lock().unwrap();
    let tx = db.transaction().map_err(|e| e.to_string())?;
    
    let source_type: String = tx.query_row(
        "SELECT source_type FROM source_directories WHERE id = ?1",
        rusqlite::params![source_dir_id],
        |row| row.get(0)
    ).unwrap_or("local".to_string());

    for skill in skills {
        crate::db::insert_skill(&tx, &skill, &source_dir_id, &source_type)?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    drop(db);
    crate::emit_data_changed(&app, "skills", "mutation");

    Ok(())
}

/// 将 Git 仓库 URL 归一化为可比对的 `host/owner/repo` 身份标识（忽略协议、大小写与 `.git` 后缀）
fn normalize_git_repo_identity(url: &str) -> String {
    if let Ok((host, owner, repo, _)) = crate::resource_hub::parse_repo_input(url) {
        return format!(
            "{}/{}/{}",
            host.trim().to_lowercase(),
            owner.trim().to_lowercase(),
            repo.trim().to_lowercase()
        );
    }
    let trimmed = url.trim().trim_end_matches('/');
    trimmed
        .strip_suffix(".git")
        .or_else(|| trimmed.strip_suffix(".GIT"))
        .unwrap_or(trimmed)
        .to_lowercase()
}

/// 检查磁盘目录与目标仓库身份匹配，遇不同来源同名目录则自动递增 `-1`、`-2`...
fn resolve_github_clone_folder_name(
    workspace_root: &Path,
    base_name: &str,
    url: &str,
) -> Result<String, String> {
    let safe_base = crate::resource_hub::sanitize_folder_name(base_name);
    let target_identity = normalize_git_repo_identity(url);

    for counter in 0u32..1000 {
        let candidate_name = if counter == 0 {
            safe_base.clone()
        } else {
            format!("{}-{}", safe_base, counter)
        };
        let candidate_path = workspace_root.join(&candidate_name);

        if !candidate_path.exists() {
            return Ok(candidate_name);
        }

        let same_git = crate::git_engine::read_remote_url_from_git_config(&candidate_path)
            .is_some_and(|u| normalize_git_repo_identity(&u) == target_identity);
        if same_git {
            return Err(format!(
                "当前技能库已存在该 GitHub 仓库「{}」，无需重复克隆",
                candidate_name
            ));
        }

        if let Some(meta) = crate::resource_hub::read_source_meta(&candidate_path) {
            if meta.subpath.trim().is_empty() {
                let meta_host = if meta.host.trim().is_empty() {
                    "github.com".to_string()
                } else {
                    meta.host.trim().to_lowercase()
                };
                let meta_identity = format!(
                    "{}/{}/{}",
                    meta_host,
                    meta.owner.trim().to_lowercase(),
                    meta.repo.trim().to_lowercase()
                );
                if meta_identity == target_identity {
                    return Err(format!(
                        "当前技能库已存在该 GitHub 仓库「{}」，无需重复克隆",
                        candidate_name
                    ));
                }
            }
        }
    }

    Err(format!("目录「{}」重名次数过多，请清理后重试", safe_base))
}

/// 解析 GitHub 仓库克隆的目标文件夹名：同上游已存在时报错拦截，跨仓库撞名时自动追加 `-1`、`-2`...
#[tauri::command]
pub fn resolve_github_clone_target(
    state: State<'_, AppState>,
    url: String,
    workspace_dir: String,
    repo_name: String,
    source_dir_id: String,
) -> Result<String, String> {
    let target_identity = normalize_git_repo_identity(&url);

    if !source_dir_id.trim().is_empty() {
        let db = state.db.lock().unwrap();
        let mut stmt = db
            .prepare("SELECT name, local_path, github_url FROM repositories WHERE source_dir_id = ?1")
            .map_err(|e| e.to_string())?;

        let rows: Vec<(String, String, String)> = stmt
            .query_map(rusqlite::params![source_dir_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        for (name, local_path, gh_url) in rows {
            if normalize_git_repo_identity(&gh_url) == target_identity && Path::new(&local_path).exists() {
                return Err(format!(
                    "当前技能库已导入过该 GitHub 仓库「{}」，无需重复克隆",
                    name
                ));
            }
        }
    }

    resolve_github_clone_folder_name(Path::new(&workspace_dir), &repo_name, &url)
}

#[tauri::command]
pub async fn import_github_skills_to_workspace(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
    target_dir: String,
    source_dir_id: String
) -> Result<(), String> {
    let target_path = std::path::PathBuf::from(&target_dir);
    if target_path.exists() {
        let repo_name = target_path.file_name().unwrap_or_default().to_string_lossy();
        return Err(format!("当前技能库中已存在同名目录「{}」，请勿重复克隆", repo_name));
    }

    {
        let db = state.db.lock().unwrap();
        let target_identity = normalize_git_repo_identity(&url);
        let mut stmt = db
            .prepare("SELECT id, name, local_path, github_url FROM repositories WHERE source_dir_id = ?1")
            .map_err(|e| e.to_string())?;

        let existing_repos: Vec<(String, String, String, String)> = stmt
            .query_map(rusqlite::params![source_dir_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        for (id, name, local_path, gh_url) in existing_repos {
            let same_repo = normalize_git_repo_identity(&gh_url) == target_identity
                || Path::new(&local_path) == target_path.as_path();
            if !same_repo {
                continue;
            }
            let p = std::path::Path::new(&local_path);
            if p.exists() {
                return Err(format!("当前技能库已导入过该 GitHub 仓库「{}」，无需重复克隆", name));
            } else {
                // 本地磁盘路径实际已不存在，清理该残留的废弃仓库记录及孤立技能记录
                let _ = db.execute("DELETE FROM repositories WHERE id = ?1", rusqlite::params![id]);
                let _ = db.execute(
                    "DELETE FROM skills WHERE local_path = ?1 OR local_path LIKE ?2",
                    rusqlite::params![local_path, format!("{}/%", local_path)],
                );
            }
        }
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut tokens = state.clone_cancel_tokens.lock().unwrap();
        tokens.insert(target_dir.clone(), tx);
    }
    
    let url_clone = url.clone();
    
    let clone_future = crate::git_engine::clone_repository(Some(&app), &url_clone, &target_path);
    
    let res = tokio::select! {
        res = clone_future => res,
        _ = rx => {
            let _ = std::fs::remove_dir_all(&target_path);
            Err("克隆已被取消".to_string())
        }
    };
    
    {
        let mut tokens = state.clone_cancel_tokens.lock().unwrap();
        tokens.remove(&target_dir);
    }
    
    res?;
    
    let path_clone = target_dir.clone();
    let skills = tauri::async_runtime::spawn_blocking(move || {
        scanner::scan_directory(Path::new(&path_clone))
    })
    .await
    .map_err(|e| format!("Scan task panicked: {}", e))??;
    
    let mut db = state.db.lock().unwrap();
    let tx = db.transaction().map_err(|e| e.to_string())?;
    
    let source_type: String = tx.query_row(
        "SELECT source_type FROM source_directories WHERE id = ?1",
        rusqlite::params![source_dir_id],
        |row| row.get(0)
    ).unwrap_or("github".to_string());

    for skill in skills {
        crate::db::insert_skill(&tx, &skill, &source_dir_id, &source_type)?;
    }

    // 写入 repositories 表记录，确保仓库实体在界面及数据库中完整存在
    let repo_id = uuid::Uuid::new_v4().to_string();
    let repo_name = target_path.file_name().unwrap_or_default().to_string_lossy().to_string();
    let now = chrono::Utc::now().to_rfc3339();

    let _ = tx.execute(
        "INSERT INTO repositories (id, name, github_url, local_path, source_dir_id, source_type, added_at, last_checked)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
         ON CONFLICT(local_path) DO UPDATE SET github_url=excluded.github_url, name=excluded.name",
        rusqlite::params![
            repo_id,
            repo_name,
            url,
            target_dir,
            source_dir_id,
            source_type,
            now
        ],
    );

    tx.commit().map_err(|e| e.to_string())?;
    drop(db);
    crate::emit_data_changed(&app, "skills", "mutation");
    
    Ok(())
}

/// 将已扫描出的技能列表与数据库做增量差异比对并同步：
/// - 严格保留已有技能的 tags / is_favorite / use_count / installed_at；
/// - 若无任何新增、删除、元数据变化或幽灵仓库，跳过写事务并返回 false。
fn sync_scanned_skills_to_db(
    db: &mut rusqlite::Connection,
    skills: &[crate::scanner::ScannedSkill],
    source_dir_id: &str,
    source_type: &str,
) -> Result<bool, String> {
    use std::collections::{HashMap, HashSet};

    // 1. 读取数据库中该技能库下现有的非线上技能
    let mut existing_map: HashMap<String, (String, String, String, String, String, String)> =
        HashMap::new();
    {
        let mut stmt = db
            .prepare(
                "SELECT id, local_path, name, description, updated_at, category, skill_scope
                 FROM skills
                 WHERE source_dir_id = ?1 AND source_type != 'online'",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![source_dir_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?
                        .unwrap_or_else(|| "repo".to_string()),
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows.flatten() {
            existing_map.insert(row.1, (row.0, row.2, row.3, row.4, row.5, row.6));
        }
    }

    // 2. 检测 repositories 中物理路径已不存在的幽灵记录
    let mut stale_repo_ids: Vec<String> = Vec::new();
    if let Ok(mut stmt) =
        db.prepare("SELECT id, local_path FROM repositories WHERE source_dir_id = ?1")
    {
        if let Ok(rows) = stmt.query_map(rusqlite::params![source_dir_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }) {
            for (repo_id, local_path) in rows.flatten() {
                if !Path::new(&local_path).exists() {
                    stale_repo_ids.push(repo_id);
                }
            }
        }
    }

    // 3. 计算实际变更集合
    let mut current_paths: HashSet<&str> = HashSet::with_capacity(skills.len());
    let mut skills_to_upsert: Vec<&crate::scanner::ScannedSkill> = Vec::new();

    for skill in skills {
        current_paths.insert(skill.local_path.as_str());
        match existing_map.get(&skill.local_path) {
            // 仅当内容字段变化，或磁盘文件修改时间晚于数据库记录时间时才更新（避免用户点星标/改标签刷新 updated_at 后被误判为文件变更）
            Some((_, name, description, db_updated_at, category, skill_scope))
                if name == &skill.name
                    && description == &skill.description
                    && &skill.updated_at <= db_updated_at
                    && category == &skill.category
                    && skill_scope == &skill.skill_scope => {}
            _ => skills_to_upsert.push(skill),
        }
    }

    let skills_to_delete: Vec<String> = existing_map
        .iter()
        .filter(|(local_path, _)| !current_paths.contains(local_path.as_str()))
        .map(|(_, (id, ..))| id.clone())
        .collect();

    if skills_to_upsert.is_empty() && skills_to_delete.is_empty() && stale_repo_ids.is_empty() {
        return Ok(false);
    }

    let tx = db.transaction().map_err(|e| e.to_string())?;

    for skill in skills_to_upsert {
        crate::db::insert_skill(&tx, skill, source_dir_id, source_type)?;
    }

    for id in skills_to_delete {
        // 如果本地文件已被删除，同步清理绑定的受管软链接与数据库记录
        let records = crate::db::get_sync_records_for_skill(&tx, &id).unwrap_or_default();
        for record in records {
            let _ = crate::agent_sync::remove_only_if_symlink(&record.synced_path);
            let _ = crate::db::remove_sync_record(&tx, &id, &record.agent_id);
        }
        let _ = tx.execute("DELETE FROM skills WHERE id = ?1", rusqlite::params![id]);
    }

    for repo_id in stale_repo_ids {
        let _ = tx.execute("DELETE FROM repositories WHERE id = ?1", rusqlite::params![repo_id]);
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

/// 扫描并同步单个技能库目录（目录缺失/未挂载时直接跳过，防止误删数据库元数据）
async fn rescan_and_sync_dir_async(
    state: &AppState,
    path: String,
    source_dir_id: String,
    source_type: String,
) -> Result<bool, String> {
    let dir_path = PathBuf::from(&path);
    if !dir_path.exists() || !dir_path.is_dir() {
        return Ok(false);
    }

    let scanned = tauri::async_runtime::spawn_blocking(move || {
        scanner::scan_directory(&dir_path)
    })
    .await
    .map_err(|e| format!("Scan task panicked: {}", e))??;

    let mut db = state.db.lock().map_err(|e| e.to_string())?;
    sync_scanned_skills_to_db(&mut db, &scanned, &source_dir_id, &source_type)
}

/// 极轻量计算技能库浅层目录指纹（仅读取目录/文件元数据，不读正文内容，用于感知手动拷贝/删除/修改）
pub fn compute_libraries_shallow_fingerprint(paths: &[String]) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    fn should_skip_dir(name: &str) -> bool {
        let whitelisted = [
            ".claude",
            ".agents",
            ".cursor",
            ".codex",
            ".hermes-plugin",
            ".kimi-plugin",
        ];
        if whitelisted.iter().any(|w| *w == name) {
            return false;
        }
        name.starts_with('.')
            || name == "node_modules"
            || name == "target"
            || name == "dist"
            || name == "build"
            || name == "out"
    }

    fn hash_dir_shallow(
        dir: &Path,
        depth: usize,
        max_depth: usize,
        visited: &mut usize,
        max_entries: usize,
        hasher: &mut DefaultHasher,
    ) {
        if *visited >= max_entries {
            return;
        }
        let Ok(meta) = std::fs::metadata(dir) else {
            0u8.hash(hasher);
            return;
        };
        if !meta.is_dir() {
            return;
        }
        1u8.hash(hasher);
        if let Ok(modified) = meta.modified() {
            if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                dur.as_nanos().hash(hasher);
            }
        }

        let Ok(read_dir) = std::fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<(String, PathBuf)> = Vec::new();
        for entry in read_dir.flatten() {
            let fname = entry.file_name().to_string_lossy().to_string();
            if is_folder_icon_metadata_file(&fname) {
                continue;
            }
            entries.push((fname, entry.path()));
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (fname, entry_path) in entries {
            if *visited >= max_entries {
                break;
            }
            *visited += 1;

            let Ok(entry_meta) = std::fs::symlink_metadata(&entry_path) else {
                continue;
            };
            let is_dir = entry_meta.is_dir();
            if is_dir && should_skip_dir(&fname) {
                continue;
            }

            fname.hash(hasher);
            is_dir.hash(hasher);
            if !is_dir {
                entry_meta.len().hash(hasher);
            }
            if let Ok(modified) = entry_meta.modified() {
                if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                    dur.as_nanos().hash(hasher);
                }
            }

            if is_dir && depth < max_depth {
                hash_dir_shallow(&entry_path, depth + 1, max_depth, visited, max_entries, hasher);
            }
        }
    }

    let mut sorted_paths: Vec<&String> = paths.iter().collect();
    sorted_paths.sort();

    let mut hasher = DefaultHasher::new();
    let mut visited = 0usize;
    for p in sorted_paths {
        p.hash(&mut hasher);
        hash_dir_shallow(Path::new(p), 0, 3, &mut visited, 4000, &mut hasher);
    }
    hasher.finish()
}

/// 采样当前全部技能库的浅层目录指纹（仅在后台可见窗口巡检时调用）
pub async fn snapshot_libraries_shallow_fingerprint(app: &tauri::AppHandle) -> u64 {
    let dir_paths: Vec<String> = {
        let state = app.state::<AppState>();
        let Ok(db) = state.db.lock() else {
            return 0;
        };
        crate::db::get_source_directories(&db)
            .unwrap_or_default()
            .into_iter()
            .map(|d| d.path)
            .collect()
    };
    if dir_paths.is_empty() {
        return 0;
    }
    tauri::async_runtime::spawn_blocking(move || compute_libraries_shallow_fingerprint(&dir_paths))
        .await
        .unwrap_or(0)
}

static LOCAL_RESCAN_RUNNING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static LAST_LOCAL_RESCAN_MS: std::sync::atomic::AtomicI64 =
    std::sync::atomic::AtomicI64::new(0);

/// 纯本地、零网络增量同步全部已注册技能库：
/// 感知用户通过 Finder / 资源管理器直接拷入、删除或编辑的技能，若有实际变化则广播刷新主窗口与托盘面板。
pub async fn sync_all_local_directories_if_changed(app: tauri::AppHandle, force: bool) -> bool {
    use std::sync::atomic::Ordering;

    let now_ms = chrono::Utc::now().timestamp_millis();
    if !force {
        let last_ms = LAST_LOCAL_RESCAN_MS.load(Ordering::Relaxed);
        if now_ms.saturating_sub(last_ms) < 2000 {
            return false;
        }
    }

    if LOCAL_RESCAN_RUNNING
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return false;
    }

    struct ResetRunningGuard;
    impl Drop for ResetRunningGuard {
        fn drop(&mut self) {
            LOCAL_RESCAN_RUNNING.store(false, std::sync::atomic::Ordering::Release);
        }
    }
    let _guard = ResetRunningGuard;
    LAST_LOCAL_RESCAN_MS.store(now_ms, Ordering::Relaxed);

    let state = app.state::<AppState>();
    let dirs = {
        let Ok(db) = state.db.lock() else {
            return false;
        };
        crate::db::get_source_directories(&db).unwrap_or_default()
    };

    if dirs.is_empty() {
        return false;
    }

    // 跳过正处于 git clone 过程中的技能库，避免扫描半成品目录
    let active_clones: Vec<String> = state
        .clone_cancel_tokens
        .lock()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();

    let eligible_dirs: Vec<(String, String, String)> = dirs
        .into_iter()
        .filter(|d| {
            let p = Path::new(&d.path);
            if !p.exists() || !p.is_dir() {
                return false;
            }
            let norm_dir = d.path.replace('\\', "/");
            !active_clones.iter().any(|c| {
                let norm_c = c.replace('\\', "/");
                norm_c == norm_dir || norm_c.starts_with(&format!("{}/", norm_dir.trim_end_matches('/')))
            })
        })
        .map(|d| (d.id, d.path, d.source_type))
        .collect();

    if eligible_dirs.is_empty() {
        return false;
    }

    // 在独立阻塞线程池中完成全部磁盘扫描，不阻塞数据库互斥锁
    let scan_results = tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::with_capacity(eligible_dirs.len());
        for (dir_id, dir_path, source_type) in eligible_dirs {
            if let Ok(scanned) = scanner::scan_directory(Path::new(&dir_path)) {
                results.push((dir_id, source_type, scanned));
            }
        }
        results
    })
    .await
    .unwrap_or_default();

    let mut any_changed = false;
    {
        if let Ok(mut db) = state.db.lock() {
            for (dir_id, source_type, scanned) in scan_results {
                if let Ok(true) = sync_scanned_skills_to_db(&mut db, &scanned, &dir_id, &source_type)
                {
                    any_changed = true;
                }
            }
        }
    }

    if any_changed {
        crate::emit_data_changed(&app, "skills", "disk-sync");
    }

    any_changed
}

#[tauri::command]
pub async fn pull_repository(app: tauri::AppHandle, state: State<'_, AppState>, path: String) -> Result<String, String> {
    let target_path = Path::new(&path);
    
    // 完整 Git 仓库优先走增量 git pull；仅无 .git/objects 的提取型单技能走子目录更新
    let msg = if !target_path.join(".git").join("objects").exists()
        && target_path.join(crate::resource_hub::SOURCE_META_FILENAME).exists()
    {
        crate::resource_hub::update_installed_subskill(&state, target_path).await?
    } else {
        crate::git_engine::pull_repository(target_path).await?
    };
    
    let (source_dir_id, source_type): (String, String) = {
        let db = state.db.lock().unwrap();
        db.query_row(
            "SELECT id, source_type FROM source_directories WHERE path = ?1",
            rusqlite::params![path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(|e| e.to_string())?
    };

    // 在释放锁后异步扫描再增量同步数据库
    let _ = rescan_and_sync_dir_async(&state, path, source_dir_id, source_type).await?;
    crate::emit_data_changed(&app, "skills", "mutation");
    
    Ok(msg)
}

#[tauri::command]
pub async fn rescan_directory(app: tauri::AppHandle, state: State<'_, AppState>, path: String) -> Result<(), String> {
    let (source_dir_id, resolved_path, source_type) = {
        let db = state.db.lock().unwrap();

        // 优先按仓库根目录 path 或 id 精确匹配；若传入子仓库路径，则回退匹配所属的最深层根目录
        let matched_dir: Option<(String, String, String)> = db.query_row(
            "SELECT id, path, source_type FROM source_directories WHERE path = ?1 OR id = ?1",
            rusqlite::params![path],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).ok();

        match matched_dir {
            Some(row) => row,
            None => {
                let dirs = crate::db::get_source_directories(&db)?;
                let norm_input = Path::new(&path);
                dirs.into_iter()
                    .filter(|d| norm_input.starts_with(Path::new(&d.path)))
                    .max_by_key(|d| d.path.len())
                    .map(|d| (d.id, d.path, d.source_type))
                    .ok_or_else(|| format!("未找到对应的技能库目录: {}", path))?
            }
        }
    };

    let _ = rescan_and_sync_dir_async(&state, resolved_path, source_dir_id, source_type).await?;
    crate::emit_data_changed(&app, "skills", "mutation");

    Ok(())
}

#[tauri::command]
pub async fn update_source_directory_path(app: tauri::AppHandle, state: State<'_, AppState>, id: String, new_path: String) -> Result<(), String> {
    let normalized_new_path = normalize_folder_path(&new_path);
    let old_path = {
        let db = state.db.lock().unwrap();
        let old = crate::db::get_source_directory_by_id(&db, &id).ok().flatten().map(|d| d.path);
        db.execute(
            "UPDATE source_directories SET path = ?1 WHERE id = ?2",
            rusqlite::params![normalized_new_path, id],
        ).map_err(|e| format!("Failed to update path: {}", e))?;
        old
    };
    
    if let Some(old) = old_path {
        let normalized_old = normalize_folder_path(&old);
        if normalized_old != normalized_new_path {
            remove_folder_icon(&normalized_old);
            ensure_folder_icon(&normalized_new_path);
        }
    }
    
    rescan_directory(app, state, normalized_new_path).await?;
    
    Ok(())
}

#[tauri::command]
pub fn get_skill_content(path: String) -> Result<String, String> {
    let base = Path::new(&path);
    if base.is_file() {
        return std::fs::read_to_string(base).map_err(|e| e.to_string());
    }

    let skill_md_path = base.join("SKILL.md");
    let design_md_path = base.join("DESIGN.md");
    if skill_md_path.exists() {
        std::fs::read_to_string(skill_md_path).map_err(|e| e.to_string())
    } else if design_md_path.exists() {
        std::fs::read_to_string(design_md_path).map_err(|e| e.to_string())
    } else {
        Err("Skill markdown file not found in the specified path".to_string())
    }
}

#[tauri::command]
pub fn save_skill_content(path: String, content: String) -> Result<(), String> {
    let base = Path::new(&path);
    if base.is_file() {
        return std::fs::write(&base, content).map_err(|e| format!("Failed to save file: {}", e));
    }
    
    let skill_md_path = base.join("SKILL.md");
    std::fs::write(&skill_md_path, content).map_err(|e| format!("Failed to save SKILL.md: {}", e))
}

#[tauri::command]
pub fn get_skill_files(path: String) -> Result<Vec<SkillFile>, String> {
    let base = Path::new(&path);
    let mut files = Vec::new();
    
    if base.is_file() {
        if let Ok(content) = std::fs::read_to_string(base) {
            let filename = base.file_name().unwrap_or_default().to_string_lossy().to_string();
            files.push(SkillFile {
                name: filename,
                content,
                absolute_path: base.to_string_lossy().to_string(),
            });
        }
        return Ok(files);
    }
    
    let is_single_skill = is_single_skill_repo(base);
    let target_files = vec!["SKILL.md", "DESIGN.md", "README.md", "AGENTS.md", "README_CN.md", "CLAUDE.md"];
    
    for target in target_files {
        let is_skill = target == "SKILL.md" || target == "DESIGN.md";
        if let Some((actual_name, content, absolute_path)) = find_file_in_tree(base, target, is_skill, is_single_skill) {
            files.push(SkillFile {
                name: actual_name,
                content,
                absolute_path,
            });
        }
    }
    
    Ok(files)
}

#[tauri::command]
pub fn save_skill_file(path: String, filename: String, content: String) -> Result<(), String> {
    // 兼容老的 API，不做修改，但前端将改用新的 save_skill_file_by_path
    let base = Path::new(&path);
    let lower_name = filename.to_lowercase();
    let mut target_path = base.join(&filename);
    
    if let Ok(entries) = std::fs::read_dir(base) {
        for entry in entries.flatten() {
            if let Some(fname) = entry.file_name().to_str() {
                if fname.to_lowercase() == lower_name {
                    target_path = entry.path();
                    break;
                }
            }
        }
    }
    std::fs::write(&target_path, content).map_err(|e| format!("Failed to save {}: {}", filename, e))
}

#[tauri::command]
pub fn save_skill_file_by_path(absolute_path: String, content: String) -> Result<(), String> {
    std::fs::write(&absolute_path, content).map_err(|e| format!("Failed to save file: {}", e))
}

#[tauri::command]
pub fn open_email(to: String, subject: String, body: String) -> Result<(), String> {
    let encoded_subject = urlencoding::encode(&subject);
    let encoded_body = urlencoding::encode(&body);
    let mailto_url = format!("mailto:{}?subject={}&body={}", to, encoded_subject, encoded_body);

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&mailto_url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32")
            .args(&["url.dll,FileProtocolHandler", &mailto_url])
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&mailto_url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[tauri::command]
pub fn open_local_folder(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        if path.starts_with("mailto:") || path.starts_with("http://") || path.starts_with("https://") {
            std::process::Command::new("rundll32")
                .args(&["url.dll,FileProtocolHandler", &path])
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            std::process::Command::new("explorer")
                .arg(&path)
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn reveal_in_finder(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg("/select,")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        // Linux 下通常只能打开父目录
        if let Some(parent) = std::path::Path::new(&path).parent() {
            std::process::Command::new("xdg-open")
                .arg(parent)
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[derive(serde::Serialize, Clone)]
pub struct AppInfo {
    pub name: String,
    pub path: String,
    pub icon_base64: Option<String>,
}

#[tauri::command]
pub fn get_open_with_apps(path: String) -> Result<Vec<AppInfo>, String> {
    #[cfg(target_os = "macos")]
    {
        let script = format!(r#"
import Cocoa
let fileURL = URL(fileURLWithPath: "{}")
if let appURLs = LSCopyApplicationURLsForURL(fileURL as CFURL, [.viewer, .editor])?.takeRetainedValue() as? [URL] {{
    var seen = Set<String>()
    for url in appURLs {{
        let path = url.path
        if seen.contains(path) {{ continue }}
        seen.insert(path)
        let name = url.deletingPathExtension().lastPathComponent
        var base64Str = ""
        if let icon = NSWorkspace.shared.icon(forFile: path) as NSImage? {{
            let size = NSSize(width: 32, height: 32)
            let newImage = NSImage(size: size)
            newImage.lockFocus()
            icon.draw(in: NSRect(origin: .zero, size: size), from: NSRect(origin: .zero, size: icon.size), operation: .copy, fraction: 1.0)
            newImage.unlockFocus()
            if let tiffData = newImage.tiffRepresentation, 
               let bitmap = NSBitmapImageRep(data: tiffData), 
               let pngData = bitmap.representation(using: .png, properties: [:]) {{
                base64Str = pngData.base64EncodedString()
            }}
        }}
        print("\(name)||\(path)||\(base64Str)")
    }}
}}
"#, path.replace("\"", "\\\""));

        let output = std::process::Command::new("swift")
            .arg("-e")
            .arg(&script)
            .output()
            .map_err(|e| e.to_string())?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut apps = Vec::new();
        for line in stdout.lines() {
            let parts: Vec<&str> = line.split("||").collect();
            if parts.len() >= 2 {
                apps.push(AppInfo {
                    name: parts[0].to_string(),
                    path: parts[1].to_string(),
                    icon_base64: if parts.len() > 2 && !parts[2].is_empty() { Some(parts[2].to_string()) } else { None },
                });
            }
        }
        Ok(apps)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(vec![])
    }
}

#[tauri::command]
pub fn open_with_app(file_path: String, app_path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-a")
            .arg(&app_path)
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

use crate::models::{AgentConfig, SyncRecord};
use crate::agent_sync;

/// 解析技能实际需要创建软链接的源路径（若是入口文档如 SKILL.md 则指向其所在目录）
fn resolve_skill_source_path(skill_path: &str) -> std::path::PathBuf {
    let mut actual_source_path = std::path::PathBuf::from(skill_path);
    let is_skill_md = actual_source_path.file_name().map_or(false, |n| {
        let n_lower = n.to_string_lossy().to_lowercase();
        n_lower == "skill.md" || n_lower == "skill.mdx" || n_lower == "design.md"
    });
    if is_skill_md {
        if let Some(parent) = actual_source_path.parent() {
            actual_source_path = parent.to_path_buf();
        }
    }
    actual_source_path
}

/// 清理某个 Agent 名下记录在数据库中的全部磁盘软链接
fn remove_all_symlinks_for_agent(db: &rusqlite::Connection, agent_id: &str) -> usize {
    let mut removed = 0usize;
    if let Ok(mut stmt) = db.prepare("SELECT synced_path FROM sync_records WHERE agent_id = ?1") {
        if let Ok(rows) = stmt.query_map(rusqlite::params![agent_id], |row| row.get::<_, String>(0)) {
            for synced_path in rows.flatten() {
                if agent_sync::remove_symlink(&synced_path).is_ok() {
                    removed += 1;
                }
            }
        }
    }
    removed
}

#[tauri::command]
pub fn get_agents(state: State<'_, AppState>) -> Result<Vec<AgentConfig>, String> {
    let db = state.db.lock().unwrap();
    crate::db::get_all_agents(&db)
}

#[tauri::command]
pub fn add_agent(state: State<'_, AppState>, agent: AgentConfig) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    crate::db::insert_agent_config(&db, &agent)
}

/// 按 ID 更新客户端配置；若修改了 skills_path，自动将已同步的技能软链接迁移至新目录
#[tauri::command]
pub fn update_agent(state: State<'_, AppState>, agent: AgentConfig) -> Result<usize, String> {
    let db = state.db.lock().unwrap();

    let old_skills_path: String = db
        .query_row(
            "SELECT skills_path FROM agent_configs WHERE id = ?1",
            rusqlite::params![agent.id],
            |row| row.get(0),
        )
        .map_err(|_| "未找到对应的客户端配置".to_string())?;

    let path_changed = old_skills_path.trim() != agent.skills_path.trim();
    // 迁移前先获取仍有效的同步记录（同时顺带清理用户手动删掉的失效记录）
    let existing_records = if path_changed {
        crate::db::get_sync_records_for_agent(&db, &agent.id)?
    } else {
        Vec::new()
    };

    crate::db::update_agent_config(&db, &agent)?;

    let mut migrated_count = 0usize;
    if path_changed && !existing_records.is_empty() {
        for record in existing_records {
            let skill_info: Result<(String, String), _> = db.query_row(
                "SELECT local_path, name FROM skills WHERE id = ?1",
                rusqlite::params![record.skill_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            );

            if let Ok((skill_path, skill_name)) = skill_info {
                let actual_source = resolve_skill_source_path(&skill_path);
                let actual_source_str = actual_source.to_string_lossy().to_string();
                let new_synced_path =
                    agent_sync::create_symlink(&actual_source_str, &agent.skills_path, &skill_name)?;

                if new_synced_path != record.synced_path {
                    let _ = agent_sync::remove_symlink(&record.synced_path);
                }

                let updated_record = SyncRecord {
                    skill_id: record.skill_id,
                    agent_id: record.agent_id,
                    sync_type: record.sync_type,
                    synced_path: new_synced_path,
                    synced_at: chrono::Utc::now().to_rfc3339(),
                    status: "success".to_string(),
                };
                crate::db::insert_sync_record(&db, &updated_record)?;
                migrated_count += 1;
            }
        }
    }

    Ok(migrated_count)
}

/// 切换客户端启用/停用状态；停用时按需清理该客户端已同步的磁盘软链接及同步记录
#[tauri::command]
pub fn toggle_agent_enabled(
    state: State<'_, AppState>,
    id: String,
    is_enabled: bool,
    clear_symlinks: bool,
) -> Result<usize, String> {
    let db = state.db.lock().unwrap();
    let mut cleared = 0usize;
    if !is_enabled && clear_symlinks {
        cleared = remove_all_symlinks_for_agent(&db, &id);
        crate::db::clear_sync_records_for_agent(&db, &id)?;
    }
    crate::db::set_agent_enabled(&db, &id, is_enabled)?;
    Ok(cleared)
}

#[tauri::command]
pub fn delete_agent(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    // 删除配置前先清理磁盘上的对应软链接，避免留下孤立符号链接
    let _ = remove_all_symlinks_for_agent(&db, &id);
    crate::db::delete_agent_config(&db, &id)
}

/// 轻量只读探测用户主目录下存在哪些客户端特征目录（用于预设列表智能置顶“已检测”）
#[tauri::command]
pub fn detect_installed_agent_paths(rel_paths: Vec<String>) -> Vec<String> {
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return Vec::new();
    };
    let home_path = std::path::PathBuf::from(home);
    rel_paths
        .into_iter()
        .filter(|rel| {
            let trimmed = rel.trim();
            !trimmed.is_empty() && !trimmed.contains("..") && home_path.join(trimmed).exists()
        })
        .collect()
}

#[tauri::command]
pub fn sync_skill(state: State<'_, AppState>, skill_id: String, agent_id: String) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    
    // 1. Fetch skill and agent to get their paths
    let skill_path: String = db.query_row(
        "SELECT local_path FROM skills WHERE id = ?1",
        rusqlite::params![skill_id],
        |row| row.get(0),
    ).map_err(|e| e.to_string())?;

    let agent_skills_path: String = db.query_row(
        "SELECT skills_path FROM agent_configs WHERE id = ?1",
        rusqlite::params![agent_id],
        |row| row.get(0),
    ).map_err(|e| e.to_string())?;

    let skill_name: String = db.query_row(
        "SELECT name FROM skills WHERE id = ?1",
        rusqlite::params![skill_id],
        |row| row.get(0),
    ).map_err(|e| e.to_string())?;

    // 2. Determine actual source path to symlink
    let actual_source_path = resolve_skill_source_path(&skill_path);

    // 3. Create Symlink
    let actual_source_str = actual_source_path.to_string_lossy().to_string();
    let synced_path = agent_sync::create_symlink(&actual_source_str, &agent_skills_path, &skill_name)?;

    // 4. Record in DB
    let record = SyncRecord {
        skill_id: skill_id.clone(),
        agent_id: agent_id.clone(),
        sync_type: "symlink".to_string(),
        synced_path,
        synced_at: chrono::Utc::now().to_rfc3339(),
        status: "success".to_string(),
    };
    crate::db::insert_sync_record(&db, &record)?;

    Ok(())
}

/// 将整个 Git 仓库（或目录）作为一个软链接单元同步到指定 Agent 的 skills 目录
#[tauri::command]
pub fn sync_repo_to_agent(
    state: State<'_, AppState>,
    repo_path: String,
    agent_id: String,
    repo_name: String,
) -> Result<String, String> {
    let db = state.db.lock().unwrap();

    let agent_skills_path: String = db.query_row(
        "SELECT skills_path FROM agent_configs WHERE id = ?1",
        rusqlite::params![agent_id],
        |row| row.get(0),
    ).map_err(|e| e.to_string())?;

    // 优先找 Git 根目录，否则直接使用 repo_path
    let source_path = std::path::Path::new(&repo_path);
    let link_target = find_git_root(source_path)
        .unwrap_or_else(|| source_path.to_path_buf());

    let link_target_str = link_target.to_string_lossy().to_string();
    let synced_path = agent_sync::create_symlink(&link_target_str, &agent_skills_path, &repo_name)?;

    Ok(synced_path)
}

#[tauri::command]
pub fn unsync_skill(state: State<'_, AppState>, skill_id: String, agent_id: String) -> Result<(), String> {
    let db = state.db.lock().unwrap();
    
    // 1. Get sync record
    let record_res = db.query_row(
        "SELECT synced_path FROM sync_records WHERE skill_id = ?1 AND agent_id = ?2",
        rusqlite::params![skill_id, agent_id],
        |row| row.get::<_, String>(0),
    );

    if let Ok(synced_path) = record_res {
        // 2. Remove Symlink
        agent_sync::remove_symlink(&synced_path)?;
    }

    // 3. Remove record
    crate::db::remove_sync_record(&db, &skill_id, &agent_id)?;

    Ok(())
}

#[tauri::command]
pub fn get_sync_records_for_skill(state: State<'_, AppState>, skill_id: String) -> Result<Vec<SyncRecord>, String> {
    let db = state.db.lock().unwrap();
    crate::db::get_sync_records_for_skill(&db, &skill_id)
}

#[tauri::command]
pub fn get_sync_records_for_agent(state: State<'_, AppState>, agent_id: String) -> Result<Vec<SyncRecord>, String> {
    let db = state.db.lock().unwrap();
    crate::db::get_sync_records_for_agent(&db, &agent_id)
}

#[tauri::command]
pub fn update_source_directory_icon(app: tauri::AppHandle, state: State<'_, AppState>, id: String, icon: Option<String>) -> Result<(), String> {
    {
        let db = state.db.lock().unwrap();
        crate::db::update_source_directory_icon(&db, &id, icon)?;
    }
    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(())
}

#[tauri::command]
pub fn update_source_directories_order(app: tauri::AppHandle, state: State<'_, AppState>, ids: Vec<String>) -> Result<(), String> {
    {
        let db = state.db.lock().map_err(|_| "Failed to lock database")?;
        crate::db::update_source_directories_order(&db, ids)?;
    }
    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(())
}

#[tauri::command]
pub fn rename_source_directory(app: tauri::AppHandle, state: State<'_, AppState>, id: String, new_label: String) -> Result<(), String> {
    {
        let db = state.db.lock().map_err(|_| "Failed to lock database")?;
        crate::db::rename_source_directory(&db, &id, &new_label)?;
    }
    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(())
}

#[tauri::command]
pub fn remove_source_directory(app: tauri::AppHandle, state: State<'_, AppState>, id: String, delete_local: bool) -> Result<(), String> {
    let (dir, sync_records) = {
        let db = state.db.lock().unwrap();
        let dir = crate::db::get_source_directory_by_id(&db, &id)?
            .ok_or_else(|| "Directory not found".to_string())?;
        if dir.is_protected && delete_local {
            return Err("This is a protected system folder and cannot be deleted from disk.".to_string());
        }
        let records = if delete_local {
            crate::db::get_sync_records_for_source_directory(&db, &id).unwrap_or_default()
        } else {
            Vec::new()
        };
        (dir, records)
    };

    let normalized_path = normalize_folder_path(&dir.path);

    if delete_local && !dir.is_protected {
        // 彻底删除本地文件夹前，先清理该库技能在各 Agent 目录下生成的软链接，避免残留断链
        for record in &sync_records {
            let _ = crate::agent_sync::remove_symlink(&record.synced_path);
        }
        let p = Path::new(&normalized_path);
        if p.exists() {
            std::fs::remove_dir_all(p).map_err(|e| format!("无法删除本地文件夹: {}", e))?;
        }
    }

    {
        let db = state.db.lock().unwrap();
        crate::db::remove_source_directory(&db, &id)?;
    }

    // 仅从列表移除（保留本地文件夹）时，释放数据库锁后再恢复系统默认文件夹图标
    if !delete_local {
        remove_folder_icon(&normalized_path);
    }

    crate::emit_data_changed(&app, "skills", "mutation");

    Ok(())
}

#[tauri::command]
pub fn create_local_skill_library(app: tauri::AppHandle, state: State<'_, AppState>, name: String, path: String) -> Result<String, String> {
    // 归一化路径（展开 ~ 并去除冗余末尾斜杠）
    let path = normalize_folder_path(&path);

    if let Err(e) = std::fs::create_dir_all(&path) {
        return Err(format!("Failed to create directory: {}", e));
    }

    // 扫描目录中已有技能（空目录开销极低，且可确保导入已有目录时技能立即出现）
    let scanned_skills = scanner::scan_directory(Path::new(&path)).unwrap_or_default();

    let id = {
        let mut db = state.db.lock().unwrap();

        // 若该路径已注册，则复用原记录避免 UNIQUE 冲突
        let existing_id: Option<String> = db
            .query_row(
                "SELECT id FROM source_directories WHERE path = ?1",
                rusqlite::params![path],
                |row| row.get(0),
            )
            .ok();

        let dir_id = if let Some(eid) = existing_id {
            eid
        } else {
            let new_id = uuid::Uuid::new_v4().to_string();
            let added_at = chrono::Utc::now().to_rfc3339();
            db.execute(
                "INSERT INTO source_directories (id, path, label, source_type, is_default, icon, sort_order, is_protected, added_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                rusqlite::params![new_id, path, name, "local", false, Option::<String>::None, 0, false, added_at],
            ).map_err(|e| e.to_string())?;
            new_id
        };

        if !scanned_skills.is_empty() {
            let tx = db.transaction().map_err(|e| e.to_string())?;
            for skill in scanned_skills {
                let _ = crate::db::insert_skill(&tx, &skill, &dir_id, "local");
            }
            tx.commit().map_err(|e| e.to_string())?;
        }

        dir_id
    };

    ensure_folder_icon(&path);
    crate::emit_data_changed(&app, "skills", "mutation");

    Ok(id)
}


#[tauri::command]
pub fn merge_skill_libraries(app: tauri::AppHandle, state: State<'_, AppState>, target_id: String, source_path: String, strategy: String) -> Result<String, String> {
    let normalized_source = normalize_folder_path(&source_path);
    let target_dir = {
        let db = state.db.lock().unwrap();
        crate::db::get_source_directory_by_id(&db, &target_id)?
            .ok_or_else(|| "Target directory not found".to_string())?
    };

    let source_path_buf = Path::new(&normalized_source);
    let target_path_buf = Path::new(&target_dir.path);

    if !source_path_buf.exists() || !source_path_buf.is_dir() {
        return Err("Source path is invalid".to_string());
    }

    let mut has_non_skill_files = false;
    let mut merged_count = 0;

    if let Ok(entries) = std::fs::read_dir(&source_path_buf) {
        for entry in entries.flatten() {
            let path = entry.path();
            let file_name = entry.file_name();
            if path.is_dir() {
                let dest = target_path_buf.join(&file_name);
                if strategy == "move" {
                    if std::fs::rename(&path, &dest).is_err() {
                        if copy_dir_all(&path, &dest).is_ok() {
                            let _ = std::fs::remove_dir_all(&path);
                        }
                    }
                } else {
                    let _ = copy_dir_all(&path, &dest);
                }
                merged_count += 1;
            } else {
                let fname_str = file_name.to_string_lossy();
                // 忽略点文件以及 SkillHub 自身的文件夹图标元数据（如 macOS Icon\r、Windows desktop.ini）
                if !fname_str.starts_with('.') && !is_folder_icon_metadata_file(&fname_str) {
                    has_non_skill_files = true;
                }
            }
        }
    }

    if strategy == "move" {
        if has_non_skill_files {
            crate::emit_data_changed(&app, "skills", "mutation");
            return Ok(format!("Merged {} skills. The source folder was kept because it contains non-skill files.", merged_count));
        } else {
            let _ = std::fs::remove_dir_all(&source_path_buf);
            // 若源文件夹本身也是已注册的技能库，同步移除其数据库记录，避免残留失效库条目
            if !source_path_buf.exists() {
                let db = state.db.lock().unwrap();
                if let Ok(src_dir_id) = db.query_row::<String, _, _>(
                    "SELECT id FROM source_directories WHERE path = ?1",
                    rusqlite::params![normalized_source],
                    |row| row.get(0),
                ) {
                    let _ = crate::db::remove_source_directory(&db, &src_dir_id);
                }
            }
            crate::emit_data_changed(&app, "skills", "mutation");
            return Ok(format!("Merged {} skills and deleted the source folder.", merged_count));
        }
    }

    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(format!("Copied {} skills to the target library.", merged_count))
}

// ========================= 智能引用提示词 =========================

/// 从路径向上找 .git 目录，返回仓库根路径
fn find_git_root(path: &Path) -> Option<std::path::PathBuf> {
    let mut current = path;
    loop {
        if current.join(".git").exists() {
            return Some(current.to_path_buf());
        }
        match current.parent() {
            Some(p) => current = p,
            None => return None,
        }
    }
}

/// 生成目录树字符串（最多 2 层深，过滤噪音目录）
fn generate_file_tree(dir: &Path, entry_file: &Path, max_depth: usize) -> String {
    let excluded = [
        // 构建与依赖
        "node_modules", "target", "dist", "build", "out", ".git",
        // Python 噪音
        "tests", "test", "__pycache__", "venv", ".venv",
        ".pytest_cache", ".mypy_cache", "coverage", ".coverage",
        // 系统元数据
        "__MACOSX", "__tests__",
    ];
    let mut lines = Vec::new();
    collect_tree(entry_file, dir, 0, max_depth, &excluded, &mut lines);
    lines.join("\n")
}

/// 每个目录超过此数量时触发折叠
const FOLD_THRESHOLD: usize = 6;
/// 折叠时展示的条目数
const FOLD_SHOW: usize = 4;

fn collect_tree(
    entry_file: &Path,
    current: &Path,
    depth: usize,
    max_depth: usize,
    excluded: &[&str],
    lines: &mut Vec<String>,
) {
    if depth > max_depth {
        return;
    }
    let Ok(all_entries) = std::fs::read_dir(current) else { return };
    let mut all_items: Vec<_> = all_entries.flatten().collect();
    // 目录在前，文件在后，同类按名排序
    all_items.sort_by_key(|e| {
        let is_file = e.path().is_file();
        (if is_file { 1u8 } else { 0u8 }, e.file_name())
    });

    // 过滤隐藏条目和黑名单目录
    let visible: Vec<_> = all_items.into_iter().filter(|e| {
        let name = e.file_name().to_string_lossy().to_string();
        !name.starts_with('.') && !excluded.contains(&name.as_str())
    }).collect();

    let total = visible.len();
    let show_count = if total > FOLD_THRESHOLD { FOLD_SHOW } else { total };
    let remaining = total.saturating_sub(show_count);

    for (i, entry) in visible.iter().take(show_count).enumerate() {
        let name = entry.file_name().to_string_lossy().to_string();
        // 当无省略行时，最后一项用 └── ；否则省略行才是最后一项
        let is_last = i == show_count - 1 && remaining == 0;
        let prefix = if depth == 0 {
            "".to_string()
        } else {
            "│   ".repeat(depth - 1) + if is_last { "└── " } else { "├── " }
        };
        let path = entry.path();
        let is_entry = path == entry_file;
        let suffix = if is_entry { "     ← 主文件（请先阅读）" } else { "" };

        if path.is_dir() {
            lines.push(format!("{}{}/{}", prefix, name, suffix));
            if depth < max_depth {
                collect_tree(entry_file, &path, depth + 1, max_depth, excluded, lines);
            }
        } else {
            lines.push(format!("{}{}{}", prefix, name, suffix));
        }
    }

    // 折叠省略行（始终是最后一条）
    if remaining > 0 {
        let prefix = if depth == 0 {
            "".to_string()
        } else {
            "│   ".repeat(depth - 1) + "└── "
        };
        lines.push(format!("{}... 及其他 {} 个文件/目录", prefix, remaining));
    }
}

/// 生成仓库一级目录概览（用于 scope=repo 场景）
fn generate_top_level_overview(repo_root: &Path, entry_file: &Path) -> String {
    let Ok(entries) = std::fs::read_dir(repo_root) else { return String::new() };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|e| e.file_name());

    let excluded = ["node_modules", "target", "dist", "build", "out", ".git"];
    let mut lines = Vec::new();
    for entry in items {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || excluded.contains(&name.as_str()) {
            continue;
        }
        let path = entry.path();
        let is_entry = path == entry_file;
        let suffix = if is_entry { "     ← 技能主文件" } else { "" };
        if path.is_dir() {
            lines.push(format!("├── {}/{}", name, suffix));
        } else {
            lines.push(format!("├── {}{}", name, suffix));
        }
    }
    if let Some(last) = lines.last_mut() {
        *last = last.replacen("├──", "└──", 1);
    }
    lines.join("\n")
}

/// 获取仓库下所有技能数量（用于推断 repo_type）
fn count_skills_in_repo(all_skills: &[crate::models::Skill], repo_root: &Path) -> usize {
    let root_str = repo_root.to_string_lossy();
    all_skills.iter()
        .filter(|s| s.local_path.starts_with(root_str.as_ref()))
        .count()
}

#[tauri::command]
pub fn generate_skill_reference_prompt(state: State<'_, AppState>, skill_id: String) -> Result<String, String> {
    let db = state.db.lock().unwrap();

    // 查询技能信息
    let skill = {
        let mut stmt = db.prepare(
            "SELECT id, name, description, local_path, source_type, skill_scope, online_url FROM skills WHERE id = ?1"
        ).map_err(|e| e.to_string())?;
        let result = stmt.query_row(rusqlite::params![skill_id], |row| {
            Ok((
                row.get::<_, String>(0)?,  // id
                row.get::<_, String>(1)?,  // name
                row.get::<_, String>(2)?,  // description
                row.get::<_, String>(3)?,  // local_path
                row.get::<_, String>(4)?,  // source_type
                row.get::<_, Option<String>>(5)?.unwrap_or_else(|| "repo".to_string()), // skill_scope
                row.get::<_, Option<String>>(6)?,  // online_url
            ))
        }).map_err(|e| format!("找不到技能: {}", e))?;
        result
    };

    let (_id, name, description, local_path, source_type, skill_scope, online_url) = skill;

    // 场景 5：线上收藏技能
    if source_type == "online" {
        let mut url = online_url.unwrap_or_else(|| local_path.clone());
        if url.ends_with(".git") {
            url.truncate(url.len() - 4);
        }
        let desc_line = if description.is_empty() {
            String::new()
        } else {
            format!("- 描述: {}\n", description)
        };
        return Ok(format!(
"## 技能引用：{name}

{desc_line}
### 技能地址
{url}

⚠️ 此技能以线上地址管理，未在本地存储。
请访问上述地址阅读技能文件及相关内容。",
            name = name,
            desc_line = desc_line,
            url = url,
        ));
    }

    let skill_path = Path::new(&local_path);

    // 查询所有技能（用于 repo_type 推断）
    let all_skills = crate::db::get_all_skills(&db)?;

    // 找仓库根目录
    let repo_root = find_git_root(skill_path)
        .or_else(|| skill_path.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| skill_path.parent().unwrap_or(skill_path).to_path_buf());

    // 推断 repo_type
    let skills_in_repo = count_skills_in_repo(&all_skills, &repo_root);
    let repo_type = if skills_in_repo >= 2 { "collection" } else { "single" };

    // 仓库名（取目录最后一段）
    let repo_name = repo_root.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "未知仓库".to_string());

    // 生成提示词
    let prompt = match skill_scope.as_str() {
        "loose" => {
            // 场景 1：散装技能 —— 单文件 + 仓库根兜底
            format!(
"## 技能引用：{name}

- 描述: {description}
- 来源: {repo_name}

### 技能文件
{local_path}

请阅读上述文件，按照其中定义的角色、规则和工作流程执行任务。

### 执行指令
请主动读取包含此入口文件的所在目录结构。如果该目录下存在 `scripts`、`references`、`assets`、`agents` 等配套文件夹或其他相关文件，请务必一并阅读并结合相对路径进行理解。**不要仅仅只阅读入口文件本身。**在执行任务前，请确认你已掌握了该技能所需的全部配套上下文。

### 仓库上下文
如需参考共享资源（包括但不限于脚本、示例、文档等），
可在仓库根目录中查找：
{repo_root}",
                name = name,
                description = description,
                repo_name = repo_name,
                local_path = local_path,
                repo_root = repo_root.display(),
            )
        }
        "packed" => {
            let skill_dir = skill_path.parent()
                .unwrap_or(skill_path);
            let entry_file_name = skill_path.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "主文件".to_string());
            let file_tree = generate_file_tree(skill_dir, skill_path, 2);

            if repo_type == "collection" {
                // 场景 2：独立包 × 合集
                format!(
"## 技能引用：{name}

- 描述: {description}
- 来源: {repo_name} 技能合集

### 技能目录
{skill_dir}

该目录下的文件：
{file_tree}

请先阅读目录下的 {entry_file_name}，技能配套的脚本和文档均在上述目录内。

### 执行指令
请主动读取完整的技能目录结构。务必探索并加载配套的 `scripts`、`references`、`assets`、`agents` 等关联文件夹及其内部文件，保留并理解它们之间的相对目录结构。**不要仅仅只阅读入口文件（{entry_file_name}）本身。**在执行任务前，请确认你已掌握并加载了这个 skill 需要的全部配套上下文。

### 仓库上下文
此技能属于技能合集。如需引用共享资源（包括但不限于公共脚本、
hooks、测试工具等），可在仓库根目录中查找：
{repo_root}",
                    name = name,
                    description = description,
                    repo_name = repo_name,
                    skill_dir = skill_dir.display(),
                    file_tree = file_tree,
                    entry_file_name = entry_file_name,
                    repo_root = repo_root.display(),
                )
            } else {
                // 场景 3：独立包 × 单技能
                format!(
"## 技能引用：{name}

- 描述: {description}
- 来源: {repo_name}

### 技能目录
{skill_dir}

该目录下的文件：
{file_tree}

请先阅读目录下的 {entry_file_name}。

### 执行指令
请主动读取完整的技能目录结构。务必探索并加载配套的 `scripts`、`references`、`assets`、`agents` 等关联文件夹及其内部文件，保留并理解它们之间的相对目录结构。**不要仅仅只阅读入口文件（{entry_file_name}）本身。**在执行任务前，请确认你已掌握并加载了这个 skill 需要的全部配套上下文。

### 仓库级配套资源
整个仓库都是此技能的配套资源，包含文档、示例、脚本等：
{repo_root}

如需额外的文档、模板、示例或脚本，请在仓库根目录中查找。",
                    name = name,
                    description = description,
                    repo_name = repo_name,
                    skill_dir = skill_dir.display(),
                    file_tree = file_tree,
                    entry_file_name = entry_file_name,
                    repo_root = repo_root.display(),
                )
            }
        }
        _ => {
            // 场景 4：整仓 (repo) —— 入口文件 + 仓库根 + 一级目录概览
            let overview = generate_top_level_overview(&repo_root, skill_path);
            format!(
"## 技能引用：{name}

- 描述: {description}
- 来源: {repo_name}

### 技能入口
{local_path}

请先阅读上述入口文件。

### 执行指令
请主动读取完整的技能仓库目录结构。务必探索并加载配套的 `scripts`、`references`、`assets`、`agents` 等关联文件夹及其内部文件，保留并理解它们之间的相对目录结构。**不要仅仅只阅读入口文件本身。**在执行任务前，请确认你已掌握并加载了这个 skill 需要的全部配套上下文。技能的所有配套脚本、文档、模板、示例均在仓库目录内，可自由探索：
{repo_root}

仓库主要内容：
{overview}",
                name = name,
                description = description,
                repo_name = repo_name,
                local_path = local_path,
                repo_root = repo_root.display(),
                overview = overview,
            )
        }
    };

    Ok(prompt)
}

/// 线上收藏技能：不需要本地文件，直接保存 URL
#[tauri::command]
pub fn add_online_skill(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
    name: String,
    description: String,
    source_dir_id: String,
) -> Result<(), String> {
    {
        let db = state.db.lock().unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        let id = uuid::Uuid::new_v4().to_string();
        crate::db::add_online_skill(&db, &id, &url, &name, &description, &source_dir_id, &now)?;
    }
    crate::emit_data_changed(&app, "skills", "mutation");
    Ok(())
}

const TRANSLATE_CANCELLED_ERR: &str = "__CANCELLED__";
const TRANSLATE_PROVIDER_COOLDOWN_SECS: i64 = 120;
const TRANSLATE_BING_RATELIMIT_COOLDOWN_SECS: i64 = 180;
const TRANSLATE_PREFERRED_TTL_SECS: i64 = 1200; // 会话锁源 20 分钟
const TRANSLATE_CONNECT_TIMEOUT_MS: u64 = 2500;
const TRANSLATE_MAX_UNIT_CHARS: usize = 450;
const TRANSLATE_MAX_BATCH_ITEMS: usize = 18;
const TRANSLATE_MAX_BATCH_CHARS: usize = 1600;
const TRANSLATE_BING_SUBBATCH_CHARS: usize = 900; // 必应匿名单次请求保守上限（<1000）
const TRANSLATE_GOOGLE_CONCURRENCY: usize = 4;
const TRANSLATE_BING_CONCURRENCY: usize = 2; // 限制必应并发度以降低触发风控限流概率
const TRANSLATE_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// 各翻译通道冷却截止时间戳（Unix 秒，0 表示就绪）
static BING_DIRECT_COOLDOWN_UNTIL: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static BING_PROXY_COOLDOWN_UNTIL: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static GOOGLE_PROXY_COOLDOWN_UNTIL: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static GOOGLE_DIRECT_COOLDOWN_UNTIL: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static TENCENT_DIRECT_COOLDOWN_UNTIL: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static MYMEMORY_DIRECT_COOLDOWN_UNTIL: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static MYMEMORY_PROXY_COOLDOWN_UNTIL: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
enum TranslateProvider {
    None = 0,
    BingDirect = 1,
    BingProxy = 2,
    GoogleProxy = 3,
    GoogleDirect = 4,
}

impl TranslateProvider {
    fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::BingDirect,
            2 => Self::BingProxy,
            3 => Self::GoogleProxy,
            4 => Self::GoogleDirect,
            _ => Self::None,
        }
    }

    fn is_bing(self) -> bool {
        matches!(self, Self::BingDirect | Self::BingProxy)
    }

    fn cooldown_atomic(self) -> Option<&'static std::sync::atomic::AtomicI64> {
        match self {
            Self::None => None,
            Self::BingDirect => Some(&BING_DIRECT_COOLDOWN_UNTIL),
            Self::BingProxy => Some(&BING_PROXY_COOLDOWN_UNTIL),
            Self::GoogleProxy => Some(&GOOGLE_PROXY_COOLDOWN_UNTIL),
            Self::GoogleDirect => Some(&GOOGLE_DIRECT_COOLDOWN_UNTIL),
        }
    }
}

// 会话级首选高速源（竞速胜出后自动锁定 20 分钟）
static PREFERRED_PROVIDER: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
static PREFERRED_PROVIDER_EXPIRES_AT: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

#[derive(Clone, Debug)]
struct BingAuthSession {
    base_url: String,
    referer_url: String,
    ig: String,
    iid: String,
    key: String,
    token: String,
    cookie_header: String,
    expires_at_ms: i64,
    sfx: u32,
}

static BING_DIRECT_SESSION: std::sync::OnceLock<tokio::sync::Mutex<Option<BingAuthSession>>> =
    std::sync::OnceLock::new();
static BING_PROXY_SESSION: std::sync::OnceLock<tokio::sync::Mutex<Option<BingAuthSession>>> =
    std::sync::OnceLock::new();

fn bing_session_cache(use_proxy: bool) -> &'static tokio::sync::Mutex<Option<BingAuthSession>> {
    if use_proxy {
        BING_PROXY_SESSION.get_or_init(|| tokio::sync::Mutex::new(None))
    } else {
        BING_DIRECT_SESSION.get_or_init(|| tokio::sync::Mutex::new(None))
    }
}

static TRANSLATE_PROXY_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
static TRANSLATE_DIRECT_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();

struct TranslationCancelToken {
    cancelled: std::sync::atomic::AtomicBool,
    notify: tokio::sync::Notify,
}

impl TranslationCancelToken {
    fn new() -> Self {
        Self {
            cancelled: std::sync::atomic::AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::SeqCst)
    }

    async fn wait_cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

static ACTIVE_TRANSLATIONS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<TranslationCancelToken>>>,
> = std::sync::OnceLock::new();

fn active_translations() -> &'static std::sync::Mutex<
    std::collections::HashMap<String, std::sync::Arc<TranslationCancelToken>>,
> {
    ACTIVE_TRANSLATIONS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

struct ActiveTranslationGuard {
    request_id: String,
}

impl Drop for ActiveTranslationGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = active_translations().lock() {
            map.remove(&self.request_id);
        }
    }
}

fn translate_proxy_client() -> &'static reqwest::Client {
    TRANSLATE_PROXY_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_millis(TRANSLATE_CONNECT_TIMEOUT_MS))
            .pool_max_idle_per_host(6)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn translate_direct_client() -> &'static reqwest::Client {
    TRANSLATE_DIRECT_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(std::time::Duration::from_millis(TRANSLATE_CONNECT_TIMEOUT_MS))
            .pool_max_idle_per_host(6)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn is_cooldown_elapsed(now: i64, cooldown_until: i64) -> bool {
    cooldown_until <= 0 || now >= cooldown_until
}

fn is_provider_ready(cooldown_until: &std::sync::atomic::AtomicI64) -> bool {
    let until = cooldown_until.load(std::sync::atomic::Ordering::Relaxed);
    is_cooldown_elapsed(chrono::Utc::now().timestamp(), until)
}

fn mark_provider_cooldown(cooldown_until: &std::sync::atomic::AtomicI64, secs: i64) {
    let until = chrono::Utc::now().timestamp() + secs.max(1);
    cooldown_until.store(until, std::sync::atomic::Ordering::Relaxed);
}

fn mark_provider_ok(cooldown_until: &std::sync::atomic::AtomicI64) {
    cooldown_until.store(0, std::sync::atomic::Ordering::Relaxed);
}

fn resolve_preferred_provider_at(now: i64, raw: u8, expires_at: i64) -> TranslateProvider {
    let provider = TranslateProvider::from_u8(raw);
    if provider == TranslateProvider::None || expires_at <= 0 || now >= expires_at {
        return TranslateProvider::None;
    }
    provider
}

fn get_preferred_provider() -> TranslateProvider {
    let now = chrono::Utc::now().timestamp();
    let raw = PREFERRED_PROVIDER.load(std::sync::atomic::Ordering::Relaxed);
    let expires_at = PREFERRED_PROVIDER_EXPIRES_AT.load(std::sync::atomic::Ordering::Relaxed);
    let provider = resolve_preferred_provider_at(now, raw, expires_at);
    if let Some(cd) = provider.cooldown_atomic() {
        if !is_provider_ready(cd) {
            return TranslateProvider::None;
        }
    }
    provider
}

fn set_preferred_provider(provider: TranslateProvider) {
    if provider == TranslateProvider::None {
        PREFERRED_PROVIDER.store(0, std::sync::atomic::Ordering::Relaxed);
        PREFERRED_PROVIDER_EXPIRES_AT.store(0, std::sync::atomic::Ordering::Relaxed);
        return;
    }
    let expires_at = chrono::Utc::now().timestamp() + TRANSLATE_PREFERRED_TTL_SECS;
    PREFERRED_PROVIDER_EXPIRES_AT.store(expires_at, std::sync::atomic::Ordering::Relaxed);
    PREFERRED_PROVIDER.store(provider as u8, std::sync::atomic::Ordering::Relaxed);
}

fn clear_preferred_provider_if(provider: TranslateProvider) {
    if provider == TranslateProvider::None {
        return;
    }
    if PREFERRED_PROVIDER
        .compare_exchange(
            provider as u8,
            TranslateProvider::None as u8,
            std::sync::atomic::Ordering::Relaxed,
            std::sync::atomic::Ordering::Relaxed,
        )
        .is_ok()
    {
        PREFERRED_PROVIDER_EXPIRES_AT.store(0, std::sync::atomic::Ordering::Relaxed);
    }
}

fn map_bing_target_lang(target_lang: &str) -> String {
    let trimmed = target_lang.trim();
    let lower = trimmed.to_ascii_lowercase();
    match lower.as_str() {
        "zh-tw" | "zh-hk" | "zh-hant" => "zh-Hant".to_string(),
        _ if lower.starts_with("zh") => "zh-Hans".to_string(),
        _ if trimmed.is_empty() => "zh-Hans".to_string(),
        _ => trimmed.to_string(),
    }
}

/// 从必应翻译页面 HTML 中提取 IG、IID 与 params_AbusePreventionHelper 鉴权参数
fn parse_bing_translator_html(html: &str) -> Result<(String, String, String, String, i64), String> {
    // 1. 提取独立的 IG:"..."（避开 BIG:"..." 等误匹配）
    let ig = {
        let marker = "IG:\"";
        let mut found = None;
        let mut search_from = 0usize;
        while let Some(rel) = html[search_from..].find(marker) {
            let abs = search_from + rel;
            let boundary_ok = abs == 0
                || !html[..abs]
                    .chars()
                    .next_back()
                    .map(|c| c.is_ascii_alphanumeric() || c == '_')
                    .unwrap_or(false);
            let value_start = abs + marker.len();
            if boundary_ok {
                if let Some(end) = html[value_start..].find('"') {
                    let val = html[value_start..value_start + end].trim();
                    if val.len() >= 16
                        && val.len() <= 64
                        && val.chars().all(|c| c.is_ascii_hexdigit())
                    {
                        found = Some(val.to_string());
                        break;
                    }
                }
            }
            search_from = value_start;
        }
        found.ok_or_else(|| "Bing HTML missing valid IG".to_string())?
    };

    // 2. 提取 IID（优先匹配 rich_tta 容器，其次回退页面内首个 translator.*）
    let extract_translator_iid = |slice: &str| -> Option<String> {
        let mut cursor = slice;
        while let Some(pos) = cursor.find("data-iid=\"") {
            let after = &cursor[pos + "data-iid=\"".len()..];
            if let Some(end) = after.find('"') {
                let candidate = &after[..end];
                if candidate.starts_with("translator.")
                    && candidate.len() <= 32
                    && candidate
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
                {
                    return Some(candidate.to_string());
                }
                cursor = &after[end + 1..];
            } else {
                break;
            }
        }
        None
    };

    let iid = html
        .find("id=\"rich_tta\"")
        .and_then(|pos| {
            let start = pos.saturating_sub(240);
            let mut safe_start = start;
            while safe_start < pos && !html.is_char_boundary(safe_start) {
                safe_start += 1;
            }
            let mut safe_end = (pos + 240).min(html.len());
            while safe_end < html.len() && !html.is_char_boundary(safe_end) {
                safe_end += 1;
            }
            extract_translator_iid(&html[safe_start..safe_end])
        })
        .or_else(|| extract_translator_iid(html))
        .unwrap_or_else(|| "translator.5028".to_string());

    // 3. 精确匹配赋值语句 params_AbusePreventionHelper = [key,"token",ttl]
    let mut abuse_parsed: Option<(String, String, i64)> = None;
    let mut search_from = 0usize;
    let needle = "params_AbusePreventionHelper";
    while let Some(rel) = html[search_from..].find(needle) {
        let after_pos = search_from + rel + needle.len();
        let rest = html[after_pos..].trim_start();
        if let Some(after_eq) = rest.strip_prefix('=') {
            let after_eq = after_eq.trim_start();
            if let Some(after_lb) = after_eq.strip_prefix('[') {
                if let Some(rb) = after_lb.find(']') {
                    let inner = &after_lb[..rb];
                    let parts: Vec<&str> = inner.split(',').map(|s| s.trim()).collect();
                    if parts.len() >= 2 {
                        let key = parts[0].trim_matches('"').trim();
                        let token = parts[1].trim_matches('"').trim();
                        let ttl_ms = parts
                            .get(2)
                            .and_then(|s| s.parse::<i64>().ok())
                            .unwrap_or(3_600_000);
                        if !key.is_empty()
                            && key.chars().all(|c| c.is_ascii_digit())
                            && !token.is_empty()
                            && token.len() <= 256
                        {
                            abuse_parsed = Some((key.to_string(), token.to_string(), ttl_ms));
                            break;
                        }
                    }
                }
            }
        }
        search_from = after_pos;
    }

    let (key, token, ttl_ms) =
        abuse_parsed.ok_or_else(|| "Bing HTML missing params_AbusePreventionHelper".to_string())?;

    Ok((ig, iid, key, token, ttl_ms))
}

/// 将单批文本再按必应单次请求字符上限拆分，避免超过 1000 字符被截断或报错
fn pack_bing_subbatches(texts: &[String], max_chars: usize) -> Vec<Vec<usize>> {
    let mut subbatches: Vec<Vec<usize>> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    let mut current_chars: usize = 0;

    for (idx, text) in texts.iter().enumerate() {
        let len = text.chars().count();
        let extra = if current.is_empty() { len } else { len + 1 };
        if !current.is_empty() && current_chars + extra > max_chars {
            subbatches.push(current);
            current = Vec::new();
            current_chars = 0;
        }
        current_chars += if current.is_empty() { len } else { len + 1 };
        current.push(idx);
    }

    if !current.is_empty() {
        subbatches.push(current);
    }
    subbatches
}

#[derive(Debug)]
enum BingCallError {
    Cancelled,
    RateLimited(String),
    Unauthorized(String),
    Other(String),
}

impl BingCallError {
    fn into_message(self) -> String {
        match self {
            Self::Cancelled => TRANSLATE_CANCELLED_ERR.to_string(),
            Self::RateLimited(m) | Self::Unauthorized(m) | Self::Other(m) => m,
        }
    }
}

async fn fetch_bing_auth_session(
    client: &reqwest::Client,
    timeout_ms: u64,
) -> Result<BingAuthSession, String> {
    let res = client
        .get("https://cn.bing.com/translator")
        .timeout(std::time::Duration::from_millis(timeout_ms))
        .header("User-Agent", TRANSLATE_UA)
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
        .send()
        .await
        .map_err(|e| format!("Bing page network error: {}", e))?;

    let status = res.status();
    let final_url = res.url().clone();
    let base_url = match final_url.host_str() {
        Some(host) => format!("{}://{}", final_url.scheme(), host),
        None => "https://cn.bing.com".to_string(),
    };
    let referer_url = final_url.as_str().to_string();

    let cookie_header = res
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(|raw| raw.split(';').next())
        .map(|kv| kv.trim())
        .filter(|kv| !kv.is_empty() && kv.contains('='))
        .collect::<Vec<_>>()
        .join("; ");

    let html = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Bing page HTTP {}", status));
    }

    let (ig, iid, key, token, ttl_ms) = parse_bing_translator_html(&html)?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    let safe_ttl_ms = (ttl_ms.min(3_600_000) - 60_000).max(120_000);

    Ok(BingAuthSession {
        base_url,
        referer_url,
        ig,
        iid,
        key,
        token,
        cookie_header,
        expires_at_ms: now_ms + safe_ttl_ms,
        sfx: 1,
    })
}

async fn get_or_refresh_bing_session(
    use_proxy: bool,
    client: &reqwest::Client,
    force_refresh: bool,
    cancel: &TranslationCancelToken,
) -> Result<BingAuthSession, BingCallError> {
    let cache = bing_session_cache(use_proxy);
    let mut guard = run_cancellable(cancel, async { Ok(cache.lock().await) })
        .await
        .map_err(|_| BingCallError::Cancelled)?;

    let now_ms = chrono::Utc::now().timestamp_millis();
    if !force_refresh {
        if let Some(session) = guard.as_mut() {
            if now_ms < session.expires_at_ms {
                session.sfx = session.sfx.saturating_add(1);
                return Ok(session.clone());
            }
        }
    }

    let fresh = run_cancellable(cancel, fetch_bing_auth_session(client, 4500))
        .await
        .map_err(|e| {
            if e == TRANSLATE_CANCELLED_ERR {
                BingCallError::Cancelled
            } else {
                BingCallError::Other(e)
            }
        })?;
    *guard = Some(fresh.clone());
    Ok(fresh)
}

async fn clear_bing_session_cache(use_proxy: bool) {
    let mut guard = bing_session_cache(use_proxy).lock().await;
    *guard = None;
}

async fn call_bing_ttranslatev3(
    client: &reqwest::Client,
    session: &BingAuthSession,
    text: &str,
    to_lang: &str,
    timeout_ms: u64,
) -> Result<String, BingCallError> {
    use serde_json::Value;

    let url = format!(
        "{}/ttranslatev3?isVertical=1&&IG={}&IID={}&SFX={}",
        session.base_url,
        urlencoding::encode(&session.ig),
        urlencoding::encode(&session.iid),
        session.sfx
    );
    let body = format!(
        "fromLang=auto-detect&to={}&text={}&tryFetchingGenderDebiasedTranslations=true&token={}&key={}",
        urlencoding::encode(to_lang),
        urlencoding::encode(text),
        urlencoding::encode(&session.token),
        urlencoding::encode(&session.key)
    );

    let mut req = client
        .post(&url)
        .timeout(std::time::Duration::from_millis(timeout_ms))
        .header("User-Agent", TRANSLATE_UA)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Referer", &session.referer_url)
        .header("Origin", &session.base_url)
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");
    if !session.cookie_header.is_empty() {
        req = req.header("Cookie", &session.cookie_header);
    }

    let res = req
        .body(body)
        .send()
        .await
        .map_err(|e| BingCallError::Other(format!("Bing translate network error: {}", e)))?;

    let status = res.status();
    let text_response = res.text().await.unwrap_or_default();

    if status.as_u16() == 429 || (status.as_u16() == 401 && text_response.contains("ShowCaptcha")) {
        return Err(BingCallError::RateLimited(format!(
            "Bing HTTP {} rate-limited: {}",
            status, text_response
        )));
    }
    if status.as_u16() == 401 {
        return Err(BingCallError::Unauthorized(format!(
            "Bing HTTP 401: {}",
            text_response
        )));
    }
    if !status.is_success() {
        return Err(BingCallError::Other(format!(
            "Bing HTTP {}: {}",
            status, text_response
        )));
    }

    let json: Value = serde_json::from_str(&text_response)
        .map_err(|e| BingCallError::Other(format!("Bing JSON parse error: {}", e)))?;

    if let Some(translated) = json
        .as_array()
        .and_then(|a| a.first())
        .and_then(|item| item.get("translations"))
        .and_then(|t| t.as_array())
        .and_then(|arr| arr.first())
        .and_then(|tr| tr.get("text"))
        .and_then(|v| v.as_str())
    {
        if !translated.trim().is_empty() {
            return Ok(translated.to_string());
        }
    }

    Err(BingCallError::Other(format!(
        "Bing invalid response: {}",
        text_response
    )))
}

async fn call_bing_with_token_retry(
    use_proxy: bool,
    client: &reqwest::Client,
    text: &str,
    to_lang: &str,
    cancel: &TranslationCancelToken,
) -> Result<String, BingCallError> {
    let session = get_or_refresh_bing_session(use_proxy, client, false, cancel).await?;
    let first = run_cancellable(cancel, async {
        call_bing_ttranslatev3(client, &session, text, to_lang, 5000)
            .await
            .map_err(|e| match e {
                BingCallError::Cancelled => TRANSLATE_CANCELLED_ERR.to_string(),
                BingCallError::RateLimited(m) => format!("__RATELIMIT__:{}", m),
                BingCallError::Unauthorized(m) => format!("__UNAUTH__:{}", m),
                BingCallError::Other(m) => m,
            })
    })
    .await;

    match first {
        Ok(out) => Ok(out),
        Err(e) if e == TRANSLATE_CANCELLED_ERR => Err(BingCallError::Cancelled),
        Err(e) if e.starts_with("__RATELIMIT__:") => {
            clear_bing_session_cache(use_proxy).await;
            Err(BingCallError::RateLimited(
                e.trim_start_matches("__RATELIMIT__:").to_string(),
            ))
        }
        Err(e) if e.starts_with("__UNAUTH__:") => {
            // 仅在非风控 401（令牌自然失效）时静默刷新一次令牌重试
            let fresh = get_or_refresh_bing_session(use_proxy, client, true, cancel).await?;
            match run_cancellable(cancel, async {
                call_bing_ttranslatev3(client, &fresh, text, to_lang, 5000)
                    .await
                    .map_err(|err| match err {
                        BingCallError::Cancelled => TRANSLATE_CANCELLED_ERR.to_string(),
                        BingCallError::RateLimited(m) => format!("__RATELIMIT__:{}", m),
                        BingCallError::Unauthorized(m) => format!("__UNAUTH__:{}", m),
                        BingCallError::Other(m) => m,
                    })
            })
            .await
            {
                Ok(out) => Ok(out),
                Err(err) if err == TRANSLATE_CANCELLED_ERR => Err(BingCallError::Cancelled),
                Err(err) if err.starts_with("__RATELIMIT__:") => {
                    clear_bing_session_cache(use_proxy).await;
                    Err(BingCallError::RateLimited(
                        err.trim_start_matches("__RATELIMIT__:").to_string(),
                    ))
                }
                Err(err) => {
                    clear_bing_session_cache(use_proxy).await;
                    Err(BingCallError::Other(err))
                }
            }
        }
        Err(e) => Err(BingCallError::Other(e)),
    }
}

/// 必应多行保真翻译：若多行拼接后译文行数不一致，自动二分拆解确保 Markdown 逐行一一对应
fn translate_bing_slice_aligned<'a>(
    use_proxy: bool,
    client: &'a reqwest::Client,
    texts: &'a [String],
    to_lang: &'a str,
    cancel: &'a TranslationCancelToken,
    depth: u8,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<String>, BingCallError>> + Send + 'a>> {
    Box::pin(async move {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let cleaned: Vec<String> = texts
            .iter()
            .map(|s| s.replace('\r', " ").replace('\n', " "))
            .collect();
        let joined = cleaned.join("\n");
        let translated = call_bing_with_token_retry(use_proxy, client, &joined, to_lang, cancel).await?;

        if texts.len() == 1 {
            let single = translated
                .replace("\r\n", "\n")
                .lines()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            return Ok(vec![if single.is_empty() { translated } else { single }]);
        }

        let normalized = translated.replace("\r\n", "\n");
        let lines: Vec<String> = normalized.split('\n').map(|s| s.to_string()).collect();
        if lines.len() == texts.len() {
            return Ok(lines);
        }

        // 行数错位时二分重试（限制最大递归深度避免长文档放大请求次数）
        if depth < 3 {
            let mid = texts.len() / 2;
            let mut left = translate_bing_slice_aligned(
                use_proxy,
                client,
                &texts[..mid],
                to_lang,
                cancel,
                depth + 1,
            )
            .await?;
            let right = translate_bing_slice_aligned(
                use_proxy,
                client,
                &texts[mid..],
                to_lang,
                cancel,
                depth + 1,
            )
            .await?;
            left.extend(right);
            return Ok(left);
        }

        Err(BingCallError::Other(format!(
            "Bing line alignment mismatch: expected {}, got {}",
            texts.len(),
            lines.len()
        )))
    })
}

/// 通道 A：微软必应翻译（国内免代理直连主力源，自动按 900 字切分子批并校验行数对齐）
async fn translate_batch_bing(
    use_proxy: bool,
    texts: &[String],
    target_lang: &str,
    cancel: &TranslationCancelToken,
) -> Result<Vec<String>, BingCallError> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let client = if use_proxy {
        translate_proxy_client()
    } else {
        translate_direct_client()
    };
    let to_lang = map_bing_target_lang(target_lang);
    let subbatches = pack_bing_subbatches(texts, TRANSLATE_BING_SUBBATCH_CHARS);
    let mut results = vec![String::new(); texts.len()];

    for sub in subbatches {
        if cancel.is_cancelled() {
            return Err(BingCallError::Cancelled);
        }
        let slice: Vec<String> = sub.iter().map(|&idx| texts[idx].clone()).collect();
        let translated = translate_bing_slice_aligned(use_proxy, client, &slice, &to_lang, cancel, 0).await?;
        for (idx, out) in sub.into_iter().zip(translated.into_iter()) {
            results[idx] = out;
        }
    }

    Ok(results)
}

async fn run_cancellable<T, F>(
    cancel: &TranslationCancelToken,
    fut: F,
) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    if cancel.is_cancelled() {
        return Err(TRANSLATE_CANCELLED_ERR.to_string());
    }
    tokio::select! {
        biased;
        _ = cancel.wait_cancelled() => Err(TRANSLATE_CANCELLED_ERR.to_string()),
        res = fut => res,
    }
}

fn unescape_html(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// 判断该行是否为纯 Markdown 结构行（无需翻译，保持原样以保护文档骨架）
fn is_markdown_preserved_line(trimmed: &str) -> bool {
    if trimmed.is_empty() {
        return true;
    }
    // 水平分割线：--- / *** / ___
    if trimmed.len() >= 3 {
        let non_ws: Vec<char> = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
        if non_ws.len() >= 3
            && (non_ws.iter().all(|&c| c == '-')
                || non_ws.iter().all(|&c| c == '*')
                || non_ws.iter().all(|&c| c == '_'))
        {
            return true;
        }
    }
    // Markdown 表格对齐分隔行：| --- | :---: | ---: |
    if trimmed.contains('-')
        && trimmed.contains('|')
        && trimmed
            .chars()
            .all(|c| c == '|' || c == '-' || c == ':' || c.is_whitespace())
    {
        return true;
    }
    // 纯 HTML 注释行
    if trimmed.starts_with("<!--") && trimmed.ends_with("-->") {
        return true;
    }
    // 独立纯 URL 行
    if (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
        && !trimmed.chars().any(|c| c.is_whitespace())
    {
        return true;
    }
    false
}

/// 查找匹配的闭合 `)` 索引（支持嵌套括号并跳过 `\)` 转义）
fn find_matching_paren(bytes: &[u8], open_paren_idx: usize) -> Option<usize> {
    if open_paren_idx >= bytes.len() || bytes[open_paren_idx] != b'(' {
        return None;
    }
    let mut depth = 1usize;
    let mut k = open_paren_idx + 1;
    while k < bytes.len() {
        if bytes[k] == b'\\' && k + 1 < bytes.len() && bytes[k + 1] < 0x80 {
            k += 2;
            continue;
        }
        if bytes[k] == b'(' {
            depth += 1;
        } else if bytes[k] == b')' {
            depth -= 1;
            if depth == 0 {
                return Some(k);
            }
        }
        k += 1;
    }
    None
}

/// 按 CommonMark 等长反引号规则查找行内代码跨度闭合位置，返回 (起始反引号数, 闭合后字节偏移)
fn find_closing_backticks(bytes: &[u8], open_idx: usize) -> Option<(usize, usize)> {
    if open_idx >= bytes.len() || bytes[open_idx] != b'`' {
        return None;
    }
    let mut tick_len = 0usize;
    while open_idx + tick_len < bytes.len() && bytes[open_idx + tick_len] == b'`' {
        tick_len += 1;
    }
    let mut k = open_idx + tick_len;
    while k < bytes.len() {
        if bytes[k] == b'`' {
            let mut run = 0usize;
            while k + run < bytes.len() && bytes[k + run] == b'`' {
                run += 1;
            }
            if run == tick_len {
                return Some((tick_len, k + run));
            }
            k += run;
        } else {
            k += 1;
        }
    }
    None
}

/// 翻译前屏蔽行内代码、链接地址、原生 HTML 标签及裸 URL，防止翻译器篡改反引号或标签引发渲染错乱
fn mask_markdown_inline_tokens(line: &str) -> (String, Vec<String>) {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut placeholders: Vec<String> = Vec::new();
    let mut i = 0usize;

    let push_token = |raw: &str, placeholders: &mut Vec<String>, out: &mut String| {
        let idx = placeholders.len();
        placeholders.push(raw.to_string());
        out.push_str("XSHC");
        out.push_str(&idx.to_string());
        out.push('X');
    };

    while i < bytes.len() {
        // 1. 纯行内代码链接 [`...`](...) 作为原子整体屏蔽，防止路径和链接文本被拆坏
        if bytes[i] == b'[' && i + 1 < bytes.len() && bytes[i + 1] == b'`' {
            if let Some((_, tick_end)) = find_closing_backticks(bytes, i + 1) {
                if tick_end + 1 < bytes.len() && bytes[tick_end] == b']' && bytes[tick_end + 1] == b'(' {
                    if let Some(close_paren) = find_matching_paren(bytes, tick_end + 1) {
                        push_token(&line[i..=close_paren], &mut placeholders, &mut out);
                        i = close_paren + 1;
                        continue;
                    }
                }
            }
        }

        // 2. 行内代码跨度 `...` / ``...``
        if bytes[i] == b'`' {
            if let Some((_, tick_end)) = find_closing_backticks(bytes, i) {
                push_token(&line[i..tick_end], &mut placeholders, &mut out);
                i = tick_end;
                continue;
            }
            // 未闭合的孤立反引号原样保留
            let mut run = 0usize;
            while i + run < bytes.len() && bytes[i + run] == b'`' {
                run += 1;
            }
            out.push_str(&line[i..i + run]);
            i += run;
            continue;
        }

        // 3. Markdown 链接/图片目标地址 ](...)：保留链接文字可翻译，仅保护括号内目标地址
        if bytes[i] == b']' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            if let Some(close_paren) = find_matching_paren(bytes, i + 1) {
                let target = &line[i + 2..close_paren];
                out.push_str("](");
                if !target.is_empty() {
                    push_token(target, &mut placeholders, &mut out);
                }
                out.push(')');
                i = close_paren + 1;
                continue;
            }
        }

        // 4. 行内原生 HTML 注释 <!-- ... --> 与良构标签 </?[A-Za-z][^<\n]{0,220}>
        if bytes[i] == b'<' {
            if line[i..].starts_with("<!--") {
                if let Some(close_rel) = line[i + 4..].find("-->") {
                    let end = i + 4 + close_rel + 3;
                    push_token(&line[i..end], &mut placeholders, &mut out);
                    i = end;
                    continue;
                }
            } else {
                let mut j = i + 1;
                if j < bytes.len() && bytes[j] == b'/' {
                    j += 1;
                }
                if j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                    let mut tag_name_end = j + 1;
                    while tag_name_end < bytes.len()
                        && (bytes[tag_name_end].is_ascii_alphanumeric()
                            || bytes[tag_name_end] == b'-'
                            || bytes[tag_name_end] == b':')
                    {
                        tag_name_end += 1;
                    }
                    let boundary_valid = tag_name_end < bytes.len()
                        && matches!(bytes[tag_name_end], b'>' | b'/' | b' ' | b'\t');
                    if boundary_valid {
                        let scan_limit = (i + 224).min(bytes.len());
                        let mut k = tag_name_end;
                        let mut gt_pos = None;
                        while k < scan_limit {
                            if bytes[k] == b'<' || bytes[k] == b'\n' {
                                break;
                            }
                            if bytes[k] == b'>' {
                                gt_pos = Some(k);
                                break;
                            }
                            k += 1;
                        }
                        if let Some(gt) = gt_pos {
                            push_token(&line[i..=gt], &mut placeholders, &mut out);
                            i = gt + 1;
                            continue;
                        }
                    }
                }
            }
        }

        // 5. 裸 URL (http:// 或 https://)
        if (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
            && (line[i..].starts_with("http://") || line[i..].starts_with("https://"))
        {
            let mut url_end = i;
            while url_end < bytes.len() {
                let b = bytes[url_end];
                if b >= 0x80
                    || b.is_ascii_whitespace()
                    || matches!(
                        b,
                        b'<' | b'>' | b'"' | b'\'' | b'(' | b')' | b'[' | b']' | b'{' | b'}'
                    )
                {
                    break;
                }
                url_end += 1;
            }
            while url_end > i + 8
                && matches!(
                    bytes[url_end - 1],
                    b'.' | b',' | b';' | b':' | b'!' | b'?'
                )
            {
                url_end -= 1;
            }
            if url_end > i + 8 {
                push_token(&line[i..url_end], &mut placeholders, &mut out);
                i = url_end;
                continue;
            }
        }

        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, placeholders)
}

/// 判断经过行内占位符屏蔽后，该行是否仍存在可翻译的自然语言字母/汉字
fn has_translatable_content_after_mask(masked: &str) -> bool {
    let bytes = masked.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if i + 6 <= bytes.len()
            && &bytes[i..i + 4] == b"XSHC"
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
        {
            let mut k = i + 4;
            let num_start = k;
            while k < bytes.len() && bytes[k].is_ascii_digit() {
                k += 1;
            }
            if k > num_start
                && k < bytes.len()
                && bytes[k] == b'X'
                && (k + 1 == bytes.len() || !bytes[k + 1].is_ascii_alphanumeric())
            {
                i = k + 1;
                continue;
            }
        }

        let ch = masked[i..].chars().next().unwrap();
        if ch.is_alphabetic() {
            return true;
        }
        i += ch.len_utf8();
    }
    false
}

/// 单次线性扫描还原 XSHC{idx}X 占位符（兼容大小写与偶发插空格，杜绝多位数索引互串与二次替换）
fn restore_markdown_inline_tokens(text: &str, placeholders: &[String]) -> String {
    if placeholders.is_empty() || text.is_empty() {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len() + 32);
    let mut i = 0usize;

    while i < bytes.len() {
        if i + 6 <= bytes.len()
            && bytes[i..i + 4].eq_ignore_ascii_case(b"XSHC")
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
        {
            let mut k = i + 4;
            if k < bytes.len() && bytes[k] == b' ' {
                k += 1;
            }
            let num_start = k;
            while k < bytes.len() && bytes[k].is_ascii_digit() {
                k += 1;
            }
            let num_end = k;
            if num_end > num_start {
                if k < bytes.len() && bytes[k] == b' ' {
                    k += 1;
                }
                if k < bytes.len()
                    && matches!(bytes[k], b'X' | b'x')
                    && (k + 1 == bytes.len() || !bytes[k + 1].is_ascii_alphanumeric())
                {
                    if let Ok(idx) = text[num_start..num_end].parse::<usize>() {
                        if let Some(original) = placeholders.get(idx) {
                            out.push_str(original);
                            i = k + 1;
                            continue;
                        }
                    }
                }
            }
        }

        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// 按 Unicode 字符数将超长单行安全拆分为多个子段，避免破坏 UTF-8 边界、英文单词或占位符
fn split_long_line_chars(line: &str, max_chars: usize) -> Vec<String> {
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= max_chars {
        return vec![line.to_string()];
    }

    let mut parts = Vec::new();
    let mut start = 0;
    let soft_min = (max_chars * 2) / 3;

    while start < chars.len() {
        let remaining = chars.len() - start;
        if remaining <= max_chars {
            let tail: String = chars[start..].iter().collect();
            if !tail.is_empty() {
                parts.push(tail);
            }
            break;
        }

        let hard_end = start + max_chars;
        let search_from = start + soft_min;
        let mut split_pos = None;

        // 优先在句末标点切分，其次在逗号或空白处切分
        for idx in (search_from..hard_end).rev() {
            let c = chars[idx];
            if matches!(c, '。' | '！' | '？' | '.' | '!' | '?' | '；' | ';') {
                split_pos = Some(idx + 1);
                break;
            }
        }
        if split_pos.is_none() {
            for idx in (search_from..hard_end).rev() {
                let c = chars[idx];
                if matches!(c, '，' | ',' | ' ' | '\t') {
                    split_pos = Some(idx + 1);
                    break;
                }
            }
        }

        let mut end = split_pos.unwrap_or(hard_end);
        // 避免在超长英文词或 XSHC{n}X 占位符正中间截断
        if end < chars.len()
            && chars[end - 1].is_ascii_alphanumeric()
            && chars[end].is_ascii_alphanumeric()
        {
            let mut safe_end = end;
            while safe_end > start && chars[safe_end - 1].is_ascii_alphanumeric() {
                safe_end -= 1;
            }
            if safe_end > start {
                end = safe_end;
            }
        }
        let seg: String = chars[start..end].iter().collect();
        if !seg.is_empty() {
            parts.push(seg);
        }
        start = end;
    }

    parts
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TranslateUnit {
    line_idx: usize,
    text: String,
}

/// 将 Markdown 文档拆解为“原始行骨架 + 待翻译单元列表 + 每行占位符表”（保留代码块、空行、表格分隔行、行内代码与链接）
fn split_markdown_for_translation(
    text: &str,
) -> (
    Vec<String>,
    Vec<TranslateUnit>,
    std::collections::HashMap<usize, Vec<String>>,
) {
    let normalized = text.replace("\r\n", "\n");
    let raw_lines: Vec<String> = normalized.split('\n').map(|s| s.to_string()).collect();
    let mut units: Vec<TranslateUnit> = Vec::new();
    let mut line_placeholders: std::collections::HashMap<usize, Vec<String>> =
        std::collections::HashMap::new();
    let mut fence_marker: Option<char> = None;

    for (line_idx, line) in raw_lines.iter().enumerate() {
        let trimmed = line.trim();

        // 识别围栏代码块边界（``` 或 ~~~）
        if let Some(marker) = fence_marker {
            if (marker == '`' && trimmed.starts_with("```"))
                || (marker == '~' && trimmed.starts_with("~~~"))
            {
                fence_marker = None;
            }
            continue;
        } else if trimmed.starts_with("```") {
            fence_marker = Some('`');
            continue;
        } else if trimmed.starts_with("~~~") {
            fence_marker = Some('~');
            continue;
        }

        if is_markdown_preserved_line(trimmed) {
            continue;
        }

        let (masked, placeholders) = mask_markdown_inline_tokens(line);
        if !has_translatable_content_after_mask(&masked) {
            continue;
        }
        if !placeholders.is_empty() {
            line_placeholders.insert(line_idx, placeholders);
        }

        for part in split_long_line_chars(&masked, TRANSLATE_MAX_UNIT_CHARS) {
            if !part.trim().is_empty() {
                units.push(TranslateUnit {
                    line_idx,
                    text: part,
                });
            }
        }
    }

    (raw_lines, units, line_placeholders)
}

/// 将待翻译单元按条目数与字符数上限打包为批次索引，降低 HTTP 请求次数
fn pack_translation_batches(units: &[TranslateUnit]) -> Vec<Vec<usize>> {
    let mut batches: Vec<Vec<usize>> = Vec::new();
    let mut current_batch: Vec<usize> = Vec::new();
    let mut current_chars: usize = 0;

    for (idx, unit) in units.iter().enumerate() {
        let len = unit.text.chars().count();
        if !current_batch.is_empty()
            && (current_batch.len() >= TRANSLATE_MAX_BATCH_ITEMS
                || current_chars + len > TRANSLATE_MAX_BATCH_CHARS)
        {
            batches.push(current_batch);
            current_batch = Vec::new();
            current_chars = 0;
        }
        current_batch.push(idx);
        current_chars += len;
    }

    if !current_batch.is_empty() {
        batches.push(current_batch);
    }

    batches
}

/// 将翻译后的单元无缝重组回原始 Markdown 行结构（同步还原行内占位符并保持换行一致）
fn reassemble_markdown_lines(
    raw_lines: &[String],
    units: &[TranslateUnit],
    translated_units: &[Option<String>],
    line_placeholders: &std::collections::HashMap<usize, Vec<String>>,
) -> String {
    let mut by_line: std::collections::HashMap<usize, Vec<String>> = std::collections::HashMap::new();
    for (idx, unit) in units.iter().enumerate() {
        let text = translated_units
            .get(idx)
            .and_then(|o| o.as_ref())
            .cloned()
            .unwrap_or_else(|| unit.text.clone());
        by_line.entry(unit.line_idx).or_default().push(text);
    }

    let mut out_lines: Vec<String> = Vec::with_capacity(raw_lines.len());
    for (line_idx, raw_line) in raw_lines.iter().enumerate() {
        if let Some(parts) = by_line.get(&line_idx) {
            let mut merged = String::new();
            for part in parts {
                if !merged.is_empty() {
                    let prev_ascii_alnum = merged
                        .chars()
                        .last()
                        .map(|c| c.is_ascii_alphanumeric())
                        .unwrap_or(false);
                    let next_ascii_alnum = part
                        .chars()
                        .next()
                        .map(|c| c.is_ascii_alphanumeric())
                        .unwrap_or(false);
                    if prev_ascii_alnum && next_ascii_alnum {
                        merged.push(' ');
                    }
                }
                merged.push_str(part);
            }
            let restored = if let Some(placeholders) = line_placeholders.get(&line_idx) {
                restore_markdown_inline_tokens(&merged, placeholders)
            } else {
                merged
            };
            out_lines.push(restored);
        } else {
            out_lines.push(raw_line.clone());
        }
    }

    out_lines.join("\n")
}

/// 通道 1：Google translate_a/t 原生多条数组批量接口（一次请求返回与输入一一对应的数组，保真度最高）
async fn translate_batch_google_t(
    client: &reqwest::Client,
    texts: &[String],
    target_lang: &str,
    timeout_ms: u64,
) -> Result<Vec<String>, String> {
    use serde_json::Value;

    let url = format!(
        "https://translate.googleapis.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl={}",
        urlencoding::encode(target_lang)
    );
    let body = texts
        .iter()
        .map(|t| format!("q={}", urlencoding::encode(t)))
        .collect::<Vec<_>>()
        .join("&");

    let res = client
        .post(&url)
        .timeout(std::time::Duration::from_millis(timeout_ms))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header(
            "User-Agent",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        )
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Google batch network error: {}", e))?;

    let status = res.status();
    let text_response = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Google batch HTTP {}: {}", status, text_response));
    }

    let json: Value = serde_json::from_str(&text_response)
        .map_err(|e| format!("Google batch JSON parse error: {}", e))?;

    // 兼容三种返回结构：[["译文","src"], ...] | ["译文1", "译文2"] | "单条译文"
    let mut results = Vec::with_capacity(texts.len());
    if let Some(arr) = json.as_array() {
        // 特殊情况：单条输入有时返回 ["译文", "src"] 扁平二元组
        if texts.len() == 1
            && arr.len() == 2
            && arr[0].is_string()
            && arr[1].is_string()
        {
            results.push(arr[0].as_str().unwrap_or_default().to_string());
        } else if arr.len() == texts.len() {
            for item in arr {
                if let Some(pair) = item.as_array() {
                    if let Some(s) = pair.first().and_then(|v| v.as_str()) {
                        results.push(s.to_string());
                    } else {
                        return Err("Google batch array element missing string".to_string());
                    }
                } else if let Some(s) = item.as_str() {
                    results.push(s.to_string());
                } else {
                    return Err("Google batch unexpected element type".to_string());
                }
            }
        } else {
            return Err(format!(
                "Google batch count mismatch: expected {}, got {}",
                texts.len(),
                arr.len()
            ));
        }
    } else if texts.len() == 1 {
        if let Some(s) = json.as_str() {
            results.push(s.to_string());
        } else {
            return Err("Google batch unexpected single JSON".to_string());
        }
    } else {
        return Err("Google batch response is not array".to_string());
    }

    if results.len() == texts.len() && results.iter().any(|s| !s.trim().is_empty()) {
        Ok(results)
    } else {
        Err("Google batch empty translation".to_string())
    }
}

/// 通道 2：腾讯交互翻译原生 text_list 批量接口（国内无代理直连主力源）
async fn translate_batch_tencent(
    client: &reqwest::Client,
    texts: &[String],
    target_lang: &str,
) -> Result<Vec<String>, String> {
    use serde_json::Value;

    let tgt = if target_lang.starts_with("zh") {
        "zh"
    } else {
        target_lang
    };

    let payload = serde_json::json!({
        "header": {
            "fn": "auto_translation",
            "client_key": "browser-chrome-126.0.0-Mac_OS"
        },
        "type": "plain",
        "model_category": "normal",
        "source": {
            "lang": "auto",
            "text_list": texts
        },
        "target": {
            "lang": tgt
        }
    });

    let res = client
        .post("https://transmart.qq.com/api/imt")
        .timeout(std::time::Duration::from_millis(3500))
        .json(&payload)
        .header("User-Agent", TRANSLATE_UA)
        .send()
        .await
        .map_err(|e| format!("Tencent network error: {}", e))?;

    let status = res.status();
    let text_response = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Tencent HTTP {}: {}", status, text_response));
    }

    let json: Value = serde_json::from_str(&text_response)
        .map_err(|e| format!("Tencent JSON parse error: {}", e))?;

    if let Some(list) = json["auto_translation"].as_array() {
        if list.len() == texts.len() {
            let results: Vec<String> = list
                .iter()
                .map(|v| v.as_str().unwrap_or_default().to_string())
                .collect();
            if results.iter().any(|s| !s.trim().is_empty()) {
                return Ok(results);
            }
        }
    }

    Err(format!("Tencent invalid response: {}", text_response))
}

/// 单条 Google client=gtx 接口（供批量接口偶发限流时兜底）
async fn translate_single_google_gtx(
    client: &reqwest::Client,
    chunk: &str,
    target_lang: &str,
) -> Result<String, String> {
    use serde_json::Value;

    let url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl={}&dt=t",
        urlencoding::encode(target_lang)
    );
    let body = format!("q={}", urlencoding::encode(chunk));

    let res = client
        .post(&url)
        .timeout(std::time::Duration::from_millis(4000))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header(
            "User-Agent",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        )
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Google gtx network error: {}", e))?;

    let status = res.status();
    let text_response = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Google gtx HTTP {}: {}", status, text_response));
    }

    let json: Value = serde_json::from_str(&text_response)
        .map_err(|e| format!("Google gtx JSON parse error: {}", e))?;

    let mut translated = String::new();
    if let Some(sentences) = json.as_array().and_then(|a| a.first()).and_then(|v| v.as_array()) {
        for sentence in sentences {
            if let Some(part) = sentence.get(0).and_then(|v| v.as_str()) {
                translated.push_str(part);
            }
        }
    }

    if translated.is_empty() {
        Err("Empty translation from Google gtx".to_string())
    } else {
        Ok(translated)
    }
}

/// 单条 MyMemory 接口（跨网络免代理最终保底）
async fn translate_single_mymemory(
    client: &reqwest::Client,
    chunk: &str,
    target_lang: &str,
) -> Result<String, String> {
    use serde_json::Value;

    let lang_pair = if target_lang.starts_with("zh") {
        "autodetect|zh-CN".to_string()
    } else {
        format!("autodetect|{}", target_lang)
    };

    let body = format!("q={}&langpair={}", urlencoding::encode(chunk), lang_pair);
    let res = client
        .post("https://api.mymemory.translated.net/get")
        .timeout(std::time::Duration::from_millis(4000))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header(
            "User-Agent",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        )
        .body(body)
        .send()
        .await
        .map_err(|e| format!("MyMemory network error: {}", e))?;

    let status = res.status();
    let text_response = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("MyMemory HTTP {}: {}", status, text_response));
    }

    let json: Value = serde_json::from_str(&text_response)
        .map_err(|e| format!("MyMemory JSON parse error: {}", e))?;

    if let Some(translated_text) = json["responseData"]["translatedText"].as_str() {
        if !translated_text.is_empty()
            && !translated_text.starts_with("MYMEMORY WARNING:")
            && !translated_text.contains("QUERY LENGTH LIMIT")
        {
            return Ok(unescape_html(translated_text));
        }
    }

    Err(format!("MyMemory invalid response: {}", text_response))
}

/// 执行单个已锁定通道的批量翻译（网络/超时错误不原地重试，立即清锁冷却并切换）
async fn try_single_provider(
    provider: TranslateProvider,
    texts: &[String],
    target_lang: &str,
    cancel: &TranslationCancelToken,
) -> Result<Vec<String>, String> {
    let proxy_client = translate_proxy_client();
    let direct_client = translate_direct_client();

    match provider {
        TranslateProvider::None => Err("No preferred provider".to_string()),
        TranslateProvider::BingDirect => {
            match translate_batch_bing(false, texts, target_lang, cancel).await {
                Ok(res) => {
                    mark_provider_ok(&BING_DIRECT_COOLDOWN_UNTIL);
                    Ok(res)
                }
                Err(BingCallError::Cancelled) => Err(TRANSLATE_CANCELLED_ERR.to_string()),
                Err(BingCallError::RateLimited(err)) => {
                    eprintln!("[Translate] Bing(direct) rate-limited: {}", err);
                    clear_preferred_provider_if(TranslateProvider::BingDirect);
                    mark_provider_cooldown(
                        &BING_DIRECT_COOLDOWN_UNTIL,
                        TRANSLATE_BING_RATELIMIT_COOLDOWN_SECS,
                    );
                    Err(err)
                }
                Err(err) => {
                    let msg = err.into_message();
                    eprintln!("[Translate] Bing(direct) failed: {}", msg);
                    clear_preferred_provider_if(TranslateProvider::BingDirect);
                    mark_provider_cooldown(
                        &BING_DIRECT_COOLDOWN_UNTIL,
                        TRANSLATE_PROVIDER_COOLDOWN_SECS,
                    );
                    Err(msg)
                }
            }
        }
        TranslateProvider::BingProxy => {
            match translate_batch_bing(true, texts, target_lang, cancel).await {
                Ok(res) => {
                    mark_provider_ok(&BING_PROXY_COOLDOWN_UNTIL);
                    Ok(res)
                }
                Err(BingCallError::Cancelled) => Err(TRANSLATE_CANCELLED_ERR.to_string()),
                Err(BingCallError::RateLimited(err)) => {
                    eprintln!("[Translate] Bing(proxy) rate-limited: {}", err);
                    clear_preferred_provider_if(TranslateProvider::BingProxy);
                    mark_provider_cooldown(
                        &BING_PROXY_COOLDOWN_UNTIL,
                        TRANSLATE_BING_RATELIMIT_COOLDOWN_SECS,
                    );
                    Err(err)
                }
                Err(err) => {
                    let msg = err.into_message();
                    eprintln!("[Translate] Bing(proxy) failed: {}", msg);
                    clear_preferred_provider_if(TranslateProvider::BingProxy);
                    mark_provider_cooldown(
                        &BING_PROXY_COOLDOWN_UNTIL,
                        TRANSLATE_PROVIDER_COOLDOWN_SECS,
                    );
                    Err(msg)
                }
            }
        }
        TranslateProvider::GoogleProxy => {
            for attempt in 0..2 {
                match run_cancellable(
                    cancel,
                    translate_batch_google_t(proxy_client, texts, target_lang, 4500),
                )
                .await
                {
                    Ok(res) => {
                        mark_provider_ok(&GOOGLE_PROXY_COOLDOWN_UNTIL);
                        return Ok(res);
                    }
                    Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
                    Err(err) => {
                        // 仅对明确到达服务端后的瞬时 HTTP 5xx 做 1 次重试，超时/网络阻断绝不原地重试
                        if attempt == 0 && err.contains("HTTP 5") {
                            continue;
                        }
                        eprintln!("[Translate] Google(proxy) failed: {}", err);
                        clear_preferred_provider_if(TranslateProvider::GoogleProxy);
                        mark_provider_cooldown(
                            &GOOGLE_PROXY_COOLDOWN_UNTIL,
                            TRANSLATE_PROVIDER_COOLDOWN_SECS,
                        );
                        return Err(err);
                    }
                }
            }
            Err("Google(proxy) failed".to_string())
        }
        TranslateProvider::GoogleDirect => {
            for attempt in 0..2 {
                match run_cancellable(
                    cancel,
                    translate_batch_google_t(direct_client, texts, target_lang, 3500),
                )
                .await
                {
                    Ok(res) => {
                        mark_provider_ok(&GOOGLE_DIRECT_COOLDOWN_UNTIL);
                        return Ok(res);
                    }
                    Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
                    Err(err) => {
                        if attempt == 0 && err.contains("HTTP 5") {
                            continue;
                        }
                        eprintln!("[Translate] Google(direct) failed: {}", err);
                        clear_preferred_provider_if(TranslateProvider::GoogleDirect);
                        mark_provider_cooldown(
                            &GOOGLE_DIRECT_COOLDOWN_UNTIL,
                            TRANSLATE_PROVIDER_COOLDOWN_SECS,
                        );
                        return Err(err);
                    }
                }
            }
            Err("Google(direct) failed".to_string())
        }
    }
}

/// 尝试微软必应通道族（优先直连免代理以保持干净 IP，网络不通时再尝试代理）
async fn try_bing_family(
    texts: &[String],
    target_lang: &str,
    cancel: &TranslationCancelToken,
    force_allow: bool,
) -> Result<(TranslateProvider, Vec<String>), String> {
    let mut last_err = "Bing unavailable".to_string();

    if force_allow || is_provider_ready(&BING_DIRECT_COOLDOWN_UNTIL) {
        match translate_batch_bing(false, texts, target_lang, cancel).await {
            Ok(res) => {
                mark_provider_ok(&BING_DIRECT_COOLDOWN_UNTIL);
                return Ok((TranslateProvider::BingDirect, res));
            }
            Err(BingCallError::Cancelled) => return Err(TRANSLATE_CANCELLED_ERR.to_string()),
            Err(BingCallError::RateLimited(err)) => {
                eprintln!("[Translate] Bing(direct) rate-limited: {}", err);
                mark_provider_cooldown(
                    &BING_DIRECT_COOLDOWN_UNTIL,
                    TRANSLATE_BING_RATELIMIT_COOLDOWN_SECS,
                );
                // 触发风控限流时立即退出必应族，避免反复请求加剧封控
                return Err(err);
            }
            Err(err) => {
                let msg = err.into_message();
                eprintln!("[Translate] Bing(direct) failed: {}", msg);
                mark_provider_cooldown(
                    &BING_DIRECT_COOLDOWN_UNTIL,
                    TRANSLATE_PROVIDER_COOLDOWN_SECS,
                );
                last_err = msg;
            }
        }
    }

    if force_allow || is_provider_ready(&BING_PROXY_COOLDOWN_UNTIL) {
        match translate_batch_bing(true, texts, target_lang, cancel).await {
            Ok(res) => {
                mark_provider_ok(&BING_PROXY_COOLDOWN_UNTIL);
                return Ok((TranslateProvider::BingProxy, res));
            }
            Err(BingCallError::Cancelled) => return Err(TRANSLATE_CANCELLED_ERR.to_string()),
            Err(BingCallError::RateLimited(err)) => {
                eprintln!("[Translate] Bing(proxy) rate-limited: {}", err);
                mark_provider_cooldown(
                    &BING_PROXY_COOLDOWN_UNTIL,
                    TRANSLATE_BING_RATELIMIT_COOLDOWN_SECS,
                );
                return Err(err);
            }
            Err(err) => {
                let msg = err.into_message();
                eprintln!("[Translate] Bing(proxy) failed: {}", msg);
                mark_provider_cooldown(
                    &BING_PROXY_COOLDOWN_UNTIL,
                    TRANSLATE_PROVIDER_COOLDOWN_SECS,
                );
                last_err = msg;
            }
        }
    }

    Err(last_err)
}

/// 尝试 Google translate_a/t 通道族（先系统代理、后直连，超时绝不原地重试）
async fn try_google_family(
    texts: &[String],
    target_lang: &str,
    cancel: &TranslationCancelToken,
    force_allow: bool,
) -> Result<(TranslateProvider, Vec<String>), String> {
    let proxy_client = translate_proxy_client();
    let direct_client = translate_direct_client();
    let mut last_err = "Google unavailable".to_string();

    if force_allow || is_provider_ready(&GOOGLE_PROXY_COOLDOWN_UNTIL) {
        match run_cancellable(
            cancel,
            translate_batch_google_t(proxy_client, texts, target_lang, 4500),
        )
        .await
        {
            Ok(res) => {
                mark_provider_ok(&GOOGLE_PROXY_COOLDOWN_UNTIL);
                return Ok((TranslateProvider::GoogleProxy, res));
            }
            Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
            Err(err) => {
                eprintln!("[Translate] Google(proxy) batch failed: {}", err);
                mark_provider_cooldown(
                    &GOOGLE_PROXY_COOLDOWN_UNTIL,
                    TRANSLATE_PROVIDER_COOLDOWN_SECS,
                );
                last_err = err;
            }
        }
    }

    if force_allow || is_provider_ready(&GOOGLE_DIRECT_COOLDOWN_UNTIL) {
        match run_cancellable(
            cancel,
            translate_batch_google_t(direct_client, texts, target_lang, 3500),
        )
        .await
        {
            Ok(res) => {
                mark_provider_ok(&GOOGLE_DIRECT_COOLDOWN_UNTIL);
                return Ok((TranslateProvider::GoogleDirect, res));
            }
            Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
            Err(err) => {
                eprintln!("[Translate] Google(direct) batch failed: {}", err);
                mark_provider_cooldown(
                    &GOOGLE_DIRECT_COOLDOWN_UNTIL,
                    TRANSLATE_PROVIDER_COOLDOWN_SECS,
                );
                last_err = err;
            }
        }
    }

    Err(last_err)
}

/// 微软必应 + Google 首轮并发竞速：谁先返回成功立即采用并取消另一路，一方失败则继续等待另一路
async fn race_bing_and_google(
    texts: &[String],
    target_lang: &str,
    cancel: &TranslationCancelToken,
    force_allow: bool,
) -> Result<(TranslateProvider, Vec<String>), String> {
    let bing_fut = try_bing_family(texts, target_lang, cancel, force_allow);
    let google_fut = try_google_family(texts, target_lang, cancel, force_allow);
    tokio::pin!(bing_fut);
    tokio::pin!(google_fut);

    tokio::select! {
        biased;
        _ = cancel.wait_cancelled() => Err(TRANSLATE_CANCELLED_ERR.to_string()),
        bing_res = &mut bing_fut => {
            match bing_res {
                Ok(win) => Ok(win),
                Err(e) if e == TRANSLATE_CANCELLED_ERR => Err(e),
                Err(_) => run_cancellable(cancel, google_fut).await,
            }
        }
        google_res = &mut google_fut => {
            match google_res {
                Ok(win) => Ok(win),
                Err(e) if e == TRANSLATE_CANCELLED_ERR => Err(e),
                Err(_) => run_cancellable(cancel, bing_fut).await,
            }
        }
    }
}

/// 对单个批次按“会话锁源 → 必应/Google 并发竞速 → 腾讯直连 → 严控冷却逐条兜底”自动容错翻译
async fn translate_batch_with_fallback(
    texts: &[String],
    target_lang: &str,
    cancel: &TranslationCancelToken,
) -> Result<Vec<String>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    if cancel.is_cancelled() {
        return Err(TRANSLATE_CANCELLED_ERR.to_string());
    }

    let proxy_client = translate_proxy_client();
    let direct_client = translate_direct_client();

    // 1. 已锁定会话首选高速源：零探测直连；若中途网络变化失效则立刻切到另一主力源
    let preferred = get_preferred_provider();
    if preferred != TranslateProvider::None {
        match try_single_provider(preferred, texts, target_lang, cancel).await {
            Ok(res) => return Ok(res),
            Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
            Err(_) => {
                // 主选失效后，立即切向另一主力通道族（Bing <-> Google）
                let backup = if preferred.is_bing() {
                    try_google_family(texts, target_lang, cancel, false).await
                } else {
                    try_bing_family(texts, target_lang, cancel, false).await
                };
                match backup {
                    Ok((winner, res)) => {
                        set_preferred_provider(winner);
                        eprintln!("[Translate] Failover locked provider: {:?}", winner);
                        return Ok(res);
                    }
                    Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
                    Err(_) => {}
                }
            }
        }
    } else {
        // 2. 尚未锁源（冷启动 / 锁源已满 20 分钟过期）：按通道就绪状态并发竞速
        let bing_ready = is_provider_ready(&BING_DIRECT_COOLDOWN_UNTIL)
            || is_provider_ready(&BING_PROXY_COOLDOWN_UNTIL);
        let google_ready = is_provider_ready(&GOOGLE_PROXY_COOLDOWN_UNTIL)
            || is_provider_ready(&GOOGLE_DIRECT_COOLDOWN_UNTIL);

        let primary_res = if bing_ready && google_ready {
            race_bing_and_google(texts, target_lang, cancel, false).await
        } else if bing_ready {
            try_bing_family(texts, target_lang, cancel, false).await
        } else if google_ready {
            try_google_family(texts, target_lang, cancel, false).await
        } else if !is_provider_ready(&TENCENT_DIRECT_COOLDOWN_UNTIL) {
            // 若全部主力与腾讯都在冷却期（如断网恢复后），强制开放一轮并发探测避免假死
            race_bing_and_google(texts, target_lang, cancel, true).await
        } else {
            Err("Primary providers cooling down".to_string())
        };

        match primary_res {
            Ok((winner, res)) => {
                set_preferred_provider(winner);
                eprintln!("[Translate] Race winner locked: {:?}", winner);
                return Ok(res);
            }
            Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
            Err(_) => {}
        }
    }

    // 3. 备选国内直连批量源：腾讯交互翻译 Transmart（遵循冷却，不通即跳过）
    if is_provider_ready(&TENCENT_DIRECT_COOLDOWN_UNTIL) {
        match run_cancellable(cancel, translate_batch_tencent(direct_client, texts, target_lang)).await {
            Ok(res) => {
                mark_provider_ok(&TENCENT_DIRECT_COOLDOWN_UNTIL);
                return Ok(res);
            }
            Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
            Err(err) => {
                eprintln!("[Translate] Tencent(direct) batch failed: {}", err);
                mark_provider_cooldown(
                    &TENCENT_DIRECT_COOLDOWN_UNTIL,
                    TRANSLATE_PROVIDER_COOLDOWN_SECS,
                );
            }
        }
    }

    // 4. 严控冷却逐条兜底：冷却中的 Google 通道绝不逐行重试，直接由免代理 MyMemory 承接
    let mut results = Vec::with_capacity(texts.len());
    let mut succeeded = 0usize;

    for chunk in texts {
        if cancel.is_cancelled() {
            return Err(TRANSLATE_CANCELLED_ERR.to_string());
        }

        let mut item_res: Option<String> = None;

        if item_res.is_none() && is_provider_ready(&GOOGLE_PROXY_COOLDOWN_UNTIL) {
            match run_cancellable(cancel, translate_single_google_gtx(proxy_client, chunk, target_lang)).await {
                Ok(v) => {
                    mark_provider_ok(&GOOGLE_PROXY_COOLDOWN_UNTIL);
                    item_res = Some(v);
                }
                Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
                Err(_) => {
                    mark_provider_cooldown(
                        &GOOGLE_PROXY_COOLDOWN_UNTIL,
                        TRANSLATE_PROVIDER_COOLDOWN_SECS,
                    );
                }
            }
        }
        if item_res.is_none() && is_provider_ready(&GOOGLE_DIRECT_COOLDOWN_UNTIL) {
            match run_cancellable(cancel, translate_single_google_gtx(direct_client, chunk, target_lang)).await {
                Ok(v) => {
                    mark_provider_ok(&GOOGLE_DIRECT_COOLDOWN_UNTIL);
                    item_res = Some(v);
                }
                Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
                Err(_) => {
                    mark_provider_cooldown(
                        &GOOGLE_DIRECT_COOLDOWN_UNTIL,
                        TRANSLATE_PROVIDER_COOLDOWN_SECS,
                    );
                }
            }
        }
        if item_res.is_none() && is_provider_ready(&MYMEMORY_DIRECT_COOLDOWN_UNTIL) {
            match run_cancellable(cancel, translate_single_mymemory(direct_client, chunk, target_lang)).await {
                Ok(v) => {
                    mark_provider_ok(&MYMEMORY_DIRECT_COOLDOWN_UNTIL);
                    item_res = Some(v);
                }
                Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
                Err(err) => {
                    if err.contains("network error") || err.contains("HTTP 429") || err.contains("HTTP 5") {
                        mark_provider_cooldown(&MYMEMORY_DIRECT_COOLDOWN_UNTIL, 60);
                    }
                }
            }
        }
        if item_res.is_none() && is_provider_ready(&MYMEMORY_PROXY_COOLDOWN_UNTIL) {
            match run_cancellable(cancel, translate_single_mymemory(proxy_client, chunk, target_lang)).await {
                Ok(v) => {
                    mark_provider_ok(&MYMEMORY_PROXY_COOLDOWN_UNTIL);
                    item_res = Some(v);
                }
                Err(e) if e == TRANSLATE_CANCELLED_ERR => return Err(e),
                Err(err) => {
                    if err.contains("network error") || err.contains("HTTP 429") || err.contains("HTTP 5") {
                        mark_provider_cooldown(&MYMEMORY_PROXY_COOLDOWN_UNTIL, 60);
                    }
                }
            }
        }

        if let Some(v) = item_res {
            succeeded += 1;
            results.push(v);
        } else {
            results.push(chunk.clone());
        }
    }

    if succeeded > 0 {
        Ok(results)
    } else {
        Err("当前网络环境下翻译服务暂不可用，请检查网络或代理设置后重试".to_string())
    }
}

#[tauri::command]
pub fn cancel_translation(request_id: String) -> bool {
    if let Ok(map) = active_translations().lock() {
        if let Some(token) = map.get(&request_id) {
            token.cancel();
            return true;
        }
    }
    false
}

#[tauri::command]
pub async fn translate_text(
    text: String,
    target_lang: String,
    request_id: Option<String>,
) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("翻译内容为空".to_string());
    }

    let cancel_token = std::sync::Arc::new(TranslationCancelToken::new());
    let _guard = request_id.and_then(|rid| {
        let trimmed = rid.trim().to_string();
        if trimmed.is_empty() {
            return None;
        }
        if let Ok(mut map) = active_translations().lock() {
            if let Some(prev) = map.insert(trimmed.clone(), cancel_token.clone()) {
                prev.cancel();
            }
        }
        Some(ActiveTranslationGuard { request_id: trimmed })
    });

    let (raw_lines, units, line_placeholders) = split_markdown_for_translation(&text);
    if units.is_empty() {
        return Ok(text);
    }

    let mut batches = pack_translation_batches(&units);
    let mut translated_units: Vec<Option<String>> = vec![None; units.len()];
    let mut succeeded_batches = 0usize;
    let mut last_error: Option<String> = None;

    // 冷启动且存在多批次时，先由第 1 批执行必应/Google 首轮并发竞速并锁源，避免全部批次同时发起重复探测
    if batches.len() > 1 && get_preferred_provider() == TranslateProvider::None {
        let first_indices = batches.remove(0);
        let first_texts: Vec<String> = first_indices
            .iter()
            .map(|&idx| units[idx].text.clone())
            .collect();
        match translate_batch_with_fallback(&first_texts, &target_lang, &cancel_token).await {
            Ok(outputs) => {
                succeeded_batches += 1;
                for (idx, out) in first_indices.into_iter().zip(outputs.into_iter()) {
                    if idx < translated_units.len() {
                        translated_units[idx] = Some(out);
                    }
                }
            }
            Err(err) => {
                if err == TRANSLATE_CANCELLED_ERR {
                    cancel_token.cancel();
                    return Err(TRANSLATE_CANCELLED_ERR.to_string());
                }
                last_error = Some(err);
            }
        }
    }

    // 根据锁定源动态决定并发度（Google 4 并发，必应 2 并发以防触发 401 风控）
    let concurrency = if get_preferred_provider().is_bing() {
        TRANSLATE_BING_CONCURRENCY
    } else {
        TRANSLATE_GOOGLE_CONCURRENCY
    };
    let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(concurrency));
    let mut join_set = tokio::task::JoinSet::new();

    for batch_indices in batches {
        let batch_texts: Vec<String> = batch_indices
            .iter()
            .map(|&idx| units[idx].text.clone())
            .collect();
        let lang = target_lang.clone();
        let sem = semaphore.clone();
        let token = cancel_token.clone();

        join_set.spawn(async move {
            let permit = run_cancellable(&token, async {
                sem.acquire_owned()
                    .await
                    .map_err(|_| "翻译调度器已关闭".to_string())
            })
            .await?;
            let res = translate_batch_with_fallback(&batch_texts, &lang, &token).await;
            drop(permit);
            res.map(|translated| (batch_indices, translated))
        });
    }

    while let Some(joined) = join_set.join_next().await {
        match joined {
            Ok(Ok((indices, outputs))) => {
                succeeded_batches += 1;
                for (idx, out) in indices.into_iter().zip(outputs.into_iter()) {
                    if idx < translated_units.len() {
                        translated_units[idx] = Some(out);
                    }
                }
            }
            Ok(Err(err)) => {
                if err == TRANSLATE_CANCELLED_ERR {
                    cancel_token.cancel();
                    join_set.abort_all();
                    return Err(TRANSLATE_CANCELLED_ERR.to_string());
                }
                last_error = Some(err);
            }
            Err(join_err) => {
                if cancel_token.is_cancelled() {
                    return Err(TRANSLATE_CANCELLED_ERR.to_string());
                }
                last_error = Some(format!("翻译任务执行异常: {}", join_err));
            }
        }
    }

    if cancel_token.is_cancelled() {
        return Err(TRANSLATE_CANCELLED_ERR.to_string());
    }

    if succeeded_batches == 0 {
        return Err(last_error.unwrap_or_else(|| {
            "当前网络环境下翻译服务暂不可用，请检查网络或代理设置后重试".to_string()
        }));
    }

    let result = reassemble_markdown_lines(&raw_lines, &units, &translated_units, &line_placeholders);
    if result.trim().is_empty() {
        Err("翻译结果为空".to_string())
    } else {
        Ok(result)
    }
}

#[derive(serde::Serialize)]
pub struct SkillCapacity {
    pub file_count: u32,
    pub line_count: u32,
    pub token_count: u32,
    pub char_count: u32,
    
    pub main_doc_file_count: u32,
    pub main_doc_token_count: u32,
    pub knowledge_file_count: u32,
    pub knowledge_token_count: u32,
    pub script_file_count: u32,
    pub script_token_count: u32,
}

#[tauri::command]
pub async fn get_skill_token_count(state: tauri::State<'_, crate::AppState>, skill_id: String) -> Result<SkillCapacity, String> {
    let (local_path_str, skill_scope): (String, String) = {
        let db = state.db.lock().unwrap();
        db.query_row(
            "SELECT local_path, skill_scope FROM skills WHERE id = ?1",
            rusqlite::params![skill_id],
            |row| Ok((row.get(0)?, row.get::<_, Option<String>>(1)?.unwrap_or_else(|| "repo".to_string()))),
        ).map_err(|e| format!("Skill not found: {}", e))?
    };

    let path = std::path::Path::new(&local_path_str);
    if !path.exists() {
        return Err("Path does not exist".to_string());
    }

    // Determine actual scan scope
    let target_path = if skill_scope == "packed" || skill_scope == "pkg" {
        path.parent().unwrap_or(path).to_path_buf()
    } else if skill_scope == "repo" {
        find_git_root(path).unwrap_or_else(|| path.parent().unwrap_or(path).to_path_buf())
    } else {
        path.to_path_buf() // "loose" or single file
    };

    println!("DEBUG: skill_id={}, local_path={}, skill_scope={}, target_path={}", skill_id, local_path_str, skill_scope, target_path.display());

    let mut capacity = SkillCapacity {
        file_count: 0,
        line_count: 0,
        token_count: 0,
        char_count: 0,
        main_doc_file_count: 0,
        main_doc_token_count: 0,
        knowledge_file_count: 0,
        knowledge_token_count: 0,
        script_file_count: 0,
        script_token_count: 0,
    };

    let bpe = tiktoken_rs::cl100k_base().map_err(|e| e.to_string())?;

    let is_main_doc = |path: &std::path::Path| -> bool {
        if let Some(ext) = path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()) {
            if ext == "md" || ext == "mdx" {
                if let Some(name) = path.file_stem().and_then(|n| n.to_str()).map(|n| n.to_lowercase()) {
                    return name == "skill" || name == "readme" || name == "design" || name == "agents" || name == "claude" || name == "readme_cn";
                }
            }
        }
        false
    };

    let is_knowledge = |path: &std::path::Path| -> bool {
        if let Some(ext) = path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()) {
            ext == "md" || ext == "mdx"
        } else {
            false
        }
    };

    // If target is just a file, calculate it directly
    if target_path.is_file() {
        if let Ok(content) = std::fs::read_to_string(&target_path) {
            capacity.file_count = 1;
            capacity.line_count = content.lines().count() as u32;
            capacity.char_count = content.chars().count() as u32;
            let tokens = bpe.encode_with_special_tokens(&content).len() as u32;
            capacity.token_count = tokens;
            
            if is_main_doc(&target_path) {
                capacity.main_doc_file_count = 1;
                capacity.main_doc_token_count = tokens;
            } else if is_knowledge(&target_path) {
                capacity.knowledge_file_count = 1;
                capacity.knowledge_token_count = tokens;
            } else {
                capacity.script_file_count = 1;
                capacity.script_token_count = tokens;
            }
        }
        return Ok(capacity);
    }

    // If it's a directory, walk through it respecting .gitignore and explicitly filtering massive directories
    let walker = ignore::WalkBuilder::new(&target_path)
        .hidden(true)
        .git_ignore(true)
        .filter_entry(|e| {
            if let Some(name) = e.file_name().to_str() {
                if e.file_type().map_or(false, |ft| ft.is_dir()) {
                    let ignored_dirs = [
                        "node_modules", "venv", ".venv", "env", ".env", "target", "dist", "build", "__pycache__", ".git", ".idea", ".vscode"
                    ];
                    if ignored_dirs.contains(&name) {
                        return false;
                    }
                }
            }
            true
        })
        .build();

    for result in walker {
        if let Ok(entry) = result {
            let p = entry.path();
            if p.is_file() {
                // Try reading as string (skips binaries automatically if read_to_string fails)
                if let Ok(content) = std::fs::read_to_string(p) {
                    capacity.file_count += 1;
                    capacity.line_count += content.lines().count() as u32;
                    capacity.char_count += content.chars().count() as u32;
                    
                    let tokens = bpe.encode_with_special_tokens(&content).len() as u32;
                    capacity.token_count += tokens;
                    
                    if is_main_doc(p) {
                        capacity.main_doc_file_count += 1;
                        capacity.main_doc_token_count += tokens;
                    } else if is_knowledge(p) {
                        capacity.knowledge_file_count += 1;
                        capacity.knowledge_token_count += tokens;
                    } else {
                        capacity.script_file_count += 1;
                        capacity.script_token_count += tokens;
                    }
                }
            }
        }
    }

    Ok(capacity)
}



#[tauri::command]
pub async fn validate_and_copy_dropped_folders(
    paths: Vec<String>,
    target_workspace_path: String
) -> Result<String, String> {
    let mut copied_count = 0;
    let mut failed_paths = Vec::new();

    let base_target_dir = PathBuf::from(&target_workspace_path);
    if !base_target_dir.exists() {
        return Err("当前目标资源库路径不存在".to_string());
    }

    for path in paths {
        let src_path = Path::new(&path);
        if !src_path.is_dir() {
            failed_paths.push(format!("{} 不是一个文件夹", src_path.display()));
            continue;
        }

        // 防止无限套娃：禁止将技能库自身或其父目录拖入自身
        if src_path == base_target_dir.as_path() || base_target_dir.starts_with(src_path) {
            failed_paths.push(format!("不能将技能库自身拖入: {}", src_path.display()));
            continue;
        }

        // 禁止将当前技能库内部已有的子文件夹再次拖入自身
        if src_path.starts_with(&base_target_dir) {
            failed_paths.push(format!("文件夹已在当前技能库中，无需重复导入: {}", src_path.display()));
            continue;
        }

        // Validate if it contains any skills
        let skills = scanner::scan_directory(src_path).unwrap_or_default();
        if skills.is_empty() {
            failed_paths.push(format!("{} 不包含任何有效的 Skill 文件", src_path.display()));
            continue;
        }

        let dir_name = match src_path.file_name() {
            Some(name) => name,
            None => {
                failed_paths.push(format!("无法获取文件夹名: {}", src_path.display()));
                continue;
            }
        };

        let final_target_dir = base_target_dir.join(dir_name);
        
        // 如果目标技能库中已经存在同名文件夹，直接拦截提示已存在，不自动加 _1
        if final_target_dir.exists() {
            failed_paths.push(format!("技能包/技能「{}」已存在于当前技能库中，无需重复导入", dir_name.to_string_lossy()));
            continue;
        }
        
        let src_clone = src_path.to_path_buf();
        let target_clone = final_target_dir.clone();
        
        let copy_result = tauri::async_runtime::spawn_blocking(move || {
            copy_dir_all(&src_clone, &target_clone)
        }).await.unwrap_or_else(|e| Err(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())));

        if let Err(e) = copy_result {
            failed_paths.push(format!("无法拷贝 {}: {}", src_path.display(), e));
        } else {
            copied_count += 1;
        }
    }

    if copied_count == 0 {
        if !failed_paths.is_empty() {
            return Err(failed_paths.join("\n"));
        }
        return Err("没有任何文件夹被导入".to_string());
    }

    if !failed_paths.is_empty() {
        Ok(format!("成功导入 {} 个文件夹，另有已存在的项被跳过:\n{}", copied_count, failed_paths.join("\n")))
    } else {
        Ok(format!("成功导入 {} 个文件夹", copied_count))
    }
}

/// 判断文件名是否属于自定义文件夹图标或系统隐藏元数据文件
fn is_folder_icon_metadata_file(file_name: &str) -> bool {
    matches!(
        file_name,
        "Icon\r"
            | ".skillhub_icon.ico"
            | "desktop.ini"
            | "Desktop.ini"
            | ".skillhub_icon.png"
            | ".directory"
            | ".DS_Store"
    )
}

fn normalize_folder_path(folder_path: &str) -> String {
    let trimmed = folder_path.trim();
    let expanded = if trimmed == "~" {
        dirs::home_dir()
            .map(|h| h.to_string_lossy().to_string())
            .unwrap_or_else(|| trimmed.to_string())
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            home.join(rest).to_string_lossy().to_string()
        } else {
            trimmed.to_string()
        }
    } else {
        trimmed.to_string()
    };

    // 去除冗余末尾路径分隔符（保留根目录 "/" 或 Windows 盘符根目录如 "C:\\"）
    let mut s = expanded;
    while s.len() > 1 && (s.ends_with('/') || s.ends_with('\\')) {
        let bytes = s.as_bytes();
        if s.len() == 3 && bytes[1] == b':' {
            break;
        }
        s.pop();
    }
    s
}

/// 检查目标目录是否已经具备 SkillHub 自定义文件夹图标标记
pub fn has_custom_folder_icon(folder_path: &str) -> bool {
    let normalized = normalize_folder_path(folder_path);
    let p = Path::new(&normalized);
    if !p.is_dir() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        p.join("Icon\r").exists()
    }
    #[cfg(target_os = "windows")]
    {
        p.join(".skillhub_icon.ico").exists() && p.join("desktop.ini").exists()
    }
    #[cfg(target_os = "linux")]
    {
        p.join(".skillhub_icon.png").exists() && p.join(".directory").exists()
    }
}

/// 幂等设置文件夹图标：若目录已有自定义图标则跳过重复刷新
pub fn ensure_folder_icon(folder_path: &str) {
    let normalized = normalize_folder_path(folder_path);
    if !Path::new(&normalized).is_dir() {
        return;
    }
    if has_custom_folder_icon(&normalized) {
        return;
    }
    set_folder_icon(&normalized);
}

pub fn set_folder_icon(folder_path: &str) {
    let normalized = normalize_folder_path(folder_path);
    let folder_path = &normalized;
    #[cfg(target_os = "macos")]
    {
        set_macos_folder_icon(folder_path);
    }
    #[cfg(target_os = "windows")]
    {
        set_windows_folder_icon(folder_path);
    }
    #[cfg(target_os = "linux")]
    {
        set_linux_folder_icon(folder_path);
    }
}

pub fn remove_folder_icon(folder_path: &str) {
    let normalized = normalize_folder_path(folder_path);
    let folder_path = &normalized;
    #[cfg(target_os = "macos")]
    {
        remove_macos_folder_icon(folder_path);
    }
    #[cfg(target_os = "windows")]
    {
        remove_windows_folder_icon(folder_path);
    }
    #[cfg(target_os = "linux")]
    {
        remove_linux_folder_icon(folder_path);
    }
}

#[cfg(target_os = "macos")]
fn set_macos_folder_icon(folder_path: &str) {
    let p = std::path::Path::new(folder_path);
    if !p.is_dir() {
        return;
    }
    let icon_data = include_bytes!("../../src/assets/folder_icon.png");
    let temp_icon_path = std::env::temp_dir().join("skillhub_folder_icon.png");
    let need_write = std::fs::metadata(&temp_icon_path)
        .map(|m| m.len() != icon_data.len() as u64)
        .unwrap_or(true);
    let icon_ready = if need_write {
        std::fs::write(&temp_icon_path, icon_data).is_ok()
    } else {
        true
    };

    if icon_ready {
        let escaped_folder = folder_path.replace('\\', "\\\\").replace('"', "\\\"");
        let escaped_icon = temp_icon_path.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
        let escaped_parent = p
            .parent()
            .and_then(|parent| parent.to_str())
            .map(|s| s.replace('\\', "\\\\").replace('"', "\\\""))
            .unwrap_or_default();
        // 仅使用 AppKit NSWorkspace API 设置图标并通知文件系统变化，避免触发 macOS 控制 Finder 的权限弹窗
        let script = format!(r#"
use framework "AppKit"
on run
    set iconPath to "{icon}"
    set folderPath to "{folder}"
    set parentPath to "{parent}"
    set workspace to current application's NSWorkspace's sharedWorkspace()
    set img to current application's NSImage's alloc()'s initWithContentsOfFile:iconPath
    if img is not missing value then
        workspace's setIcon:img forFile:folderPath options:0
        workspace's noteFileSystemChanged:folderPath
        if parentPath is not "" then
            workspace's noteFileSystemChanged:parentPath
        end if
    end if
end run
"#, icon = escaped_icon, folder = escaped_folder, parent = escaped_parent);

        let _ = std::process::Command::new("osascript")
            .arg("-e")
            .arg(&script)
            .output();

        let _ = std::process::Command::new("touch")
            .args(&["-c", folder_path])
            .output();
        if let Some(parent) = p.parent() {
            if let Some(parent_str) = parent.to_str() {
                let _ = std::process::Command::new("touch")
                    .args(&["-c", parent_str])
                    .output();
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn remove_macos_folder_icon(folder_path: &str) {
    let p = std::path::Path::new(folder_path);
    if !p.is_dir() {
        return;
    }
    let escaped_folder = folder_path.replace('\\', "\\\\").replace('"', "\\\"");
    let escaped_parent = p
        .parent()
        .and_then(|parent| parent.to_str())
        .map(|s| s.replace('\\', "\\\\").replace('"', "\\\""))
        .unwrap_or_default();
    let script = format!(r#"
use framework "AppKit"
on run
    set folderPath to "{folder}"
    set parentPath to "{parent}"
    set workspace to current application's NSWorkspace's sharedWorkspace()
    workspace's setIcon:(missing value) forFile:folderPath options:0
    workspace's noteFileSystemChanged:folderPath
    if parentPath is not "" then
        workspace's noteFileSystemChanged:parentPath
    end if
end run
"#, folder = escaped_folder, parent = escaped_parent);

    let _ = std::process::Command::new("osascript")
        .arg("-e")
        .arg(&script)
        .output();

    // 物理兜底清理：仅当 NSWorkspace 清理后仍残存 Icon\r 时，再强制删除并清除 FinderInfo
    let icon_file = p.join("Icon\r");
    if icon_file.exists() {
        let _ = std::fs::remove_file(&icon_file);
        let _ = std::process::Command::new("xattr")
            .args(&["-d", "com.apple.FinderInfo", folder_path])
            .output();
    }
    let _ = std::process::Command::new("touch")
        .args(&["-c", folder_path])
        .output();
    if let Some(parent) = p.parent() {
        if let Some(parent_str) = parent.to_str() {
            let _ = std::process::Command::new("touch")
                .args(&["-c", parent_str])
                .output();
        }
    }
}

#[cfg(target_os = "windows")]
fn to_win_wide_path(path: &std::path::Path) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    let normalized = path.to_string_lossy().replace('/', "\\");
    let mut wide: Vec<u16> = OsStr::new(&normalized).encode_wide().collect();
    wide.push(0);
    wide
}

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
extern "system" {
    fn SetFileAttributesW(lpFileName: *const u16, dwFileAttributes: u32) -> i32;
    fn GetFileAttributesW(lpFileName: *const u16) -> u32;
}

#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_READONLY: u32 = 0x0000_0001;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_SYSTEM: u32 = 0x0000_0004;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_ARCHIVE: u32 = 0x0000_0020;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
#[cfg(target_os = "windows")]
const INVALID_FILE_ATTRIBUTES: u32 = 0xFFFF_FFFF;

#[cfg(target_os = "windows")]
fn notify_windows_shell(folder_path: &std::path::Path) {
    let wide = to_win_wide_path(folder_path);

    unsafe {
        #[link(name = "shell32")]
        extern "system" {
            fn SHChangeNotify(wEventId: i32, uFlags: u32, dwItem1: *const u16, dwItem2: *const u16);
        }
        // SHCNE_UPDATEITEM (0x00002000)
        // SHCNE_ATTRIBUTES (0x00000800)
        // SHCNF_PATHW (0x0005)
        SHChangeNotify(0x0000_2000, 0x0005, wide.as_ptr(), std::ptr::null());
        SHChangeNotify(0x0000_0800, 0x0005, wide.as_ptr(), std::ptr::null());
        if let Some(parent) = folder_path.parent() {
            let parent_wide = to_win_wide_path(parent);
            SHChangeNotify(0x0000_1000, 0x0005, parent_wide.as_ptr(), std::ptr::null()); // SHCNE_UPDATEDIR
        }
    }
}

#[cfg(target_os = "windows")]
fn set_windows_folder_icon(folder_path: &str) {
    use std::fs;
    use std::path::PathBuf;

    let normalized_folder = folder_path.replace('/', "\\");
    let folder_path = PathBuf::from(&normalized_folder);
    if !folder_path.exists() {
        return;
    }

    let icon_data = include_bytes!("../../src/assets/folder_icon.ico");
    let icon_path = folder_path.join(".skillhub_icon.ico");
    let ini_path = folder_path.join("desktop.ini");

    let icon_wide = to_win_wide_path(&icon_path);
    let ini_wide = to_win_wide_path(&ini_path);
    let folder_wide = to_win_wide_path(&folder_path);

    // 若此前已有只读/隐藏/系统属性，直接通过 Win32 API 重置为普通属性以便覆盖写入
    unsafe {
        SetFileAttributesW(ini_wide.as_ptr(), FILE_ATTRIBUTE_NORMAL);
        SetFileAttributesW(icon_wide.as_ptr(), FILE_ATTRIBUTE_NORMAL);
    }

    if fs::write(&icon_path, icon_data).is_ok() {
        let ini_content = "[.ShellClassInfo]\r\nIconResource=.skillhub_icon.ico,0\r\nIconFile=.skillhub_icon.ico\r\nIconIndex=0\r\n[ViewState]\r\nMode=\r\nVid=\r\nFolderType=Generic\r\n";
        let _ = fs::write(&ini_path, ini_content);

        // 通过 Win32 API 直接设置隐藏 + 系统属性，并在保留原文件夹属性的基础上叠加只读标志
        unsafe {
            let hidden_sys = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_ARCHIVE;
            SetFileAttributesW(icon_wide.as_ptr(), hidden_sys);
            SetFileAttributesW(ini_wide.as_ptr(), hidden_sys);

            let current_attrs = GetFileAttributesW(folder_wide.as_ptr());
            if current_attrs != INVALID_FILE_ATTRIBUTES {
                SetFileAttributesW(folder_wide.as_ptr(), current_attrs | FILE_ATTRIBUTE_READONLY);
            } else {
                SetFileAttributesW(folder_wide.as_ptr(), FILE_ATTRIBUTE_READONLY);
            }
        }

        // 即时通知 Windows Explorer 刷新图标
        notify_windows_shell(&folder_path);
    }
}

#[cfg(target_os = "windows")]
fn remove_windows_folder_icon(folder_path: &str) {
    use std::fs;
    use std::path::PathBuf;

    let normalized_folder = folder_path.replace('/', "\\");
    let folder_path = PathBuf::from(&normalized_folder);
    let icon_path = folder_path.join(".skillhub_icon.ico");
    let ini_path = folder_path.join("desktop.ini");

    let icon_wide = to_win_wide_path(&icon_path);
    let ini_wide = to_win_wide_path(&ini_path);
    let folder_wide = to_win_wide_path(&folder_path);

    unsafe {
        let current_attrs = GetFileAttributesW(folder_wide.as_ptr());
        if current_attrs != INVALID_FILE_ATTRIBUTES {
            SetFileAttributesW(folder_wide.as_ptr(), current_attrs & !FILE_ATTRIBUTE_READONLY);
        }
        SetFileAttributesW(icon_wide.as_ptr(), FILE_ATTRIBUTE_NORMAL);
        SetFileAttributesW(ini_wide.as_ptr(), FILE_ATTRIBUTE_NORMAL);
    }

    let _ = fs::remove_file(icon_path);
    let _ = fs::remove_file(ini_path);

    // 即时通知 Windows Explorer 刷新恢复默认图标
    notify_windows_shell(&folder_path);
}

#[cfg(target_os = "linux")]
fn set_linux_folder_icon(folder_path: &str) {
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    let folder_path = Path::new(folder_path);
    if !folder_path.exists() {
        return;
    }

    let icon_data = include_bytes!("../../src/assets/folder_icon.png");
    let icon_path = folder_path.join(".skillhub_icon.png");
    
    if fs::write(&icon_path, icon_data).is_ok() {
        // KDE support
        let dir_file_path = folder_path.join(".directory");
        let dir_content = format!("[Desktop Entry]\nIcon={}\n", icon_path.to_string_lossy());
        let _ = fs::write(&dir_file_path, dir_content);
        
        // GNOME/GTK support (gio)
        let _ = Command::new("gio")
            .args(&["set", "-t", "string", folder_path.to_str().unwrap_or(""), "metadata::custom-icon", &format!("file://{}", icon_path.to_string_lossy())])
            .output();

        let _ = Command::new("touch").args(&["-c", folder_path.to_str().unwrap_or("")]).output();
        if let Some(parent) = folder_path.parent() {
            let _ = Command::new("touch").args(&["-c", parent.to_str().unwrap_or("")]).output();
        }
    }
}

#[cfg(target_os = "linux")]
fn remove_linux_folder_icon(folder_path: &str) {
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    let folder_path = Path::new(folder_path);
    
    let _ = fs::remove_file(folder_path.join(".skillhub_icon.png"));
    let _ = fs::remove_file(folder_path.join(".directory"));
    
    let _ = Command::new("gio")
        .args(&["set", "-t", "unset", folder_path.to_str().unwrap_or(""), "metadata::custom-icon"])
        .output();

    let _ = Command::new("touch").args(&["-c", folder_path.to_str().unwrap_or("")]).output();
    if let Some(parent) = folder_path.parent() {
        let _ = Command::new("touch").args(&["-c", parent.to_str().unwrap_or("")]).output();
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct BackupPreviewInfo {
    pub app_version: String,
    pub export_time: String,
    pub backup_format: u32,
    pub includes_tokens: bool,
    pub has_preferences: bool,
    pub library_count: usize,
    pub skill_count: usize,
    pub prompt_count: usize,
    pub agent_count: usize,
    pub subscribed_repo_count: usize,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ImportBackupResult {
    pub preferences_json: Option<String>,
    pub includes_tokens: bool,
    pub valid_directory_ids: Vec<String>,
    pub general_settings: GeneralSettings,
    pub restored_symlinks: usize,
}

/// 安全统计指定表的行数（兼容旧版备份中尚未创建的表）
fn sqlite_table_count(conn: &rusqlite::Connection, table_name: &str) -> usize {
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            rusqlite::params![table_name],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        return 0;
    }

    // 提示词表若有软删除列 deleted_at，则仅统计未在回收站中的有效提示词
    if table_name == "prompts" {
        let has_deleted_at = conn
            .prepare("PRAGMA table_info(prompts)")
            .ok()
            .and_then(|mut stmt| {
                stmt.query_map([], |row| row.get::<_, String>(1))
                    .ok()
                    .map(|rows| rows.flatten().any(|col| col == "deleted_at"))
            })
            .unwrap_or(false);
        if has_deleted_at {
            return conn
                .query_row(
                    "SELECT COUNT(*) FROM prompts WHERE deleted_at IS NULL",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap_or(0) as usize;
        }
    }

    let sql = format!("SELECT COUNT(*) FROM {}", table_name);
    conn.query_row(&sql, [], |row| row.get::<_, i64>(0))
        .unwrap_or(0) as usize
}

/// 直接从数据库连接读取通用设置（用于恢复备份后向操作系统与前端同步备份内的真实配置）
fn read_general_settings_from_conn(conn: &rusqlite::Connection) -> GeneralSettings {
    let raw_close_action = crate::db::get_setting(conn, "close_action")
        .ok()
        .flatten()
        .unwrap_or_else(|| "tray".to_string());
    let close_action = if raw_close_action == "quit" {
        "quit".to_string()
    } else {
        "tray".to_string()
    };

    let keep_dock_icon = crate::db::get_setting(conn, "keep_dock_icon")
        .ok()
        .flatten()
        .map(|v| v == "true")
        .unwrap_or(true);

    let autostart = crate::db::get_setting(conn, "autostart")
        .ok()
        .flatten()
        .map(|v| v == "true")
        .unwrap_or(false);

    let autostart_silent = crate::db::get_setting(conn, "autostart_silent")
        .ok()
        .flatten()
        .map(|v| v == "true")
        .unwrap_or(true);

    let auto_sync_repos = crate::db::get_setting(conn, "auto_sync_repos")
        .ok()
        .flatten()
        .map(|v| v == "true")
        .unwrap_or(false);

    GeneralSettings {
        close_action,
        keep_dock_icon,
        autostart,
        autostart_silent,
        auto_sync_repos,
    }
}

/// 校验证书/数据库完整性（返回 Ok(()) 表示 SQLite 结构完好）
fn verify_sqlite_integrity(db_file_path: &Path, full_check: bool) -> Result<(), String> {
    let conn = rusqlite::Connection::open(db_file_path)
        .map_err(|e| format!("无法打开备份中的 SQLite 数据库: {}", e))?;
    let pragma = if full_check {
        "PRAGMA integrity_check;"
    } else {
        "PRAGMA quick_check;"
    };
    let check_res: String = conn
        .query_row(pragma, [], |row| row.get(0))
        .map_err(|e| format!("数据库文件损坏或并非有效的 SQLite 格式: {}", e))?;
    if check_res.trim().to_lowercase() != "ok" {
        return Err(format!("备份数据库完整性校验未通过: {}", check_res));
    }
    Ok(())
}

#[tauri::command]
pub async fn export_database(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    target_path: String,
    include_tokens: Option<bool>,
    preferences_json: Option<String>,
) -> Result<(), String> {
    use std::fs::File;
    use std::io::{Read, Write};
    use tauri::Manager;
    use zip::write::FileOptions;
    use zip::ZipWriter;

    let include_tokens = include_tokens.unwrap_or(false);
    let app_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let db_path = app_data_dir.join("skillhub.sqlite");

    if !db_path.exists() {
        return Err("数据库文件不存在".to_string());
    }

    // 1. 持锁通过 VACUUM INTO 生成事务一致性临时快照，避免并发写入导致脏页
    let temp_db_path =
        std::env::temp_dir().join(format!("skillhub_export_{}.sqlite", uuid::Uuid::new_v4()));
    {
        let db = state.db.lock().map_err(|e| format!("获取数据库锁失败: {}", e))?;
        let temp_db_str = temp_db_path.to_string_lossy().to_string();
        db.execute("VACUUM INTO ?1", rusqlite::params![temp_db_str])
            .map_err(|e| format!("生成数据库一致性快照失败: {}", e))?;
    }

    let manifest = serde_json::json!({
        "backup_format": 2,
        "export_time": chrono::Utc::now().to_rfc3339(),
        "app_version": app.package_info().version.to_string(),
        "includes_tokens": include_tokens,
    });
    let manifest_str = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;

    // 2. 在后台线程清洗临时快照并执行 Deflated 压缩封装
    let export_res = tauri::async_runtime::spawn_blocking(move || {
        // 清理在线列表大体积缓存；若用户未勾选包含令牌则一并擦除 host_tokens，并二次 VACUUM 彻底回收游离页字节
        {
            let snap_conn =
                rusqlite::Connection::open(&temp_db_path).map_err(|e| e.to_string())?;
            let _ = snap_conn.execute("DELETE FROM resource_cache", []);
            if !include_tokens {
                let _ = snap_conn.execute("DELETE FROM host_tokens", []);
            }
            let _ = snap_conn.execute_batch("VACUUM;");
        }

        let target_path_buf = PathBuf::from(&target_path);
        let temp_zip_path = target_path_buf.with_file_name(format!(
            ".skillhub_export_{}.zip.tmp",
            uuid::Uuid::new_v4()
        ));

        let write_result = (|| -> Result<(), String> {
            let file = File::create(&temp_zip_path).map_err(|e| e.to_string())?;
            let mut zip = ZipWriter::new(file);

            #[allow(deprecated)]
            let opts = FileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated)
                .unix_permissions(0o644);

            zip.start_file("manifest.json", opts)
                .map_err(|e| e.to_string())?;
            zip.write_all(manifest_str.as_bytes())
                .map_err(|e| e.to_string())?;

            if let Some(prefs) = preferences_json {
                zip.start_file("preferences.json", opts)
                    .map_err(|e| e.to_string())?;
                zip.write_all(prefs.as_bytes())
                    .map_err(|e| e.to_string())?;
            }

            zip.start_file("skillhub.sqlite", opts)
                .map_err(|e| e.to_string())?;
            let mut db_file = File::open(&temp_db_path).map_err(|e| e.to_string())?;
            let mut buf = Vec::new();
            db_file.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            zip.write_all(&buf).map_err(|e| e.to_string())?;

            zip.finish().map_err(|e| e.to_string())?;

            if std::fs::rename(&temp_zip_path, &target_path_buf).is_err() {
                std::fs::copy(&temp_zip_path, &target_path_buf).map_err(|e| e.to_string())?;
                let _ = std::fs::remove_file(&temp_zip_path);
            }
            Ok(())
        })();

        let _ = std::fs::remove_file(&temp_zip_path);
        let _ = std::fs::remove_file(&temp_db_path);
        write_result
    })
    .await
    .map_err(|e| format!("线程错误: {}", e))?;

    export_res
}

/// 预检备份压缩包：校验格式与 SQLite 完整性，并返回摘要统计供前端确认弹窗展示
#[tauri::command]
pub async fn inspect_backup_archive(zip_path: String) -> Result<BackupPreviewInfo, String> {
    use std::fs::File;
    use std::io::{copy, Read};
    use zip::ZipArchive;

    tauri::async_runtime::spawn_blocking(move || {
        let file = File::open(&zip_path).map_err(|e| format!("无法读取备份文件: {}", e))?;
        let mut archive =
            ZipArchive::new(file).map_err(|e| format!("无效的 ZIP 备份文件: {}", e))?;

        let manifest_val: serde_json::Value = {
            let mut mf = archive.by_name("manifest.json").map_err(|_| {
                "压缩包格式不正确：缺少 manifest.json".to_string()
            })?;
            let mut s = String::new();
            mf.read_to_string(&mut s)
                .map_err(|e| format!("读取 manifest.json 失败: {}", e))?;
            serde_json::from_str(&s).map_err(|e| format!("解析 manifest.json 失败: {}", e))?
        };

        let has_preferences = archive.by_name("preferences.json").is_ok();

        let temp_db_path = std::env::temp_dir()
            .join(format!("skillhub_inspect_{}.sqlite", uuid::Uuid::new_v4()));

        let inspect_res = (|| -> Result<BackupPreviewInfo, String> {
            {
                let mut db_entry = archive.by_name("skillhub.sqlite").map_err(|_| {
                    "压缩包格式不正确：缺少 skillhub.sqlite".to_string()
                })?;
                let mut tmp_out =
                    File::create(&temp_db_path).map_err(|e| format!("创建临时校验文件失败: {}", e))?;
                copy(&mut db_entry, &mut tmp_out)
                    .map_err(|e| format!("解压数据库校验失败: {}", e))?;
            }

            verify_sqlite_integrity(&temp_db_path, false)?;

            let conn = rusqlite::Connection::open(&temp_db_path).map_err(|e| e.to_string())?;
            let library_count = sqlite_table_count(&conn, "source_directories");
            let skill_count = sqlite_table_count(&conn, "skills");
            let prompt_count = sqlite_table_count(&conn, "prompts");
            let agent_count = sqlite_table_count(&conn, "agent_configs");
            let subscribed_repo_count = sqlite_table_count(&conn, "subscribed_repos");

            let backup_format = manifest_val
                .get("backup_format")
                .and_then(|v| v.as_u64())
                .unwrap_or(1) as u32;
            let includes_tokens = manifest_val
                .get("includes_tokens")
                .and_then(|v| v.as_bool())
                .unwrap_or_else(|| sqlite_table_count(&conn, "host_tokens") > 0);

            let app_version = manifest_val
                .get("app_version")
                .and_then(|v| v.as_str())
                .unwrap_or("未知版本")
                .to_string();
            let export_time = manifest_val
                .get("export_time")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            Ok(BackupPreviewInfo {
                app_version,
                export_time,
                backup_format,
                includes_tokens,
                has_preferences,
                library_count,
                skill_count,
                prompt_count,
                agent_count,
                subscribed_repo_count,
            })
        })();

        let _ = std::fs::remove_file(&temp_db_path);
        inspect_res
    })
    .await
    .map_err(|e| format!("线程错误: {}", e))?
}

#[tauri::command]
pub async fn import_database(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    zip_path: String,
) -> Result<ImportBackupResult, String> {
    use std::collections::HashSet;
    use std::fs::File;
    use std::io::{copy, Read};
    use tauri::{Emitter, Manager};
    use tauri_plugin_autostart::ManagerExt;
    use zip::ZipArchive;

    let app_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&app_data_dir).map_err(|e| e.to_string())?;
    let db_path = app_data_dir.join("skillhub.sqlite");
    let staged_db_path = app_data_dir.join(format!(
        "skillhub.sqlite.import_{}.tmp",
        uuid::Uuid::new_v4()
    ));

    // 阶段 1：无锁解压到同目录临时文件并完成完整 SQLite 校验，绝不提前破坏现网数据库
    let staged_clone = staged_db_path.clone();
    let (preferences_json, includes_tokens) = tauri::async_runtime::spawn_blocking(move || {
        let stage_res = (|| -> Result<(Option<String>, bool), String> {
            let file = File::open(&zip_path).map_err(|e| format!("无法打开备份包: {}", e))?;
            let mut archive =
                ZipArchive::new(file).map_err(|e| format!("无效的 ZIP 文件: {}", e))?;

            let manifest_val: serde_json::Value = {
                let mut mf = archive.by_name("manifest.json").map_err(|_| {
                    "压缩包格式不正确，缺少必要文件 (manifest.json)".to_string()
                })?;
                let mut s = String::new();
                mf.read_to_string(&mut s)
                    .map_err(|e| format!("读取 manifest.json 失败: {}", e))?;
                serde_json::from_str(&s)
                    .map_err(|e| format!("解析 manifest.json 失败: {}", e))?
            };

            let prefs_json = if let Ok(mut pf) = archive.by_name("preferences.json") {
                let mut s = String::new();
                pf.read_to_string(&mut s)
                    .map_err(|e| format!("读取 preferences.json 失败: {}", e))?;
                Some(s)
            } else {
                None
            };

            {
                let mut db_entry = archive.by_name("skillhub.sqlite").map_err(|_| {
                    "压缩包格式不正确，缺少必要文件 (skillhub.sqlite)".to_string()
                })?;
                let mut staged_out = File::create(&staged_clone)
                    .map_err(|e| format!("创建临时恢复数据库失败: {}", e))?;
                copy(&mut db_entry, &mut staged_out)
                    .map_err(|e| format!("提取数据库文件失败: {}", e))?;
            }

            // 完整校验 SQLite 页面结构
            verify_sqlite_integrity(&staged_clone, true)?;

            let includes_tokens = if let Some(flag) =
                manifest_val.get("includes_tokens").and_then(|v| v.as_bool())
            {
                flag
            } else {
                let conn = rusqlite::Connection::open(&staged_clone).map_err(|e| e.to_string())?;
                sqlite_table_count(&conn, "host_tokens") > 0
            };

            Ok((prefs_json, includes_tokens))
        })();

        if stage_res.is_err() {
            let _ = std::fs::remove_file(&staged_clone);
        }
        stage_res
    })
    .await
    .map_err(|e| format!("线程错误: {}", e))??;

    // 阶段 2：持锁生成恢复前快照 -> 释放旧文件句柄（兼容 Windows 独占文件锁）-> 原子替换 -> 执行跨版本数据库迁移与连接热重开
    struct RestoredSyncTarget {
        skill_id: String,
        agent_id: String,
        synced_path: String,
        skill_local_path: String,
        skill_name: String,
        agent_skills_path: String,
        agent_enabled: bool,
    }

    let (
        old_synced_paths,
        old_dir_paths,
        new_dir_paths,
        valid_directory_ids,
        restored_sync_targets,
        general_settings,
    ) = {
        let mut db_guard = state
            .db
            .lock()
            .map_err(|e| format!("获取数据库锁失败: {}", e))?;

        // 强制创建带精确时间戳的恢复前快照（不受当天日常启动备份跳过影响）
        let pre_restore_bak = match crate::db::backup_database_before_restore(&*db_guard, &db_path)
        {
            Ok(p) => p,
            Err(e) => {
                let _ = std::fs::remove_file(&staged_db_path);
                return Err(format!("导入前自动备份失败: {}", e));
            }
        };

        // 记录旧库受管的软链接路径与技能库路径，以便恢复后对齐磁盘状态
        let mut old_links = Vec::new();
        if let Ok(mut stmt) = db_guard.prepare("SELECT synced_path FROM sync_records") {
            if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
                old_links.extend(rows.flatten());
            }
        }

        let mut old_dirs = Vec::new();
        if let Ok(mut stmt) = db_guard.prepare("SELECT path FROM source_directories") {
            if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
                old_dirs.extend(rows.flatten());
            }
        }

        // 若该备份包未包含访问令牌，则保留本机现有的 host_tokens，避免在同机恢复无令牌备份时误清空凭证
        let mut preserved_host_tokens: Vec<(String, String, String)> = Vec::new();
        if !includes_tokens {
            if let Ok(mut stmt) =
                db_guard.prepare("SELECT host, token, updated_at FROM host_tokens")
            {
                if let Ok(rows) = stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                }) {
                    preserved_host_tokens.extend(rows.flatten());
                }
            }
        }

        // 先将 AppState.db 替换为内存连接，显式关闭原 SQLite 文件描述符（彻底解决 Windows 下文件占用无法覆盖问题）
        *db_guard = rusqlite::Connection::open_in_memory()
            .map_err(|e| format!("切换临时内存数据库失败: {}", e))?;

        // 清理可能残留的 journal / wal / shm 附属文件
        let db_path_str = db_path.to_string_lossy();
        for suffix in ["-wal", "-shm", "-journal"] {
            let sidecar = PathBuf::from(format!("{}{}", db_path_str, suffix));
            let _ = std::fs::remove_file(sidecar);
        }

        // 原子替换新数据库文件
        let swap_res = std::fs::rename(&staged_db_path, &db_path).or_else(|_| {
            std::fs::copy(&staged_db_path, &db_path)?;
            let _ = std::fs::remove_file(&staged_db_path);
            Ok::<(), std::io::Error>(())
        });

        if let Err(swap_err) = swap_res {
            let _ = std::fs::remove_file(&staged_db_path);
            let _ = std::fs::copy(&pre_restore_bak, &db_path);
            if let Ok(reopened) = crate::db::init_db(&db_path) {
                *db_guard = reopened;
            }
            return Err(format!("替换数据库文件失败，已回滚原数据: {}", swap_err));
        }

        // 重新打开数据库并自动执行全部建表与跨版本迁移（兼容 v0.2.x / v0.3.0 等历史备份）
        let new_conn = match crate::db::init_db(&db_path) {
            Ok(conn) => conn,
            Err(init_err) => {
                let _ = std::fs::copy(&pre_restore_bak, &db_path);
                if let Ok(reopened) = crate::db::init_db(&db_path) {
                    *db_guard = reopened;
                }
                return Err(format!(
                    "恢复数据库初始化或版本迁移失败，已自动回滚: {}",
                    init_err
                ));
            }
        };

        if !includes_tokens && !preserved_host_tokens.is_empty() {
            for (host, token, updated_at) in preserved_host_tokens {
                let _ = new_conn.execute(
                    "INSERT OR IGNORE INTO host_tokens (host, token, updated_at) VALUES (?1, ?2, ?3)",
                    rusqlite::params![host, token, updated_at],
                );
            }
        }

        let mut dir_ids = Vec::new();
        let mut new_dirs = Vec::new();
        if let Ok(mut stmt) =
            new_conn.prepare("SELECT id, path FROM source_directories ORDER BY sort_order ASC")
        {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            }) {
                for (id, p) in rows.flatten() {
                    dir_ids.push(id);
                    new_dirs.push(p);
                }
            }
        }

        let mut sync_targets = Vec::new();
        if let Ok(mut stmt) = new_conn.prepare(
            "SELECT sr.skill_id, sr.agent_id, sr.synced_path, s.local_path, s.name, ac.skills_path, ac.is_enabled
             FROM sync_records sr
             JOIN skills s ON s.id = sr.skill_id
             JOIN agent_configs ac ON ac.id = sr.agent_id",
        ) {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok(RestoredSyncTarget {
                    skill_id: row.get(0)?,
                    agent_id: row.get(1)?,
                    synced_path: row.get(2)?,
                    skill_local_path: row.get(3)?,
                    skill_name: row.get(4)?,
                    agent_skills_path: row.get(5)?,
                    agent_enabled: row.get::<_, bool>(6).unwrap_or(true),
                })
            }) {
                sync_targets.extend(rows.flatten());
            }
        }

        let restored_settings = read_general_settings_from_conn(&new_conn);
        *db_guard = new_conn;

        (
            old_links,
            old_dirs,
            new_dirs,
            dir_ids,
            sync_targets,
            restored_settings,
        )
    };

    // 阶段 3：释放数据库锁后，对齐磁盘软链接、技能库文件夹图标、系统开机自启及多窗口/原生菜单状态
    let mut active_expanded_links: HashSet<PathBuf> = HashSet::new();
    let mut updated_sync_paths: Vec<(String, String, String)> = Vec::new();
    let mut restored_symlinks = 0usize;

    for target in &restored_sync_targets {
        if target.agent_enabled {
            let actual_source = resolve_skill_source_path(&target.skill_local_path);
            let actual_source_str = actual_source.to_string_lossy().to_string();
            match agent_sync::ensure_symlink_non_destructive(
                &actual_source_str,
                &target.agent_skills_path,
                &target.skill_name,
            ) {
                Ok(Some(created_path)) => {
                    active_expanded_links.insert(agent_sync::expand_tilde(&created_path));
                    restored_symlinks += 1;
                    if created_path != target.synced_path {
                        updated_sync_paths.push((
                            target.skill_id.clone(),
                            target.agent_id.clone(),
                            created_path,
                        ));
                    }
                }
                _ => {
                    // 若目标处已是用户真实目录或源技能暂不存在，保留其展开路径避免误删真实目录
                    active_expanded_links.insert(agent_sync::expand_tilde(&target.synced_path));
                }
            }
        }
    }

    if !updated_sync_paths.is_empty() {
        if let Ok(db) = state.db.lock() {
            for (skill_id, agent_id, new_path) in updated_sync_paths {
                let _ = db.execute(
                    "UPDATE sync_records SET synced_path = ?1 WHERE skill_id = ?2 AND agent_id = ?3",
                    rusqlite::params![new_path, skill_id, agent_id],
                );
            }
        }
    }

    // 清理恢复前数据库中有、但恢复后不再生效的受管软链接（仅删除符号链接，绝不删除真实目录）
    for old_link in &old_synced_paths {
        let expanded = agent_sync::expand_tilde(old_link);
        if !active_expanded_links.contains(&expanded) {
            let _ = agent_sync::remove_only_if_symlink(old_link);
        }
    }

    // 对齐技能库文件夹专属图标
    let old_dir_set: HashSet<String> = old_dir_paths
        .iter()
        .map(|p| normalize_folder_path(p))
        .collect();
    let new_dir_set: HashSet<String> = new_dir_paths
        .iter()
        .map(|p| normalize_folder_path(p))
        .collect();

    for removed_dir in old_dir_set.difference(&new_dir_set) {
        remove_folder_icon(removed_dir);
    }
    for active_dir in &new_dir_set {
        ensure_folder_icon(active_dir);
    }

    // 对齐操作系统开机自启状态（确保重启或前端读取 get_general_settings 时与备份一致）
    let autolaunch = app.autolaunch();
    if autolaunch.is_enabled().ok() != Some(general_settings.autostart) {
        if general_settings.autostart {
            let _ = autolaunch.enable();
        } else {
            let _ = autolaunch.disable();
        }
    }

    // 对齐后端当前选中工作区与 macOS 顶部原生菜单栏，并向托盘等全部窗口广播刷新
    if let Ok(mut ws_guard) = state.selected_workspace_id.lock() {
        *ws_guard = valid_directory_ids.first().cloned();
    }
    let _ = crate::menu::update_app_menu(&app);
    let _ = app.emit("skillhub:backup-restored", ());

    Ok(ImportBackupResult {
        preferences_json,
        includes_tokens,
        valid_directory_ids,
        general_settings,
        restored_symlinks,
    })
}

#[tauri::command]
pub async fn show_main_window(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    
    if let Some(tray_window) = app.get_webview_window("tray-panel") {
        let _ = tray_window.hide();
    }
    
    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.show();
        let _ = main_window.unminimize();
        let _ = main_window.set_focus();
    }
    
    Ok(())
}

#[tauri::command]
pub async fn hide_tray_panel(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(tray_window) = app.get_webview_window("tray-panel") {
        let _ = tray_window.hide();
    }
    Ok(())
}

#[tauri::command]
pub async fn open_preferences(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    use tauri::Emitter;
    
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    
    if let Some(tray_window) = app.get_webview_window("tray-panel") {
        let _ = tray_window.hide();
    }
    
    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.show();
        let _ = main_window.unminimize();
        let _ = main_window.set_focus();
        let _ = main_window.emit("open-preferences", ());
    }
    
    Ok(())
}

#[tauri::command]
pub async fn exit_app(app: tauri::AppHandle) -> Result<(), String> {
    app.exit(0);
    Ok(())
}

fn default_autostart_silent() -> bool {
    true
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct GeneralSettings {
    pub close_action: String,
    pub keep_dock_icon: bool,
    #[serde(default)]
    pub autostart: bool,
    #[serde(default = "default_autostart_silent")]
    pub autostart_silent: bool,
    /// 是否允许应用在启动与后台定时静默同步 GitHub 仓库（默认关闭，避免后台静默消耗代理/VPN 流量）
    #[serde(default)]
    pub auto_sync_repos: bool,
}

#[tauri::command]
pub fn get_general_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<GeneralSettings, String> {
    use tauri_plugin_autostart::ManagerExt;

    let db = state.db.lock().map_err(|e| e.to_string())?;
    let raw_close_action = crate::db::get_setting(&db, "close_action")
        .map_err(|e| e.to_string())?
        .unwrap_or_else(|| "tray".to_string());
    // 兼容历史默认值 "minimize_to_tray"，统一归一化为 "tray"
    let close_action = if raw_close_action == "quit" {
        "quit".to_string()
    } else {
        "tray".to_string()
    };

    let keep_dock_icon = crate::db::get_setting(&db, "keep_dock_icon")
        .map_err(|e| e.to_string())?
        .map(|v| v == "true")
        .unwrap_or(true);

    let db_autostart = crate::db::get_setting(&db, "autostart")
        .map_err(|e| e.to_string())?
        .map(|v| v == "true")
        .unwrap_or(false);
    // 优先读取系统真实的开机启动状态，确保与系统设置保持一致
    let autostart = app
        .autolaunch()
        .is_enabled()
        .unwrap_or(db_autostart);

    let autostart_silent = crate::db::get_setting(&db, "autostart_silent")
        .map_err(|e| e.to_string())?
        .map(|v| v == "true")
        .unwrap_or(true);

    let auto_sync_repos = crate::db::get_setting(&db, "auto_sync_repos")
        .map_err(|e| e.to_string())?
        .map(|v| v == "true")
        .unwrap_or(false);

    Ok(GeneralSettings {
        close_action,
        keep_dock_icon,
        autostart,
        autostart_silent,
        auto_sync_repos,
    })
}

#[tauri::command]
pub fn update_general_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    settings: GeneralSettings,
) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;

    // 仅当系统实际开机启动状态与目标值不一致时才写入登录项/启动项
    let autolaunch = app.autolaunch();
    let current_enabled = autolaunch.is_enabled().ok();
    if current_enabled != Some(settings.autostart) {
        if settings.autostart {
            autolaunch
                .enable()
                .map_err(|e| format!("开启随系统开机启动失败: {}", e))?;
        } else {
            autolaunch
                .disable()
                .map_err(|e| format!("关闭随系统开机启动失败: {}", e))?;
        }
    }

    let db = state.db.lock().map_err(|e| e.to_string())?;
    crate::db::set_setting(&db, "close_action", &settings.close_action).map_err(|e| e.to_string())?;
    crate::db::set_setting(&db, "keep_dock_icon", if settings.keep_dock_icon { "true" } else { "false" }).map_err(|e| e.to_string())?;
    crate::db::set_setting(&db, "autostart", if settings.autostart { "true" } else { "false" }).map_err(|e| e.to_string())?;
    crate::db::set_setting(&db, "autostart_silent", if settings.autostart_silent { "true" } else { "false" }).map_err(|e| e.to_string())?;
    crate::db::set_setting(&db, "auto_sync_repos", if settings.auto_sync_repos { "true" } else { "false" }).map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(serde::Serialize)]
pub struct GitHubSearchResponse {
    pub status: u16,
    pub body: String,
    pub rate_limit_reset: Option<u64>,
}

/// 请求单个 GitHub 搜索端点并解析状态码、响应体与限流重置时间戳
async fn request_github_search_endpoint(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
) -> Result<GitHubSearchResponse, String> {
    let mut req = client
        .get(url)
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) SkillHub/0.3");

    if let Some(t) = token {
        let trimmed = t.trim();
        if !trimmed.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", trimmed));
        }
    }

    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let rate_limit_reset = resp
        .headers()
        .get("x-ratelimit-reset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());
    let body = resp.text().await.map_err(|e| e.to_string())?;

    Ok(GitHubSearchResponse {
        status,
        body,
        rate_limit_reset,
    })
}

/// 跨环境多通道 GitHub 在线搜索：系统代理 -> 官方直连 -> 国内镜像加速兜底（镜像通道自动剥离 Token）
#[tauri::command]
pub async fn search_github_repositories(
    query_url: String,
    token: Option<String>,
) -> Result<GitHubSearchResponse, String> {
    if !query_url.starts_with("https://api.github.com/search/repositories?") {
        return Err("非法的 GitHub 搜索地址".to_string());
    }

    let system_proxy = crate::git_engine::detect_system_proxy();
    let mut errors = Vec::new();

    // 通道 1：系统代理 + HTTP/1.1 请求官方接口（支持携带用户 Token）
    if let Some(ref proxy_str) = system_proxy {
        if let Ok(proxy) = reqwest::Proxy::all(proxy_str) {
            if let Ok(proxy_client) = reqwest::Client::builder()
                .http1_only()
                .proxy(proxy)
                .connect_timeout(std::time::Duration::from_secs(8))
                .timeout(std::time::Duration::from_secs(15))
                .build()
            {
                match request_github_search_endpoint(&proxy_client, &query_url, token.as_deref()).await {
                    Ok(res) if res.status == 200 || res.status == 403 || res.status == 429 || res.status == 422 => {
                        return Ok(res);
                    }
                    Ok(res) => errors.push(format!("代理通道 HTTP {}", res.status)),
                    Err(e) => errors.push(format!("代理通道失败: {}", e)),
                }
            }
        }
    }

    // 通道 2：无代理极速直连官方接口（支持携带用户 Token，兼容 TUN 及直连网络）
    let direct_connect_secs = if system_proxy.is_some() { 5 } else { 4 };
    if let Ok(direct_client) = reqwest::Client::builder()
        .http1_only()
        .no_proxy()
        .connect_timeout(std::time::Duration::from_secs(direct_connect_secs))
        .timeout(std::time::Duration::from_secs(12))
        .build()
    {
        match request_github_search_endpoint(&direct_client, &query_url, token.as_deref()).await {
            Ok(res) if res.status == 200 || res.status == 403 || res.status == 429 || res.status == 422 => {
                return Ok(res);
            }
            Ok(res) => errors.push(format!("直连通道 HTTP {}", res.status)),
            Err(e) => errors.push(format!("直连通道失败: {}", e)),
        }

        // 通道 3：国内加速镜像兜底（严禁携带 Authorization Token，防止泄露给第三方镜像）
        let mirror_url = format!("https://gh-proxy.com/{}", query_url);
        match request_github_search_endpoint(&direct_client, &mirror_url, None).await {
            Ok(res) if res.status == 200 || res.status == 403 || res.status == 429 || res.status == 422 => {
                return Ok(res);
            }
            Ok(res) => errors.push(format!("镜像通道 HTTP {}", res.status)),
            Err(e) => errors.push(format!("镜像通道失败: {}", e)),
        }
    }

    Err(format!("网络连接失败，请检查网络连接或代理配置 ({})", errors.join("; ")))
}

#[cfg(test)]
mod folder_icon_tests {
    use super::*;

    #[test]
    fn test_normalize_folder_path_cases() {
        assert_eq!(normalize_folder_path("/tmp/demo/"), "/tmp/demo");
        assert_eq!(normalize_folder_path("/tmp/demo///"), "/tmp/demo");
        assert_eq!(normalize_folder_path("/"), "/");
        assert_eq!(normalize_folder_path("  /tmp/my skills/  "), "/tmp/my skills");
        if let Some(home) = dirs::home_dir() {
            assert_eq!(
                normalize_folder_path("~/.cursor/skills/"),
                home.join(".cursor/skills").to_string_lossy().to_string()
            );
        }
    }

    #[test]
    fn test_is_folder_icon_metadata_file() {
        assert!(is_folder_icon_metadata_file("Icon\r"));
        assert!(is_folder_icon_metadata_file("desktop.ini"));
        assert!(is_folder_icon_metadata_file(".skillhub_icon.ico"));
        assert!(is_folder_icon_metadata_file(".skillhub_icon.png"));
        assert!(is_folder_icon_metadata_file(".directory"));
        assert!(is_folder_icon_metadata_file(".DS_Store"));
        assert!(!is_folder_icon_metadata_file("SKILL.md"));
        assert!(!is_folder_icon_metadata_file("README.md"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_macos_folder_icon_set_and_remove_lifecycle() {
        let dir = std::env::temp_dir().join(format!("skillhub_icon_lifecycle_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir_str = dir.to_string_lossy().to_string();

        assert!(!has_custom_folder_icon(&dir_str));

        // 1. 添加技能库：设置自定义图标
        ensure_folder_icon(&format!("{}/", dir_str));
        assert!(dir.join("Icon\r").exists(), "应生成 macOS Icon\\r 文件");
        assert!(has_custom_folder_icon(&dir_str));

        // 2. 再次 ensure 应为幂等操作（不报错且保持自定义图标）
        ensure_folder_icon(&dir_str);
        assert!(has_custom_folder_icon(&dir_str));

        // 3. 从列表删除技能库：清除自定义图标
        remove_folder_icon(&format!("{}/", dir_str));
        assert!(!dir.join("Icon\r").exists(), "移除后不应残留 Icon\\r 文件");
        assert!(!has_custom_folder_icon(&dir_str));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_sync_scanned_skills_to_db_incremental_and_preserves_user_meta() {
        let base = std::env::temp_dir().join(format!("skillhub_disk_sync_{}", uuid::Uuid::new_v4()));
        let lib_dir = base.join("my_lib");
        let skill_a_dir = lib_dir.join("skill-a");
        std::fs::create_dir_all(&skill_a_dir).unwrap();
        std::fs::write(
            skill_a_dir.join("SKILL.md"),
            "---\nname: skill-a\ndescription: First skill\n---\n# Skill A\n",
        )
        .unwrap();

        let db_path = base.join("skillhub.sqlite");
        let mut conn = crate::db::init_db(&db_path).unwrap();
        let dir_id =
            crate::db::insert_source_directory(&conn, lib_dir.to_str().unwrap(), "local").unwrap();

        // 1. 首次扫描应识别新增并返回 true
        let scanned_1 = scanner::scan_directory(&lib_dir).unwrap();
        assert!(sync_scanned_skills_to_db(&mut conn, &scanned_1, &dir_id, "local").unwrap());

        // 模拟用户在界面手动给 skill-a 打标签并点星标
        let skill_a_id: String = conn
            .query_row("SELECT id FROM skills WHERE name = 'skill-a'", [], |r| r.get(0))
            .unwrap();
        crate::db::update_skill_tags(&conn, &skill_a_id, Some("工作,PPT")).unwrap();
        crate::db::toggle_skill_favorite(&conn, &skill_a_id).unwrap();

        // 2. 磁盘无变化时再次同步应跳过写事务并返回 false
        let scanned_same = scanner::scan_directory(&lib_dir).unwrap();
        assert!(!sync_scanned_skills_to_db(&mut conn, &scanned_same, &dir_id, "local").unwrap());

        // 3. 模拟用户手动拷贝新技能文件夹 skill-b 进技能库目录
        let skill_b_dir = lib_dir.join("skill-b");
        std::fs::create_dir_all(&skill_b_dir).unwrap();
        std::fs::write(
            skill_b_dir.join("SKILL.md"),
            "---\nname: skill-b\ndescription: Manually copied skill\n---\n# Skill B\n",
        )
        .unwrap();
        let scanned_2 = scanner::scan_directory(&lib_dir).unwrap();
        assert!(sync_scanned_skills_to_db(&mut conn, &scanned_2, &dir_id, "local").unwrap());

        let all_skills = crate::db::get_all_skills(&conn).unwrap();
        assert_eq!(all_skills.len(), 2);
        let preserved_a = all_skills.iter().find(|s| s.name == "skill-a").unwrap();
        assert_eq!(preserved_a.tags.as_deref(), Some("工作,PPT"));
        assert!(preserved_a.is_favorite);

        // 4. 模拟用户在文件管理器里手动删除 skill-b
        std::fs::remove_dir_all(&skill_b_dir).unwrap();
        let scanned_3 = scanner::scan_directory(&lib_dir).unwrap();
        assert!(sync_scanned_skills_to_db(&mut conn, &scanned_3, &dir_id, "local").unwrap());
        assert_eq!(crate::db::get_all_skills(&conn).unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_compute_libraries_shallow_fingerprint_detects_manual_copy() {
        let base = std::env::temp_dir().join(format!("skillhub_fp_test_{}", uuid::Uuid::new_v4()));
        let lib_dir = base.join("my_lib");
        std::fs::create_dir_all(&lib_dir).unwrap();
        let paths = vec![lib_dir.to_string_lossy().to_string()];

        let fp_initial = compute_libraries_shallow_fingerprint(&paths);

        // 手动拷入一个技能目录后，浅层指纹必须变化
        let new_skill_dir = lib_dir.join("pasted-skill");
        std::fs::create_dir_all(&new_skill_dir).unwrap();
        std::fs::write(
            new_skill_dir.join("SKILL.md"),
            "---\nname: pasted-skill\ndescription: demo\n---\n",
        )
        .unwrap();

        let fp_after_copy = compute_libraries_shallow_fingerprint(&paths);
        assert_ne!(fp_initial, fp_after_copy);

        // 重复采样在无变更时必须稳定一致
        let fp_repeat = compute_libraries_shallow_fingerprint(&paths);
        assert_eq!(fp_after_copy, fp_repeat);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_resolve_github_clone_folder_name_numeric_suffix_and_dedup() {
        let base = std::env::temp_dir().join(format!("skillhub_clone_name_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();

        let write_git_config = |dir: &Path, url: &str| {
            let git_dir = dir.join(".git");
            std::fs::create_dir_all(&git_dir).unwrap();
            std::fs::write(
                git_dir.join("config"),
                format!("[remote \"origin\"]\n\turl = {}\n", url),
            )
            .unwrap();
        };

        // 1. 无冲突时直接返回原仓库名
        let name0 = resolve_github_clone_folder_name(&base, "skills", "https://github.com/alice/skills.git").unwrap();
        assert_eq!(name0, "skills");
        write_git_config(&base.join(&name0), "https://github.com/alice/skills.git");

        // 2. 同仓库 URL（含大小写与去掉 .git 差异）必须识别并拦截
        let dup_err = resolve_github_clone_folder_name(&base, "skills", "https://github.com/Alice/Skills").unwrap_err();
        assert!(dup_err.contains("skills"));

        // 3. 不同作者的同名仓库应依次自动分配 -1 / -2，而不是拼接作者名
        let name1 = resolve_github_clone_folder_name(&base, "skills", "https://github.com/bob/skills").unwrap();
        assert_eq!(name1, "skills-1");
        write_git_config(&base.join(&name1), "https://github.com/bob/skills");

        let name2 = resolve_github_clone_folder_name(&base, "skills", "https://github.com/carol/skills").unwrap();
        assert_eq!(name2, "skills-2");

        // 4. 位于 skills-1 的仓库再次请求克隆也应被识别为重复并拦截
        let dup_bob = resolve_github_clone_folder_name(&base, "skills", "https://github.com/bob/skills.git").unwrap_err();
        assert!(dup_bob.contains("skills-1"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_markdown_translation_split_pack_and_reassemble() {
        let long_cn = "这是一个用于验证超长中文段落切分逻辑的测试句子。".repeat(25);
        let sample = format!(
            "# Title\n\n| ColA | ColB |\n| --- | :---: |\n| Val1 | Val2 |\n\n```ts\nconst x = 'keep me';\n```\n\n{}\n\n---\nhttps://example.com/docs",
            long_cn
        );

        let (raw_lines, units, line_placeholders) = split_markdown_for_translation(&sample);
        // 代码块内部、表格分隔行、水平线、纯 URL 行不得进入待翻译单元
        assert!(!units.iter().any(|u| u.text.contains("const x")));
        assert!(!units.iter().any(|u| u.text.contains("---")));
        assert!(!units.iter().any(|u| u.text.contains("https://example.com")));

        // 超长单行应按字符数切分为多个归属于同一 line_idx 的子段，且每段不超过上限
        let long_line_idx = raw_lines.iter().position(|l| l == &long_cn).unwrap();
        let long_parts: Vec<&TranslateUnit> =
            units.iter().filter(|u| u.line_idx == long_line_idx).collect();
        assert!(long_parts.len() >= 2);
        assert!(long_parts.iter().all(|u| u.text.chars().count() <= TRANSLATE_MAX_UNIT_CHARS));

        // 批次打包应严格遵守每批条数与字符上限
        let batches = pack_translation_batches(&units);
        assert!(!batches.is_empty());
        for batch in &batches {
            assert!(batch.len() <= TRANSLATE_MAX_BATCH_ITEMS);
            let total_chars: usize = batch.iter().map(|&i| units[i].text.chars().count()).sum();
            assert!(total_chars <= TRANSLATE_MAX_BATCH_CHARS || batch.len() == 1);
        }

        // 模拟等值翻译重组后，文档行数与超长单行不插入多余换行
        let fake_outputs: Vec<Option<String>> = units.iter().map(|u| Some(u.text.clone())).collect();
        let rebuilt = reassemble_markdown_lines(&raw_lines, &units, &fake_outputs, &line_placeholders);
        assert_eq!(rebuilt, sample);
    }

    #[test]
    fn test_markdown_inline_mask_and_restore_protects_code_and_html() {
        // 1. 验证 ppt-master 同款行内 HTML 代码片段在翻译前被完全屏蔽
        let line_56 = "- **Formulas & Hyperlinks** — Always-native editable Office Math (OMML) from Microsoft 365 LaTeX and `mhchem` chemistry (inline `<tspan data-pptx-inline-formula>` or block `<g data-pptx-replace-with=\"formula\">`); whole-object and inline click hyperlinks (`<a href>` external URIs and `#slide-N` jumps).";
        let (masked, placeholders) = mask_markdown_inline_tokens(line_56);
        assert_eq!(placeholders.len(), 5);
        assert!(!masked.contains('`'));
        assert!(!masked.contains("<a href>"));
        assert!(!masked.contains("mhchem"));
        assert!(!masked.contains("<tspan"));
        assert!(masked.contains("XSHC0X") && masked.contains("XSHC4X"));

        // 模拟翻译器输出（含紧密衔接无空格、大小写变换及插入空格的极端场景）
        let fake_zh = "- **公式和超链接** — 支持 Microsoft 365 LaTeX 与xshc0x化学（内联 XSHC 1 X 或块级 XSHC2X）；对象级与内联单击超链接（XSHC3X外部 URI 与 XSHC4X 跳转）。";
        let restored = restore_markdown_inline_tokens(fake_zh, &placeholders);
        assert!(restored.contains("`mhchem`"));
        assert!(restored.contains("`<tspan data-pptx-inline-formula>`"));
        assert!(restored.contains("`<g data-pptx-replace-with=\"formula\">`"));
        assert!(restored.contains("`<a href>`"));
        assert!(restored.contains("`#slide-N`"));

        // 2. 验证纯代码链接原子保护、普通链接目标 URL 保护、行内原生 HTML 与裸 URL 保护
        let link_and_html = "Read [`workflows/routing.md`](workflows/routing.md), [docs](https://example.com/a_(b))<br/> and https://foo.bar/baz.";
        let (masked_mix, ph_mix) = mask_markdown_inline_tokens(link_and_html);
        assert!(!masked_mix.contains("workflows/routing.md"));
        assert!(!masked_mix.contains("https://example.com"));
        assert!(!masked_mix.contains("<br/>"));
        assert!(!masked_mix.contains("https://foo.bar/baz"));
        assert!(masked_mix.contains("[docs](XSHC1X)"));
        assert!(masked_mix.ends_with("XSHC3X."));
        assert_eq!(restore_markdown_inline_tokens(&masked_mix, &ph_mix), link_and_html);

        // 验证多位数占位符（XSHC1X 与 XSHC10X）互不串位、且不二次替换替换串中的字面文本
        let mut many_ph = vec!["`XSHC10X_LIT`".to_string()];
        for i in 1..=10 {
            many_ph.push(format!("`ITEM_{}`", i));
        }
        assert_eq!(
            restore_markdown_inline_tokens("a XSHC0X b XSHC1X c XSHC10X", &many_ph),
            "a `XSHC10X_LIT` b `ITEM_1` c `ITEM_10`"
        );

        // 3. 验证仅含代码/链接的行不会发往翻译通道，保持原样输出
        let code_only_doc = "1. [`workflows/routing.md`](workflows/routing.md)\n2. Normal sentence with `code` inside.";
        let (raw_lines, units, line_placeholders) = split_markdown_for_translation(code_only_doc);
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].line_idx, 1);
        let fake_out = vec![Some("2. 带有 XSHC0X 的普通句子。".to_string())];
        let rebuilt = reassemble_markdown_lines(&raw_lines, &units, &fake_out, &line_placeholders);
        assert_eq!(
            rebuilt,
            "1. [`workflows/routing.md`](workflows/routing.md)\n2. 带有 `code` 的普通句子。"
        );

        // 4. 验证 split_long_line_chars 在切分临界点不会切断 XSHC12X 占位符
        let prefix = "字".repeat(16);
        let edge_line = format!("{}XSHC12X后缀", prefix);
        let parts = split_long_line_chars(&edge_line, 20);
        assert_eq!(parts, vec![prefix, "XSHC12X后缀".to_string()]);
    }

    #[test]
    fn test_bing_lang_mapping_html_parse_and_subbatching() {
        // 1. 目标语言映射
        assert_eq!(map_bing_target_lang("zh-CN"), "zh-Hans");
        assert_eq!(map_bing_target_lang("zh"), "zh-Hans");
        assert_eq!(map_bing_target_lang("zh-TW"), "zh-Hant");
        assert_eq!(map_bing_target_lang("en"), "en");
        assert_eq!(map_bing_target_lang("ja"), "ja");
        assert_eq!(map_bing_target_lang(""), "zh-Hans");

        // 2. HTML 参数提取（含前置干扰项 BIG:"..." 与前置引用 params_AbusePreventionHelper）
        let sample_html = r#"
            <script>var x = {BIG:"DEADBEEF1234567890ABCDEF", IG:"534D789C558F433FA62C578C2E317FAF"};</script>
            <div data-iid="other.1001"></div>
            <div id="rich_tta" data-iid="translator.5023"></div>
            <script>
              initLater(params_AbusePreventionHelper);
              var params_AbusePreventionHelper = [1797404218515,"BYcUKm2MtTVBz6QOl07y_JEbYHvNn2Op",3600000];
            </script>
        "#;
        let (ig, iid, key, token, ttl) = parse_bing_translator_html(sample_html).unwrap();
        assert_eq!(ig, "534D789C558F433FA62C578C2E317FAF");
        assert_eq!(iid, "translator.5023");
        assert_eq!(key, "1797404218515");
        assert_eq!(token, "BYcUKm2MtTVBz6QOl07y_JEbYHvNn2Op");
        assert_eq!(ttl, 3_600_000);

        // 缺失关键字段时应报错
        assert!(parse_bing_translator_html("<html>no token here</html>").is_err());

        // 3. 必应子批切分上限校验（含换行符计数）
        let items = vec![
            "a".repeat(400),
            "b".repeat(400),
            "c".repeat(400),
            "d".repeat(200),
        ];
        let subs = pack_bing_subbatches(&items, 900);
        assert_eq!(subs, vec![vec![0, 1], vec![2, 3]]);

        // 4. 冷却截止时间与会话锁源过期判定
        assert!(is_cooldown_elapsed(1000, 0));
        assert!(!is_cooldown_elapsed(1000, 1120));
        assert!(is_cooldown_elapsed(1120, 1120));

        assert_eq!(
            resolve_preferred_provider_at(1000, TranslateProvider::BingDirect as u8, 2200),
            TranslateProvider::BingDirect
        );
        assert_eq!(
            resolve_preferred_provider_at(2200, TranslateProvider::BingDirect as u8, 2200),
            TranslateProvider::None
        );
        assert_eq!(
            resolve_preferred_provider_at(1000, TranslateProvider::GoogleProxy as u8, 2200),
            TranslateProvider::GoogleProxy
        );
    }
}


