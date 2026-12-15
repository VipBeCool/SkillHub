use std::fs;
use std::path::PathBuf;

/// 将以 `~` 开头的路径展开为当前用户主目录的绝对路径
pub fn expand_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let home_path = PathBuf::from(home);
        if trimmed == "~" {
            return home_path;
        }
        if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
            return home_path.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

/// Creates a symlink in the target_dir pointing to the source_path.
pub fn create_symlink(source_path: &str, target_dir: &str, link_name: &str) -> Result<String, String> {
    let source = PathBuf::from(source_path);
    if !source.exists() {
        return Err(format!("Source path does not exist: {}", source_path));
    }

    let target = expand_tilde(target_dir);
    if !target.exists() {
        fs::create_dir_all(&target).map_err(|e| format!("Failed to create target directory: {}", e))?;
    }

    let safe_link_name = link_name.replace("/", "-");
    let symlink_path = target.join(safe_link_name);

    // 即使目标位置是悬空符号链接（exists() 为 false），symlink_metadata 也能检出并先清理
    if fs::symlink_metadata(&symlink_path).is_ok() {
        let metadata = fs::symlink_metadata(&symlink_path).map_err(|e| e.to_string())?;
        if metadata.file_type().is_symlink() || metadata.is_dir() {
            fs::remove_dir_all(&symlink_path).or_else(|_| fs::remove_file(&symlink_path)).map_err(|e| e.to_string())?;
        } else {
            fs::remove_file(&symlink_path).map_err(|e| e.to_string())?;
        }
    }

    #[cfg(unix)]
    std::os::unix::fs::symlink(&source, &symlink_path).map_err(|e| format!("Failed to create symlink: {}", e))?;

    #[cfg(windows)]
    {
        if source.is_dir() {
            std::os::windows::fs::symlink_dir(&source, &symlink_path).map_err(|e| format!("Failed to create directory symlink: {}", e))?;
        } else {
            std::os::windows::fs::symlink_file(&source, &symlink_path).map_err(|e| format!("Failed to create file symlink: {}", e))?;
        }
    }

    Ok(symlink_path.to_string_lossy().to_string())
}

/// Removes a symlink at the given path.
pub fn remove_symlink(symlink_path: &str) -> Result<(), String> {
    let path = expand_tilde(symlink_path);
    // 使用 symlink_metadata 检查节点本身是否存在，确保悬空符号链接也能正常删除
    if fs::symlink_metadata(&path).is_err() {
        // Already removed or doesn't exist
        return Ok(());
    }

    let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if metadata.file_type().is_symlink() || metadata.is_dir() {
        fs::remove_dir_all(&path).or_else(|_| fs::remove_file(&path)).map_err(|e| e.to_string())?;
    } else {
        fs::remove_file(&path).map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// 仅当目标路径确实是符号链接时才移除，绝不触碰用户手动创建的真实文件夹或普通文件
pub fn remove_only_if_symlink(symlink_path: &str) -> Result<bool, String> {
    let path = expand_tilde(symlink_path);
    let Ok(metadata) = fs::symlink_metadata(&path) else {
        return Ok(false);
    };
    if !metadata.file_type().is_symlink() {
        return Ok(false);
    }
    fs::remove_file(&path)
        .or_else(|_| fs::remove_dir(&path))
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 非破坏性地确保软链接存在：若目标位置已是真实非软链接目录/文件则保留不动并返回 None
pub fn ensure_symlink_non_destructive(
    source_path: &str,
    target_dir: &str,
    link_name: &str,
) -> Result<Option<String>, String> {
    let source = PathBuf::from(source_path);
    if !source.exists() {
        return Ok(None);
    }

    let target = expand_tilde(target_dir);
    let safe_link_name = link_name.replace("/", "-");
    let symlink_path = target.join(&safe_link_name);

    if let Ok(metadata) = fs::symlink_metadata(&symlink_path) {
        if !metadata.file_type().is_symlink() {
            return Ok(None);
        }
    }

    create_symlink(source_path, target_dir, link_name).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_expand_tilde_preserves_plain_and_expands_home() {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .expect("home env var should exist in test environment");

        assert_eq!(expand_tilde("~"), home);
        assert_eq!(expand_tilde("~/.claude/skills"), home.join(".claude/skills"));
        assert_eq!(expand_tilde("/tmp/custom/skills"), PathBuf::from("/tmp/custom/skills"));
    }

    #[test]
    fn test_create_replace_and_remove_symlink_including_dangling() {
        let base = std::env::temp_dir().join(format!("skillhub_agent_sync_test_{}", std::process::id()));
        let src = base.join("src_skill");
        let dst = base.join("dst_agent_skills");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&src).unwrap();

        let link_str = create_symlink(src.to_str().unwrap(), dst.to_str().unwrap(), "demo-skill").unwrap();
        let link_path = PathBuf::from(&link_str);
        assert!(fs::symlink_metadata(&link_path).unwrap().file_type().is_symlink());

        // 模拟源目录先被删除后成为悬空符号链接，再覆盖创建或删除均应成功
        fs::remove_dir_all(&src).unwrap();
        assert!(!link_path.exists());
        assert!(fs::symlink_metadata(&link_path).is_ok());

        remove_symlink(&link_str).unwrap();
        assert!(fs::symlink_metadata(&link_path).is_err());

        fs::create_dir_all(&src).unwrap();
        let link_str_2 = create_symlink(src.to_str().unwrap(), dst.to_str().unwrap(), "demo-skill").unwrap();
        fs::remove_dir_all(&src).unwrap();
        fs::create_dir_all(&src).unwrap();
        let link_str_3 = create_symlink(src.to_str().unwrap(), dst.to_str().unwrap(), "demo-skill").unwrap();
        assert_eq!(link_str_2, link_str_3);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_non_destructive_symlink_helpers_protect_real_directories() {
        let base = std::env::temp_dir().join(format!(
            "skillhub_agent_sync_safe_{}",
            uuid::Uuid::new_v4()
        ));
        let src = base.join("src_skill");
        let dst = base.join("dst_agent_skills");
        let real_user_dir = dst.join("native-skill");
        let real_file = real_user_dir.join("SKILL.md");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&real_user_dir).unwrap();
        fs::write(&real_file, "# User Owned Skill").unwrap();

        // 1. 目标处为真实目录时，ensure_symlink_non_destructive 与 remove_only_if_symlink 均不得破坏它
        let skipped = ensure_symlink_non_destructive(
            src.to_str().unwrap(),
            dst.to_str().unwrap(),
            "native-skill",
        )
        .unwrap();
        assert!(skipped.is_none());
        assert!(!remove_only_if_symlink(real_user_dir.to_str().unwrap()).unwrap());
        assert!(real_file.exists());

        // 2. 目标处为空或已是软链接时，应正常创建并可安全移除
        let created = ensure_symlink_non_destructive(
            src.to_str().unwrap(),
            dst.to_str().unwrap(),
            "managed-skill",
        )
        .unwrap()
        .expect("should create managed symlink");
        assert!(fs::symlink_metadata(&created).unwrap().file_type().is_symlink());
        assert!(remove_only_if_symlink(&created).unwrap());
        assert!(fs::symlink_metadata(&created).is_err());

        let _ = fs::remove_dir_all(&base);
    }
}
